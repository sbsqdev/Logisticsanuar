// Telegram-бот «ИИ-менеджер по закупкам» — только для общего чата команды закупщиков.
// С заводами бот не общается: с ними переписываются люди. Бот держит всё на контроле внутри команды.
//
//  • Новая заявка: /zayavka текст или просто сообщение в папке «Новые заявки».
//    Бот заводит №N и спрашивает, чего не хватает: как назвать, кто ведёт, каким заводам отправили.
//  • Команда пишет в чат как обычно («Hunan подтвердил получение», «Сычуань обещал цену к 25.12»,
//    «Хэбэй спрашивает про сертификат 3.1») или пересылает сообщение завода — бот сам обновляет карточку.
//  • Три папки-темы:
//      📥 Новые заявки  — новые заявки;
//      📊 Статус заявок — карточка заявки: по каждому заводу кто подтвердил, когда обещал цену, цена, открытые вопросы;
//      ❓ Вопросы        — вопросы бота команде. Ответ ответом (reply) на вопрос — бот обновит карточку.
//  • Каждое утро — сводка и вопросы по просрочкам: кто не подтвердил, у кого прошёл срок цены.
//
// Переменные окружения:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET — обязательно
//   DEEPSEEK_API_KEY — разбор сообщений команды (без него работают только команды)
//   KV_REST_API_URL / KV_REST_API_TOKEN (или UPSTASH_REDIS_REST_URL / _TOKEN) — Upstash Redis
//   CRON_SECRET  — ежедневная сводка (Vercel Cron)
//   TECH_CONTACT — @username ответственного за технические вопросы
//   TEAM_INFO    — кто в команде и чем занимается (необязательно)

// ---------- хранилище ----------
const mem = new Map();
const R_URL = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const R_TOK = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
async function redis(cmd) {
  const r = await fetch(R_URL(), { method: 'POST', headers: { Authorization: `Bearer ${R_TOK()}` }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error('Redis: ' + j.error);
  return j.result;
}
const db = {
  async get(k) { const v = R_URL() ? await redis(['GET', k]) : mem.get(k); return v ? JSON.parse(v) : null; },
  async set(k, v) { const s = JSON.stringify(v); if (R_URL()) await redis(['SET', k, s]); else mem.set(k, s); },
  async incr(k) { if (R_URL()) return redis(['INCR', k]); const n = (Number(mem.get(k)) || 0) + 1; mem.set(k, String(n)); return n; },
  async once(k) {
    if (R_URL()) return (await redis(['SET', k, '1', 'NX', 'EX', '3600'])) === 'OK';
    if (mem.has(k)) return false; mem.set(k, '1'); return true;
  }
};

// ---------- Telegram ----------
async function tg(method, params) {
  const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params)
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error('Telegram', method, j.description);
  return j.ok ? j.result : null;
}
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const send = (chat_id, text, extra = {}) => tg('sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
let meCache = null;
const me = async () => meCache || (meCache = await tg('getMe', {}));
const who = u => (u.username ? '@' + u.username : u.first_name || 'кто-то');

// ---------- время (Казахстан, UTC+5) ----------
const nowKz = () => new Date(Date.now() + 5 * 3600e3);
const today = () => nowKz().toISOString().slice(0, 10);
const stamp = () => nowKz().toISOString().slice(0, 16).replace('T', ' ');
const ruDate = d => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(8, 10) + '.' + d.slice(5, 7) : d || '');
const daysSince = d => (d ? Math.floor((Date.parse(today()) - Date.parse(d.slice(0, 10))) / 864e5) : 0);

// ---------- заявки ----------
const SUP_STATUS = {
  sent: '📤 Заявка отправлена',
  confirmed: '📨 Получение подтверждено',
  promised: '🗓 Обещали цену',
  priced: '💰 Цена получена',
  chosen: '✅ Выбран',
  rejected: '❌ Отказ'
};
function supStatus(s) {
  if (s.status === 'chosen' || s.status === 'rejected') return s.status;
  if (s.price) return 'priced';
  if (s.priceDate) return 'promised';
  if (s.confirmedAt) return 'confirmed';
  return 'sent';
}
const supKey = name => String(name || '').toLowerCase().replace(/[^a-zа-яё0-9一-龥]+/gi, '').slice(0, 40);

function card(r) {
  const t = today();
  const rows = [
    `📋 <b>Заявка №${r.id}${r.title ? ' — ' + esc(r.title) : ''}</b>${r.closed ? ' · 🏁 закрыта' : ''}`,
    `<i>${esc(r.text.slice(0, 300))}</i>`,
    `👤 Ведёт: ${esc(r.owner || '— не назначен')}`,
    ''
  ];
  const sups = Object.values(r.suppliers);
  if (!sups.length) rows.push('🏭 Заводы: — пока не указаны');
  for (const s of sups) {
    const late = s.priceDate && !s.price && s.priceDate < t && s.status !== 'rejected';
    rows.push(`🏭 <b>${esc(s.name)}</b> — ${SUP_STATUS[s.status]}`);
    const line = [];
    line.push(s.confirmedAt ? `📨 подтвердил ${ruDate(s.confirmedAt)}${s.confirmedBy ? ' (' + esc(s.confirmedBy) + ')' : ''}` : `📨 не подтвердил${s.sentAt ? ' · отправлено ' + ruDate(s.sentAt) : ''}`);
    if (!s.price) line.push(s.priceDate ? `🗓 цену обещал к ${ruDate(s.priceDate)}${late ? ' ⚠️ срок прошёл' : ''}${s.priceDateHistory && s.priceDateHistory.length ? ` (переносил ${s.priceDateHistory.length})` : ''}` : '🗓 срок цены не назван');
    rows.push('   ' + line.join(' · '));
    if (s.price) rows.push(`   💰 ${esc(s.price)}${s.terms ? ' · ' + esc(s.terms) : ''}`);
    else if (s.terms) rows.push(`   📝 ${esc(s.terms)}`);
    for (const q of s.openQuestions || []) rows.push(`   ❓ ${esc(q)}`);
    if (s.note) rows.push(`   💬 ${esc(s.note)}`);
  }
  const openAsk = r.asks.filter(a => !a.answered).length;
  rows.push('', openAsk ? `🤖 Бот ждёт ответа на ${openAsk} вопрос(а) в папке «Вопросы»` : '🤖 Вопросов от бота нет');
  rows.push(`🕒 Обновлено: ${r.updated}`);
  return rows.join('\n');
}
const cardButtons = id => ({ inline_keyboard: [[{ text: '🏁 Закрыть заявку', callback_data: `close|${id}` }]] });

async function logTo(cfg, topic, text, extra = {}) {
  if (!cfg || !cfg.topics || !cfg.topics[topic]) return null;
  return send(cfg.chatId, text, { message_thread_id: cfg.topics[topic], ...extra });
}
async function refreshCard(cfg, r) {
  if (!cfg) return;
  if (r.cardMsgId) {
    const ok = await tg('editMessageText', { chat_id: cfg.chatId, message_id: r.cardMsgId, text: card(r), parse_mode: 'HTML', reply_markup: r.closed ? undefined : cardButtons(r.id), disable_web_page_preview: true });
    if (ok) return;
  }
  const m = await logTo(cfg, 'status', card(r), r.closed ? {} : { reply_markup: cardButtons(r.id) });
  if (m) r.cardMsgId = m.message_id;
}
const replyIn = msg => (msg.is_topic_message && msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {});

async function openRequests() {
  const idx = ((await db.get('req:index')) || []).slice(0, 60);
  const out = [];
  for (const id of idx) { const r = await db.get(`req:${id}`); if (r && !r.closed) out.push(r); }
  return out;
}
async function saveReq(r) { r.updated = stamp(); await db.set(`req:${r.id}`, r); }

async function createRequest(cfg, text, author, data = {}) {
  const id = await db.incr('req:seq');
  const r = { id, title: data.title || '', text: (data.text || text).slice(0, 1500), owner: data.owner || '', by: author,
              created: stamp(), updated: stamp(), closed: false, suppliers: {}, asks: [] };
  const idx = (await db.get('req:index')) || [];
  idx.unshift(id); await db.set('req:index', idx.slice(0, 300));
  const m = await logTo(cfg, 'new', `🆕 <b>Заявка №${id}</b>${r.title ? ' — ' + esc(r.title) : ''}\nот ${esc(author)}\n${esc(r.text)}`);
  if (m) r.newMsgId = m.message_id;
  await refreshCard(cfg, r);
  await saveReq(r);
  return r;
}

// Вопрос бота команде → папка «Вопросы»
async function ask(cfg, r, text, { to = '', technical = false, supplier = '', tag = '' } = {}) {
  if (tag && r.asks.some(a => a.tag === tag && !a.answered)) return; // уже спрашивали и ждём ответа
  const mention = [to || (technical ? process.env.TECH_CONTACT : '') || r.owner].filter(Boolean).map(esc).join(' ');
  const m = await logTo(cfg, 'questions',
    `❓ <b>№${r.id}${r.title ? ' · ' + esc(r.title) : ''}${supplier ? ' · ' + esc(supplier) : ''}</b>${technical ? ' · 🔧' : ''}\n${esc(text)}${mention ? '\n' + mention : ''}\n\n<i>Ответьте на это сообщение (reply).</i>`);
  const qid = (r.asks.length ? r.asks[r.asks.length - 1].id : 0) + 1;
  r.asks.push({ id: qid, text: String(text).slice(0, 400), supplier, tag, at: stamp(), answered: false, msgId: m ? m.message_id : null });
  if (m) await db.set(`qmsg:${m.message_id}`, { req: r.id, qid });
}

// ---------- ИИ: разбор сообщений команды ----------
async function deepseek(messages, max = 1200) {
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({ model: 'deepseek-chat', temperature: 0.1, max_tokens: max, response_format: { type: 'json_object' }, messages }),
    signal: AbortSignal.timeout(40000)
  });
  const j = await r.json();
  if (!r.ok) throw new Error('DeepSeek: ' + (j.error && j.error.message || r.status));
  return JSON.parse(j.choices[0].message.content);
}

const SYSTEM = () => `Ты — ИИ-менеджер по закупкам в общем Telegram-чате команды закупщиков.
${process.env.TEAM_INFO ? 'Команда: ' + process.env.TEAM_INFO + '\n' : ''}${process.env.TECH_CONTACT ? 'Технические вопросы (марка, размеры, стандарты, чертежи) ведёт ' + process.env.TECH_CONTACT + '.\n' : ''}С заводами ты сам НЕ общаешься — переписываются люди. Ты держишь на контроле по каждой заявке и каждому заводу:
кому отправили заявку, кто подтвердил получение, к какой дате обещали цену, какая цена и условия, какие вопросы открыты.
Сегодня ${today()}.
Тебе дают открытые заявки, открытые вопросы бота и новое сообщение из чата (автор, текст; если это ответ — на какой вопрос или сообщение).
Сообщение может быть пересланным текстом от завода — тогда извлеки из него факты.
Верни строго JSON:
{"relevant": true/false,
 "new_request": null или {"title":"короткое название","text":"суть заявки","owner":"@username или имя, если сказано"},
 "updates": [{"req": номер заявки, "title":"если назвали заявку", "owner":"если сказали, кто ведёт",
   "supplier":"название завода", "sent": true/false, "confirmed": true/false, "confirmed_by":"кто сообщил/подтвердил",
   "price_date":"ГГГГ-ММ-ДД или пусто", "price":"цена с валютой и единицей или пусто", "terms":"условия: Incoterms, срок, оплата, мин. партия",
   "questions_add":["открытый вопрос в переговорах с заводом"], "questions_close":["точный текст закрытого вопроса"],
   "status":"chosen|rejected|пусто", "note":"важная заметка или пусто"}],
 "answered": [номера вопросов бота, на которые это сообщение отвечает],
 "ask": [{"req": номер, "supplier":"или пусто", "text":"вопрос команде", "to":"@username или пусто", "technical": true/false}],
 "reply": "очень короткое подтверждение в чат (например «Записал: Hunan подтвердил №3») или пусто"}
Правила:
- Если сообщение не про заявки (болтовня) — relevant=false, остальное пустое.
- Не выдумывай. Заполняй только то, что следует из сообщения. Относительные даты («в пятницу», «через 3 дня») переводи в ГГГГ-ММ-ДД.
- Если заявка не указана, а по смыслу подходит одна открытая — используй её. Если непонятно, к какой заявке — задай вопрос в ask с req последней подходящей или 0.
- В ask задавай вопросы как менеджер по закупкам, только когда чего-то не хватает: как назвать заявку, кто ведёт, каким заводам отправили,
  к какой точной дате обещали цену (размытое «скоро» не принимай), что ответил завод по открытому вопросу, есть ли цена.
  Не повторяй вопросы, которые уже открыты. Не больше 2 вопросов за раз.
- Для новой заявки, если не сказано: спроси название, кто ведёт и каким заводам отправлена.`;

function compactReqs(reqs) {
  return reqs.map(r => ({
    req: r.id, title: r.title, text: r.text.slice(0, 200), owner: r.owner,
    suppliers: Object.values(r.suppliers).map(s => ({ name: s.name, status: s.status, confirmed: !!s.confirmedAt, price_date: s.priceDate, price: s.price, questions: s.openQuestions })),
    open_bot_questions: r.asks.filter(a => !a.answered).map(a => ({ id: a.id, supplier: a.supplier, text: a.text }))
  }));
}

function applyUpdate(r, u, author) {
  const events = [];
  if (u.title && !r.title) r.title = String(u.title).slice(0, 80);
  if (u.owner && !r.owner) r.owner = String(u.owner).slice(0, 60);
  if (!u.supplier) return events;
  const k = supKey(u.supplier);
  if (!k) return events;
  let s = r.suppliers[k];
  if (!s) {
    s = r.suppliers[k] = { name: String(u.supplier).slice(0, 60), sentAt: u.sent ? today() : '', confirmedAt: '', confirmedBy: '', priceDate: '', priceDateHistory: [], price: '', terms: '', openQuestions: [], note: '', status: 'sent' };
    events.push(`📤 ${s.name}: добавлен в заявку`);
  }
  if (u.sent && !s.sentAt) s.sentAt = today();
  if (u.confirmed && !s.confirmedAt) { s.confirmedAt = today(); s.confirmedBy = u.confirmed_by || author; events.push(`📨 ${s.name} подтвердил получение`); }
  if (u.price_date && /^\d{4}-\d{2}-\d{2}$/.test(u.price_date) && u.price_date !== s.priceDate) {
    if (s.priceDate) { s.priceDateHistory.push(s.priceDate); events.push(`🗓 ${s.name} перенёс срок цены: ${ruDate(s.priceDate)} → ${ruDate(u.price_date)}`); }
    else events.push(`🗓 ${s.name} обещал цену к ${ruDate(u.price_date)}`);
    s.priceDate = u.price_date;
  }
  if (u.price && u.price !== s.price) { s.price = String(u.price).slice(0, 120); events.push(`💰 ${s.name}: ${s.price}`); }
  if (u.terms) s.terms = String(u.terms).slice(0, 200);
  if (u.note) s.note = String(u.note).slice(0, 200);
  for (const q of u.questions_add || []) if (q && !s.openQuestions.includes(q)) { s.openQuestions.push(String(q).slice(0, 200)); events.push(`❓ ${s.name}: ${q}`); }
  if ((u.questions_close || []).length) s.openQuestions = s.openQuestions.filter(q => !(u.questions_close || []).some(c => c && (q === c || q.includes(c) || c.includes(q))));
  if (u.status === 'chosen' || u.status === 'rejected') s.status = u.status;
  s.status = supStatus(s);
  return events;
}

async function processTeamMessage(msg, cfg, { forceNew = false, qlink = null } = {}) {
  const text = (msg.text || msg.caption || '').trim();
  if (!text) return;
  if (!process.env.DEEPSEEK_API_KEY) {
    if (forceNew) { const r = await createRequest(cfg, text, who(msg.from)); return send(msg.chat.id, `Заявка №${r.id} создана.`, replyIn(msg)); }
    return;
  }
  const reqs = await openRequests();
  const fwd = msg.forward_origin || msg.forward_from || msg.forward_sender_name ? `[Пересланное сообщение${msg.forward_sender_name ? ' от ' + msg.forward_sender_name : ''}] ` : '';
  let context = '';
  if (qlink) {
    const r = reqs.find(x => x.id === qlink.req); const a = r && r.asks.find(x => x.id === qlink.qid);
    if (a) context = `Это ответ на вопрос бота №${a.id} по заявке №${r.id}${a.supplier ? ' (' + a.supplier + ')' : ''}: «${a.text}»\n`;
  } else if (msg.reply_to_message && msg.reply_to_message.text) {
    context = `Это ответ на сообщение: «${msg.reply_to_message.text.slice(0, 500)}»\n`;
  }
  const user = `Открытые заявки: ${JSON.stringify(compactReqs(reqs)).slice(0, 30000)}\n\n${forceNew ? 'Сообщение написано в папке «Новые заявки» — скорее всего это новая заявка.\n' : ''}${context}Автор: ${who(msg.from)}\nСообщение: ${fwd}${text.slice(0, 4000)}`;

  let out;
  try { out = await deepseek([{ role: 'system', content: SYSTEM() }, { role: 'user', content: user }]); }
  catch (e) { console.error(e); if (forceNew || qlink) await send(msg.chat.id, 'ИИ сейчас не ответил, попробуйте ещё раз через минуту.', replyIn(msg)); return; }
  if (!out || (!out.relevant && !forceNew && !qlink)) return;

  const touched = new Map();
  const events = [];
  if (out.new_request && (out.new_request.text || forceNew)) {
    const r = await createRequest(cfg, text, who(msg.from), out.new_request);
    touched.set(r.id, r);
    for (const u of out.updates || []) if (!u.req || u.req === 0) u.req = r.id;
    for (const a of out.ask || []) if (!a.req || a.req === 0) a.req = r.id;
  }
  for (const u of out.updates || []) {
    const r = touched.get(u.req) || reqs.find(x => x.id === u.req);
    if (!r) continue;
    touched.set(r.id, r);
    for (const e of applyUpdate(r, u, who(msg.from))) events.push(`№${r.id} · ${e}`);
  }
  const answered = new Set(out.answered || []);
  if (qlink) answered.add(qlink.qid);
  for (const r of [...reqs, ...touched.values()]) {
    let changed = false;
    for (const a of r.asks) if (!a.answered && ((qlink && r.id === qlink.req && a.id === qlink.qid) || (!qlink && answered.has(a.id) && touched.has(r.id)))) { a.answered = true; a.answer = text.slice(0, 300); a.answeredBy = who(msg.from); changed = true; }
    if (changed) touched.set(r.id, r);
  }
  for (const a of (out.ask || []).slice(0, 2)) {
    const r = touched.get(a.req) || reqs.find(x => x.id === a.req);
    if (!r || !a.text) continue;
    await ask(cfg, r, a.text, { to: a.to, technical: a.technical, supplier: a.supplier });
    touched.set(r.id, r);
  }
  for (const r of touched.values()) { await refreshCard(cfg, r); await saveReq(r); }
  for (const e of events.filter(e => /подтвердил|обещал|перенёс|💰/.test(e))) {
    const r = touched.get(Number(e.match(/№(\d+)/)[1]));
    await logTo(cfg, 'new', e, r && r.newMsgId ? { reply_to_message_id: r.newMsgId } : {});
  }
  const reply = out.reply || (events.length ? 'Записал: ' + events.join('; ') : '');
  if (reply) await send(msg.chat.id, esc(reply.slice(0, 1000)), { ...replyIn(msg), reply_to_message_id: msg.message_id });
}

// ---------- сводка и вопросы по просрочкам ----------
async function digest(cfg, withQuestions) {
  const reqs = await openRequests();
  const t = today();
  const late = [], todayP = [], noConfirm = [], noDate = [], openQ = [];
  for (const r of reqs) {
    const name = s => `${esc(s.name)} (№${r.id}${r.title ? ' ' + esc(r.title) : ''})`;
    if (!Object.keys(r.suppliers).length && withQuestions) await ask(cfg, r, 'Каким заводам отправили эту заявку?', { tag: 'suppliers' });
    for (const s of Object.values(r.suppliers)) {
      if (s.status === 'rejected' || s.status === 'chosen') continue;
      if (s.priceDate && !s.price && s.priceDate < t) {
        late.push(`${name(s)} — обещал к ${ruDate(s.priceDate)}`);
        if (withQuestions) await ask(cfg, r, `${s.name} обещал цену к ${ruDate(s.priceDate)}, срок прошёл. Что ответил завод и когда будет цена?`, { supplier: s.name, tag: `late:${supKey(s.name)}:${s.priceDate}` });
      } else if (s.priceDate === t && !s.price) todayP.push(name(s));
      if (!s.confirmedAt) {
        noConfirm.push(`${name(s)}${s.sentAt ? ` — отправлено ${daysSince(s.sentAt)} дн. назад` : ''}`);
        if (withQuestions && daysSince(s.sentAt) >= 1) await ask(cfg, r, `${s.name} не подтвердил получение заявки. Кто-нибудь связывался с заводом?`, { supplier: s.name, tag: `confirm:${supKey(s.name)}` });
      } else if (!s.priceDate && !s.price) {
        noDate.push(name(s));
        if (withQuestions) await ask(cfg, r, `${s.name} подтвердил получение. К какой дате обещали цену?`, { supplier: s.name, tag: `date:${supKey(s.name)}` });
      }
      for (const q of s.openQuestions || []) openQ.push(`${name(s)}: ${esc(q)}`);
    }
    if (withQuestions) { await refreshCard(cfg, r); await saveReq(r); }
  }
  const block = (title, arr) => (arr.length ? `\n\n<b>${title}</b>\n` + arr.map(x => '• ' + x).join('\n') : '');
  const body = block('⚠️ Прошёл срок цены', late) + block('🗓 Цена обещана на сегодня', todayP) + block('📨 Не подтвердили получение', noConfirm)
             + block('❔ Подтвердили, но срок цены не назвали', noDate) + block('❓ Открытые вопросы с заводами', openQ);
  return `📋 <b>Сводка на ${ruDate(t)}</b> · открытых заявок: ${reqs.length}` + (body || '\n\nВсё под контролем.');
}

async function listRequests(msg) {
  const reqs = await openRequests();
  if (!reqs.length) return send(msg.chat.id, 'Открытых заявок нет.', replyIn(msg));
  const lines = [];
  for (const r of reqs.slice(0, 30)) {
    lines.push(`<b>№${r.id}</b> ${esc(r.title || r.text.slice(0, 60))}${r.owner ? ' · ' + esc(r.owner) : ''}`);
    const sups = Object.values(r.suppliers);
    if (!sups.length) lines.push('   — заводы не указаны');
    for (const s of sups) lines.push(`   • ${esc(s.name)}: ${SUP_STATUS[s.status]}${s.priceDate && !s.price ? ' к ' + ruDate(s.priceDate) : ''}`);
  }
  return send(msg.chat.id, lines.join('\n'), replyIn(msg));
}

// ---------- настройка ----------
async function isAdmin(chatId, userId) {
  const m = await tg('getChatMember', { chat_id: chatId, user_id: userId });
  return !!m && (m.status === 'creator' || m.status === 'administrator');
}
async function setup(msg) {
  if (msg.chat.type !== 'supergroup' || !msg.chat.is_forum)
    return send(msg.chat.id, 'Включите в группе «Темы» (Настройки группы → Темы), сделайте бота администратором с правом «Управление темами» и снова отправьте /setup.');
  if (!(await isAdmin(msg.chat.id, msg.from.id))) return send(msg.chat.id, 'Команду /setup может дать только администратор группы.', replyIn(msg));
  const old = await db.get('cfg');
  const topics = old && old.chatId === msg.chat.id ? old.topics : {};
  const want = { new: ['📥 Новые заявки', 0x6FB9F0], status: ['📊 Статус заявок', 0xFFD67E], questions: ['❓ Вопросы', 0xCB86DB] };
  const intro = {
    new: 'Пишите сюда новую заявку обычным сообщением — бот заведёт номер и спросит, чего не хватает. Здесь же появляются важные события: кто подтвердил, кто обещал цену, кто дал цену.',
    status: 'Здесь карточка каждой заявки: по каждому заводу кто подтвердил получение, к какой дате обещал цену, цена и открытые вопросы. Бот обновляет её сам.',
    questions: 'Здесь бот задаёт вопросы команде. Отвечайте на вопрос через «Ответить» — бот обновит карточку.'
  };
  for (const [k, [name, color]] of Object.entries(want)) {
    if (topics[k]) continue;
    const t = await tg('createForumTopic', { chat_id: msg.chat.id, name, icon_color: color });
    if (!t) return send(msg.chat.id, 'Не получилось создать тему. Проверьте, что бот — администратор с правом «Управление темами».');
    topics[k] = t.message_thread_id;
    await send(msg.chat.id, intro[k], { message_thread_id: t.message_thread_id });
  }
  await db.set('cfg', { chatId: msg.chat.id, topics });
  return send(msg.chat.id, [
    '✅ Готово. Папки: «Новые заявки», «Статус заявок», «Вопросы».',
    '',
    'Как работать:',
    '• Новая заявка — сообщением в «Новые заявки» или <code>/zayavka текст</code>.',
    '• Пишите в общий чат как обычно: «Hunan подтвердил получение по №3», «Сычуань обещал цену к пятнице», «Хэбэй дал 1100 $/т FCA Хоргос». Можно пересылать сообщения заводов — бот сам обновит карточку.',
    '• На вопросы бота отвечайте через «Ответить».',
    '• <code>/zayavki</code> — список, <code>/svodka</code> — сводка, <code>/zakryt 3</code> — закрыть заявку.',
    'Каждое утро в 8:00 — сводка и вопросы по просрочкам.'
  ].join('\n'), replyIn(msg));
}

// ---------- обработка ----------
async function onGroupMessage(msg, cfg) {
  const text = (msg.text || msg.caption || '').trim();
  const m = /^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/.exec(text);
  const cmd = m && m[1]; const arg = m ? m[2].trim() : '';
  if (cmd === 'setup') return setup(msg);
  if (!cfg || msg.chat.id !== cfg.chatId) return;

  if (cmd === 'zayavka') {
    if (!arg) return send(msg.chat.id, 'Пример: <code>/zayavka Лист S355NL 20 мм, 28 т, Актау, до 15.01</code>', replyIn(msg));
    return processTeamMessage({ ...msg, text: arg }, cfg, { forceNew: true });
  }
  if (cmd === 'zayavki') return listRequests(msg);
  if (cmd === 'svodka') return send(msg.chat.id, await digest(cfg, false), replyIn(msg));
  if (cmd === 'zakryt') {
    const r = await db.get(`req:${Number(arg)}`);
    if (!r) return send(msg.chat.id, 'Пример: /zakryt 3', replyIn(msg));
    return closeReq(cfg, r, who(msg.from), msg);
  }
  if (cmd) return;

  const bot = await me();
  if (msg.reply_to_message && bot && msg.reply_to_message.from && msg.reply_to_message.from.id === bot.id) {
    const qlink = await db.get(`qmsg:${msg.reply_to_message.message_id}`);
    if (qlink) return processTeamMessage(msg, cfg, { qlink });
  }
  const inNew = msg.is_topic_message && msg.message_thread_id === cfg.topics.new;
  return processTeamMessage(msg, cfg, { forceNew: inNew && !(msg.reply_to_message && msg.reply_to_message.message_id !== msg.message_thread_id) });
}

async function closeReq(cfg, r, by, msg) {
  r.closed = true;
  for (const a of r.asks) a.answered = true;
  await refreshCard(cfg, r); await saveReq(r);
  await logTo(cfg, 'new', `🏁 Заявка №${r.id}${r.title ? ' — ' + esc(r.title) : ''} закрыта (${esc(by)})`, r.newMsgId ? { reply_to_message_id: r.newMsgId } : {});
  if (msg) return send(msg.chat.id, `Заявка №${r.id} закрыта.`, replyIn(msg));
}

async function onCallback(q) {
  const cfg = await db.get('cfg');
  const [act, id] = String(q.data || '').split('|');
  if (!cfg || !q.message || q.message.chat.id !== cfg.chatId) return tg('answerCallbackQuery', { callback_query_id: q.id });
  const r = await db.get(`req:${Number(id)}`);
  if (act === 'close' && r && !r.closed) { await closeReq(cfg, r, who(q.from)); return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Заявка закрыта' }); }
  return tg('answerCallbackQuery', { callback_query_id: q.id });
}

module.exports = async (req, res) => {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!process.env.TELEGRAM_BOT_TOKEN || !secret) return res.status(500).json({ error: 'Не заданы TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET' });

  if (req.method === 'GET') {
    if (req.query.cron) {
      const auth = req.headers.authorization || '';
      if (!(process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`) && req.query.cron !== secret) return res.status(401).end();
      const cfg = await db.get('cfg');
      if (cfg) await logTo(cfg, 'status', await digest(cfg, true));
      return res.status(200).json({ ok: true });
    }
    if (req.query.setup !== secret) return res.status(200).json({ ok: true });
    const url = `https://${req.headers['x-forwarded-host'] || req.headers.host}/api/tgbot`;
    const hook = await tg('setWebhook', { url, secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
    await tg('setMyCommands', { scope: { type: 'all_group_chats' }, commands: [
      { command: 'zayavka', description: 'Новая заявка: /zayavka текст' },
      { command: 'zayavki', description: 'Открытые заявки и заводы' },
      { command: 'svodka', description: 'Сводка: просрочки и вопросы' },
      { command: 'zakryt', description: 'Закрыть заявку: /zakryt 3' },
      { command: 'setup', description: 'Создать папки' }
    ] });
    return res.status(200).json({ webhook: !!hook, url, storage: R_URL() ? 'redis' : 'memory (данные пропадут — подключите Upstash Redis)', ai: !!process.env.DEEPSEEK_API_KEY, cron: !!process.env.CRON_SECRET });
  }

  if (req.headers['x-telegram-bot-api-secret-token'] !== secret) return res.status(401).end();
  const u = req.body || {};
  try {
    if (u.update_id != null && !(await db.once(`upd:${u.update_id}`))) return res.status(200).end();
    if (u.callback_query) await onCallback(u.callback_query);
    else if (u.message && u.message.from && !u.message.from.is_bot) {
      if (u.message.chat.type === 'private') await send(u.message.chat.id, 'Я работаю в общем чате команды закупок. Пишите туда.');
      else await onGroupMessage(u.message, await db.get('cfg'));
    }
  } catch (e) { console.error(e); }
  return res.status(200).end();
};
