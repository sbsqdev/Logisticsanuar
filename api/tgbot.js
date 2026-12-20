// Telegram-бот «ИИ-менеджер по закупкам» для команды закупщиков.
//
// Как работает:
//  • В общем чате команды (группа с темами) закупщик создаёт заявку: /zayavka Лист S355NL 28 т, Актау, январь.
//    Бот даёт номер и ссылку t.me/<бот>?start=zN — её вставляют в заявку заводу, чтобы завод писал боту.
//  • Завод открывает ссылку. Бот как менеджер по закупкам узнаёт имя и завод, получает подтверждение
//    получения заявки, спрашивает, к какой дате будет цена, потом уточняет цену и условия.
//  • В общем чате бот ведёт три темы («папки»):
//      📥 Новые заявки   — новые заявки и какие заводы на них откликнулись;
//      📊 Статус заявок  — карточка по каждому заводу: кто подтвердил, когда обещал цену, какая цена, что открыто;
//      ❓ Вопросы         — вопросы заводов к команде. Ответ ответом (reply) на сообщение бота уходит заводу.
//  • Раз в день бот присылает сводку: кто не подтвердил, у кого прошёл обещанный срок цены, какие вопросы открыты.
//
// Переменные окружения:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET — обязательно
//   DEEPSEEK_API_KEY  — ИИ-диалог; без него бот спрашивает по списку
//   KV_REST_API_URL / KV_REST_API_TOKEN (или UPSTASH_REDIS_REST_URL / _TOKEN) — хранилище Upstash Redis
//   CRON_SECRET       — Vercel передаёт его в ежедневный запуск сводки
//   COMPANY_INFO      — кто мы и что закупаем (необязательно)
//   TECH_CONTACT      — @username того, кто отвечает на технические вопросы (необязательно)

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

// ---------- время (Казахстан, UTC+5) ----------
const nowKz = () => new Date(Date.now() + 5 * 3600e3);
const today = () => nowKz().toISOString().slice(0, 10);
const stamp = () => nowKz().toISOString().slice(0, 16).replace('T', ' ');
const ruDate = d => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(8, 10) + '.' + d.slice(5, 7) : d || '');

// ---------- предложение завода ----------
const OFFER_FIELDS = [
  ['price', '💰 Цена'], ['incoterms', '🚚 Условия поставки'], ['lead_time', '🏭 Срок изготовления/отгрузки'],
  ['payment', '💳 Оплата'], ['validity', '⏳ Цена действует до'], ['moq', '📦 Мин. партия'], ['standard', '📄 Стандарт/сертификаты']
];
const STATUSES = {
  contact: '👋 Завод вышел на связь',
  confirmed: '📨 Получение заявки подтверждено',
  promised: '🗓 Обещали цену',
  priced: '💰 Цена получена',
  chosen: '✅ Выбран',
  rejected: '❌ Отказ'
};

function autoStatus(o) {
  if (o.status === 'chosen' || o.status === 'rejected') return o.status;
  if (o.fields.price) return 'priced';
  if (o.priceDate) return 'promised';
  if (o.confirmedAt) return 'confirmed';
  return 'contact';
}

function offerCard(o, r) {
  const open = o.questions.filter(q => !q.answered);
  const late = o.priceDate && !o.fields.price && o.priceDate < today();
  const rows = [
    `🏭 <b>${esc(o.factory || 'Завод (название не указано)')}</b> · заявка №${o.req}`,
    `<i>${esc((r && r.text || '').slice(0, 200))}</i>`,
    `Статус: <b>${STATUSES[o.status]}</b>`,
    '',
    `👤 Контакт: ${esc(o.name || '—')} · ${o.user.username ? '@' + esc(o.user.username) : `<a href="tg://user?id=${o.user.id}">написать</a>`}`,
    `📨 Получение подтвердил: ${o.confirmedAt ? esc(o.confirmedAt) : '— ещё нет'}`,
    `🗓 Обещал цену к: ${o.priceDate ? ruDate(o.priceDate) + (late ? ' ⚠️ <b>срок прошёл</b>' : '') : '— не назвал'}`
  ];
  for (const [k, label] of OFFER_FIELDS) if (o.fields[k]) rows.push(`${label}: ${esc(o.fields[k])}`);
  rows.push('', open.length ? `❓ Открытые вопросы (${open.length}):\n` + open.map(q => `• ${esc(q.text)}${q.technical ? ' 🔧' : ''}`).join('\n') : '❓ Открытых вопросов нет');
  rows.push(`🕒 Обновлено: ${o.updated}`);
  return rows.join('\n');
}
const offerButtons = key => ({
  inline_keyboard: [
    [{ text: '🔔 Напомнить про цену', callback_data: `rm|${key}` }],
    [{ text: '✅ Выбрали', callback_data: `st|${key}|chosen` }, { text: '❌ Отказ', callback_data: `st|${key}|rejected` }]
  ]
});

// ---------- ИИ ----------
async function deepseek(messages, json = true, max = 800) {
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({ model: 'deepseek-chat', temperature: 0.3, max_tokens: max, ...(json ? { response_format: { type: 'json_object' } } : {}), messages }),
    signal: AbortSignal.timeout(40000)
  });
  const j = await r.json();
  if (!r.ok) throw new Error('DeepSeek: ' + (j.error && j.error.message || r.status));
  const out = j.choices[0].message.content;
  return json ? JSON.parse(out) : out;
}

const SYSTEM = (r, o) => `Ты — менеджер по закупкам. ${process.env.COMPANY_INFO ? 'Наша компания: ' + process.env.COMPANY_INFO + '.' : ''}
Сегодня ${today()}. В Telegram тебе пишет представитель завода-поставщика по нашей заявке №${r.id}:
"""${r.text}"""
Веди переговоры вежливо, коротко, по одному-два вопроса за сообщение. Порядок:
1. Узнай имя собеседника и название завода (если неизвестны).
2. Попроси подтвердить, что заявку получили и изучили.
3. Спроси, к какой точной дате дадут цену. Размытое «скоро» не принимай — попроси конкретный день.
4. Когда дают цену — уточни то, чего не хватает: цена за единицу и валюта, условия поставки (Incoterms и место),
   срок изготовления и отгрузки, условия оплаты, до какой даты действует цена, минимальная партия, стандарт и сертификаты.
5. Если завод задаёт вопрос, ответа на который нет в заявке, — не придумывай. Скажи, что передал команде и вернёшься с ответом,
   и запиши вопрос в new_questions (technical=true, если вопрос про марку, размеры, допуски, чертежи, стандарты).
Нельзя: соглашаться на цену, размещать заказ, обещать оплату или сроки от нашего имени.
Пиши на языке собеседника (русский, английский, китайский и т.д.).
Ответь строго JSON:
{"reply":"текст заводу","reply_ru":"тот же текст по-русски","said_ru":"сообщение завода по-русски, кратко","lang":"ru|en|zh|...",
 "name":"","factory":"","confirmed":false,"price_date":"ГГГГ-ММ-ДД или пусто",
 "fields":{"price":"","incoterms":"","lead_time":"","payment":"","validity":"","moq":"","standard":""},
 "new_questions":[{"text":"вопрос завода по-русски","technical":false}]}
В name, factory, fields — всё, что известно на сейчас, включая ранее собранное. confirmed=true, если получение заявки подтверждено (сейчас или раньше).`;

async function askAI(r, o, text) {
  const known = JSON.stringify({ name: o.name, factory: o.factory, confirmed: !!o.confirmedAt, price_date: o.priceDate, fields: o.fields });
  return deepseek([
    { role: 'system', content: SYSTEM(r, o) },
    ...o.history.slice(-16),
    { role: 'user', content: `Уже известно: ${known}\nСообщение завода: ${text}` }
  ]);
}

// Запасной вариант без ИИ.
const STEPS = [
  ['name', 'Здравствуйте! Я менеджер по закупкам. Как к вам обращаться?'],
  ['factory', 'Какой завод или компанию вы представляете?'],
  ['confirmed', 'Подтвердите, пожалуйста, что заявку получили (ответьте «да»).'],
  ['price_date', 'К какой дате сможете дать цену? Напишите число, например 25.12.'],
  ['price', 'Какая цена за единицу и в какой валюте?'],
  ['incoterms', 'На каких условиях поставка (EXW, FCA, DAP…) и откуда?'],
  ['lead_time', 'Какой срок изготовления и отгрузки?'],
  ['payment', 'Какие условия оплаты?'],
  ['validity', 'До какой даты действует цена?']
];
function parseDate(t) {
  const m = /(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?/.exec(t);
  if (!m) return '';
  const y = m[3] ? (m[3].length === 2 ? '20' + m[3] : m[3]) : today().slice(0, 4);
  return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}
function scripted(o, text) {
  const out = { name: o.name, factory: o.factory, confirmed: !!o.confirmedAt, price_date: o.priceDate, fields: { ...o.fields }, new_questions: [] };
  const v = text.trim().slice(0, 300);
  const isQuestion = /\?\s*$/.test(v);
  if (isQuestion) out.new_questions.push({ text: v, technical: false });
  else if (o.asked === 'name') out.name = v.slice(0, 60);
  else if (o.asked === 'factory') out.factory = v.slice(0, 100);
  else if (o.asked === 'confirmed') out.confirmed = /^(да|yes|ok|получил|подтвержда|是|好)/i.test(v);
  else if (o.asked === 'price_date') out.price_date = parseDate(v);
  else if (o.asked) out.fields[o.asked] = v;
  const val = k => (k === 'confirmed' ? out.confirmed : ['name', 'factory', 'price_date'].includes(k) ? out[k] : out.fields[k]);
  const next = STEPS.find(([k]) => !val(k));
  out.ask = next ? next[0] : null;
  out.reply = (out.new_questions.length ? 'Передал ваш вопрос команде, вернусь с ответом. ' : '') +
    (next ? next[1] : 'Спасибо, всё записал и передал команде. Если что-то изменится — пишите сюда.');
  out.reply_ru = out.reply;
  return out;
}

// ---------- общий чат команды ----------
async function logTo(cfg, topic, text, extra = {}) {
  if (!cfg || !cfg.topics || !cfg.topics[topic]) return null;
  return send(cfg.chatId, text, { message_thread_id: cfg.topics[topic], ...extra });
}
async function refreshCard(cfg, o, r) {
  if (!cfg) return;
  if (o.cardMsgId) {
    const ok = await tg('editMessageText', { chat_id: cfg.chatId, message_id: o.cardMsgId, text: offerCard(o, r), parse_mode: 'HTML', reply_markup: offerButtons(o.key), disable_web_page_preview: true });
    if (ok) return;
  }
  const m = await logTo(cfg, 'status', offerCard(o, r), { reply_markup: offerButtons(o.key) });
  if (m) o.cardMsgId = m.message_id;
}
const replyIn = msg => (msg.is_topic_message && msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {});

// ---------- разговор с заводом (личка бота) ----------
async function openOffers(userId) { return (await db.get(`user:${userId}`)) || []; }

async function supplierTurn(msg) {
  const text = (msg.text || msg.caption || '').trim();
  const cfg = await db.get('cfg');
  const start = /^\/start(?:\s+z(\d+))?/.exec(text);

  let key = await db.get(`conv:${msg.from.id}`);
  if (start) {
    const id = start[1] ? Number(start[1]) : null;
    if (!id) {
      const mine = await openOffers(msg.from.id);
      if (!mine.length) return send(msg.chat.id, 'Здравствуйте! Я менеджер по закупкам. Чтобы начать, откройте ссылку из нашей заявки или напишите номер заявки, например: <b>12</b>.');
      return send(msg.chat.id, 'Здравствуйте! Продолжаем по вашей заявке. Если хотите перейти к другой — напишите её номер.');
    }
    key = await attach(msg, id, cfg);
    if (!key) return send(msg.chat.id, `Заявка №${id} не найдена или закрыта. Проверьте ссылку.`);
    return firstTurn(msg, key, cfg);
  }
  if (/^\d{1,6}$/.test(text) && (!key || !(await db.get(key)))) {
    const k = await attach(msg, Number(text), cfg);
    if (!k) return send(msg.chat.id, `Заявка №${text} не найдена или закрыта.`);
    return firstTurn(msg, k, cfg);
  }
  if (/^\d{1,6}$/.test(text) && key) {
    const k = await attach(msg, Number(text), cfg);
    if (k && k !== key) return firstTurn(msg, k, cfg);
  }
  if (!key) return send(msg.chat.id, 'Здравствуйте! Напишите, пожалуйста, номер заявки, по которой вы пишете, или откройте ссылку из письма.');
  if (!text) return send(msg.chat.id, 'Пока я читаю только текст. Цену и условия напишите, пожалуйста, сообщением. Файл можно отправить менеджеру напрямую.');
  return talk(msg, key, text, cfg);
}

async function attach(msg, id, cfg) {
  const r = await db.get(`req:${id}`);
  if (!r || r.closed) return null;
  const key = `offer:${id}:${msg.from.id}`;
  let o = await db.get(key);
  if (!o) {
    o = { key, req: id, user: { id: msg.from.id, username: msg.from.username || '', first_name: msg.from.first_name || '' },
          chatId: msg.chat.id, name: '', factory: '', confirmedAt: '', priceDate: '', fields: {}, questions: [],
          history: [], asked: null, status: 'contact', created: stamp(), updated: stamp(), lang: 'ru' };
    await db.set(key, o);
    if (!r.offers.includes(key)) { r.offers.push(key); await db.set(`req:${id}`, r); }
    const mine = await openOffers(msg.from.id);
    if (!mine.includes(key)) { mine.push(key); await db.set(`user:${msg.from.id}`, mine); }
    await logTo(cfg, 'new', `👋 По заявке №${id} вышел на связь ${o.user.username ? '@' + esc(o.user.username) : esc(o.user.first_name)}`, r.newMsgId ? { reply_to_message_id: r.newMsgId } : {});
  }
  await db.set(`conv:${msg.from.id}`, key);
  return key;
}

async function firstTurn(msg, key, cfg) {
  const o = await db.get(key); const r = await db.get(`req:${o.req}`);
  return talk(msg, key, `[Завод открыл заявку №${r.id}. Поздоровайся, коротко перескажи заявку и начни с первого шага.]`, cfg, true);
}

async function talk(msg, key, text, cfg, system = false) {
  const o = await db.get(key); const r = await db.get(`req:${o.req}`);
  await tg('sendChatAction', { chat_id: msg.chat.id, action: 'typing' });

  let out;
  if (process.env.DEEPSEEK_API_KEY) {
    try { out = await askAI(r, o, text); } catch (e) { console.error(e); }
  }
  if (!out) {
    out = system ? scripted({ ...o, asked: null }, '') : scripted(o, text);
    if (system) out.reply = `Здравствуйте! Это заявка №${r.id}: ${r.text}\n\n` + out.reply;
  }

  if (out.name) o.name = String(out.name).slice(0, 60);
  if (out.factory) o.factory = String(out.factory).slice(0, 100);
  if (out.confirmed && !o.confirmedAt) o.confirmedAt = `${stamp()}${o.name ? ', ' + o.name : ''}`;
  if (out.price_date && /^\d{4}-\d{2}-\d{2}$/.test(out.price_date) && out.price_date !== o.priceDate) {
    if (o.priceDate) o.priceDateHistory = [...(o.priceDateHistory || []), o.priceDate];
    o.priceDate = out.price_date;
  }
  for (const [k] of OFFER_FIELDS) { const v = out.fields && out.fields[k]; if (v && String(v).trim()) o.fields[k] = String(v).trim().slice(0, 200); }
  if ('ask' in out) o.asked = out.ask;
  if (out.lang) o.lang = out.lang;
  const prev = o.status;
  o.status = autoStatus(o);
  o.updated = stamp();

  const reply = String(out.reply || 'Спасибо! Подскажите, к какой дате будет цена?').slice(0, 3500);
  if (!system) o.history.push({ role: 'user', content: text });
  o.history.push({ role: 'assistant', content: reply });
  o.history = o.history.slice(-20);

  // Вопросы завода → папка «Вопросы»
  for (const q of (out.new_questions || []).slice(0, 3)) {
    if (!q || !q.text) continue;
    const qid = (o.questions.length ? o.questions[o.questions.length - 1].id : 0) + 1;
    const tech = !!q.technical && process.env.TECH_CONTACT ? ` ${esc(process.env.TECH_CONTACT)}` : '';
    const m = await logTo(cfg, 'questions',
      `❓ <b>${esc(o.factory || o.name || 'Завод')}</b> · заявка №${o.req}${q.technical ? ' · 🔧 технический' : ''}${tech}\n${esc(q.text)}\n\n<i>Ответьте на это сообщение (reply) — бот передаст ответ заводу.</i>`);
    o.questions.push({ id: qid, text: String(q.text).slice(0, 400), technical: !!q.technical, at: stamp(), answered: false, msgId: m ? m.message_id : null });
    if (m) await db.set(`qmsg:${m.message_id}`, { key, qid });
  }

  // Важные события → «Новые заявки» (ветка заявки)
  const thread = r.newMsgId ? { reply_to_message_id: r.newMsgId } : {};
  const who = esc(o.factory || o.name || 'Завод');
  if (prev !== o.status && o.status === 'confirmed') await logTo(cfg, 'new', `📨 ${who} подтвердил получение заявки №${o.req}`, thread);
  if (prev !== o.status && o.status === 'promised') await logTo(cfg, 'new', `🗓 ${who} обещал цену по заявке №${o.req} к ${ruDate(o.priceDate)}`, thread);
  if (prev !== o.status && o.status === 'priced') await logTo(cfg, 'new', `💰 ${who} дал цену по заявке №${o.req}: ${esc(o.fields.price)}`, thread);

  await refreshCard(cfg, o, r);
  await db.set(key, o);
  return send(msg.chat.id, esc(reply));
}

// ---------- команды в общем чате ----------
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
    new: 'Здесь новые заявки и всё, что по ним происходит: кто из заводов вышел на связь, подтвердил, обещал цену, дал цену.',
    status: 'Здесь карточка по каждому заводу: кто подтвердил, когда обещал цену, условия и открытые вопросы. Кнопки под карточкой — напомнить заводу, выбрать или отказать.',
    questions: 'Здесь вопросы заводов к нам. Ответьте на сообщение бота (reply) — ответ уйдёт заводу.'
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
    'Как пользоваться:',
    '• <code>/zayavka текст</code> — новая заявка. Бот даст ссылку для завода — вставьте её в заявку.',
    '• <code>/zayavki</code> — открытые заявки и заводы по ним.',
    '• <code>/svodka</code> — кто не подтвердил, у кого прошёл срок цены, открытые вопросы.',
    '• <code>/zakryt 5</code> — закрыть заявку №5.',
    '• Ответ (reply) на вопрос в папке «Вопросы» уходит заводу.'
  ].join('\n'), replyIn(msg));
}

async function newRequest(msg, cfg, text) {
  if (!text) return send(msg.chat.id, 'Напишите заявку после команды, например:\n<code>/zayavka Лист S355NL 20 мм, 28 т, доставка Актау, нужно до 15.01</code>', replyIn(msg));
  const id = await db.incr('req:seq');
  const author = msg.from.username ? '@' + msg.from.username : msg.from.first_name;
  const r = { id, text: text.slice(0, 1500), by: author, created: stamp(), offers: [], closed: false };
  const bot = await me();
  const link = `https://t.me/${bot ? bot.username : 'bot'}?start=z${id}`;
  const m = await logTo(cfg, 'new', `🆕 <b>Заявка №${id}</b> от ${esc(author)}\n${esc(r.text)}\n\n🔗 Ссылка для заводов: ${link}`);
  if (m) r.newMsgId = m.message_id;
  await db.set(`req:${id}`, r);
  const idx = (await db.get('req:index')) || [];
  idx.unshift(id); await db.set('req:index', idx.slice(0, 300));
  return send(msg.chat.id, `Заявка №${id} создана.\nВставьте в письмо заводу строку:\n\n<code>По этой заявке пишите в Telegram: ${link}</code>`, replyIn(msg));
}

async function listRequests(msg) {
  const idx = ((await db.get('req:index')) || []).slice(0, 30);
  const lines = [];
  for (const id of idx) {
    const r = await db.get(`req:${id}`);
    if (!r || r.closed) continue;
    lines.push(`<b>№${r.id}</b> ${esc(r.text.slice(0, 80))}`);
    if (!r.offers.length) lines.push('   — заводы ещё не вышли на связь');
    for (const k of r.offers) { const o = await db.get(k); if (o) lines.push(`   • ${esc(o.factory || o.name || 'завод')}: ${STATUSES[o.status]}${o.priceDate && !o.fields.price ? ' к ' + ruDate(o.priceDate) : ''}`); }
  }
  return send(msg.chat.id, lines.length ? lines.join('\n') : 'Открытых заявок нет.', replyIn(msg));
}

async function digest() {
  const idx = ((await db.get('req:index')) || []).slice(0, 100);
  const t = today();
  const noConfirm = [], late = [], soon = [], questions = [];
  for (const id of idx) {
    const r = await db.get(`req:${id}`);
    if (!r || r.closed) continue;
    for (const k of r.offers) {
      const o = await db.get(k);
      if (!o || o.status === 'rejected' || o.status === 'chosen') continue;
      const name = `${esc(o.factory || o.name || 'завод')} (№${r.id})`;
      if (!o.confirmedAt) noConfirm.push(name);
      if (o.priceDate && !o.fields.price && o.priceDate < t) late.push(`${name} — обещал к ${ruDate(o.priceDate)}${o.priceDateHistory && o.priceDateHistory.length ? `, переносил ${o.priceDateHistory.length} раз` : ''}`);
      else if (o.priceDate && !o.fields.price && o.priceDate === t) soon.push(`${name} — сегодня`);
      for (const q of o.questions) if (!q.answered) questions.push(`${name}: ${esc(q.text)}${q.technical ? ' 🔧' : ''}`);
    }
  }
  const block = (title, arr) => (arr.length ? `\n<b>${title}</b>\n` + arr.map(x => '• ' + x).join('\n') : '');
  const body = block('⚠️ Прошёл срок цены', late) + block('🗓 Цена обещана на сегодня', soon) + block('📨 Не подтвердили получение', noConfirm) + block('❓ Открытые вопросы', questions);
  return `📋 <b>Сводка на ${ruDate(t)}</b>` + (body || '\nВсё под контролем: просрочек и открытых вопросов нет.');
}

async function answerQuestion(msg, cfg) {
  const link = await db.get(`qmsg:${msg.reply_to_message.message_id}`);
  if (!link) return false;
  const o = await db.get(link.key);
  const q = o && o.questions.find(x => x.id === link.qid);
  if (!o || !q) return false;
  const text = (msg.text || '').trim();
  if (!text) return true;
  let toSupplier = text;
  if (o.lang && o.lang !== 'ru' && process.env.DEEPSEEK_API_KEY) {
    try { toSupplier = await deepseek([{ role: 'system', content: `Переведи сообщение менеджера по закупкам на язык "${o.lang}". Только перевод.` }, { role: 'user', content: text }], false, 600); } catch (e) { console.error(e); }
  }
  const sent = await send(o.chatId, esc(toSupplier));
  q.answered = true; q.answer = text; q.answeredBy = msg.from.username ? '@' + msg.from.username : msg.from.first_name; q.answeredAt = stamp();
  o.history.push({ role: 'assistant', content: toSupplier });
  o.updated = stamp();
  const r = await db.get(`req:${o.req}`);
  await refreshCard(cfg, o, r);
  await db.set(link.key, o);
  await send(msg.chat.id, sent ? '✅ Ответ передан заводу.' : '⚠️ Не удалось отправить — завод заблокировал бота?', { ...replyIn(msg), reply_to_message_id: msg.message_id });
  return true;
}

async function onGroupMessage(msg, cfg) {
  const text = (msg.text || '').trim();
  const m = /^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/.exec(text);
  const cmd = m && m[1]; const arg = m ? m[2].trim() : '';
  if (cmd === 'setup') return setup(msg);
  if (!cfg || msg.chat.id !== cfg.chatId) return;

  if (msg.reply_to_message && msg.reply_to_message.from && (await me()) && msg.reply_to_message.from.id === (await me()).id && !cmd) {
    if (await answerQuestion(msg, cfg)) return;
  }
  if (cmd === 'zayavka') return newRequest(msg, cfg, arg);
  if (cmd === 'zayavki') return listRequests(msg);
  if (cmd === 'svodka') return send(msg.chat.id, await digest(), replyIn(msg));
  if (cmd === 'zakryt') {
    const r = await db.get(`req:${Number(arg)}`);
    if (!r) return send(msg.chat.id, 'Пример: /zakryt 5', replyIn(msg));
    r.closed = true; await db.set(`req:${r.id}`, r);
    await logTo(cfg, 'new', `🏁 Заявка №${r.id} закрыта (${esc(msg.from.first_name)})`, r.newMsgId ? { reply_to_message_id: r.newMsgId } : {});
    return send(msg.chat.id, `Заявка №${r.id} закрыта.`, replyIn(msg));
  }
}

async function onCallback(q) {
  const cfg = await db.get('cfg');
  if (!cfg || !q.message || q.message.chat.id !== cfg.chatId) return tg('answerCallbackQuery', { callback_query_id: q.id });
  const [act, key, code] = String(q.data || '').split('|');
  const o = key && (await db.get(key));
  if (!o) return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Не найдено' });
  const r = await db.get(`req:${o.req}`);
  const by = q.from.username ? '@' + q.from.username : q.from.first_name;
  if (act === 'st' && STATUSES[code]) {
    o.status = code; o.updated = stamp();
    await refreshCard(cfg, o, r); await db.set(key, o);
    await logTo(cfg, 'new', `${STATUSES[code]}: ${esc(o.factory || o.name || 'завод')} по заявке №${o.req} (${esc(by)})`, r.newMsgId ? { reply_to_message_id: r.newMsgId } : {});
    return tg('answerCallbackQuery', { callback_query_id: q.id, text: STATUSES[code] });
  }
  if (act === 'rm') {
    const ru = o.priceDate ? `Добрый день! Напоминаем про цену по заявке №${o.req}: вы обещали её к ${ruDate(o.priceDate)}. Когда сможете прислать?`
                           : `Добрый день! Подскажите, пожалуйста, к какой дате будет цена по заявке №${o.req}?`;
    let txt = ru;
    if (o.lang && o.lang !== 'ru' && process.env.DEEPSEEK_API_KEY) {
      try { txt = await deepseek([{ role: 'system', content: `Переведи на язык "${o.lang}". Только перевод.` }, { role: 'user', content: ru }], false, 300); } catch (e) { console.error(e); }
    }
    const ok = await send(o.chatId, esc(txt));
    o.history.push({ role: 'assistant', content: txt }); await db.set(key, o);
    return tg('answerCallbackQuery', { callback_query_id: q.id, text: ok ? 'Напоминание отправлено' : 'Не удалось отправить' });
  }
  return tg('answerCallbackQuery', { callback_query_id: q.id });
}

// ---------- вход ----------
module.exports = async (req, res) => {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!process.env.TELEGRAM_BOT_TOKEN || !secret) return res.status(500).json({ error: 'Не заданы TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET' });

  if (req.method === 'GET') {
    // Ежедневная сводка (Vercel Cron присылает Authorization: Bearer CRON_SECRET)
    if (req.query.cron) {
      const auth = req.headers.authorization || '';
      if (!(process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`) && req.query.cron !== secret) return res.status(401).end();
      const cfg = await db.get('cfg');
      if (cfg) await logTo(cfg, 'status', await digest());
      return res.status(200).json({ ok: true });
    }
    // Однократная настройка: https://<сайт>/api/tgbot?setup=<TELEGRAM_WEBHOOK_SECRET>
    if (req.query.setup !== secret) return res.status(200).json({ ok: true });
    const url = `https://${req.headers['x-forwarded-host'] || req.headers.host}/api/tgbot`;
    const hook = await tg('setWebhook', { url, secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
    await tg('setMyCommands', { commands: [{ command: 'start', description: 'Начать по заявке' }] });
    await tg('setMyCommands', { scope: { type: 'all_group_chats' }, commands: [
      { command: 'zayavka', description: 'Новая заявка: /zayavka текст' },
      { command: 'zayavki', description: 'Открытые заявки и заводы' },
      { command: 'svodka', description: 'Сводка: просрочки и вопросы' },
      { command: 'zakryt', description: 'Закрыть заявку: /zakryt 5' },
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
      if (u.message.chat.type === 'private') await supplierTurn(u.message);
      else await onGroupMessage(u.message, await db.get('cfg'));
    }
  } catch (e) { console.error(e); }
  return res.status(200).end();
};
