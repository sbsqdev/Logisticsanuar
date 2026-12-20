// Telegram-бот «ИИ-менеджер по закупкам».
// Клиент пишет боту (в личку или в общий чат группы) → бот спрашивает имя,
// заводит заявку и задаёт вопросы, пока не соберёт всё для коммерческого предложения.
// В группе менеджеров бот ведёт три темы («папки»): Новые заявки, Статус заявок, Вопросы.
//
// Переменные окружения:
//   TELEGRAM_BOT_TOKEN      — токен от @BotFather (обязательно)
//   TELEGRAM_WEBHOOK_SECRET — любая длинная строка, защищает вебхук (обязательно)
//   DEEPSEEK_API_KEY        — ИИ-ответы; без него бот задаёт вопросы по списку
//   KV_REST_API_URL / KV_REST_API_TOKEN (или UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
//                           — хранилище Upstash Redis; без него данные живут только в памяти
//   COMPANY_INFO            — пара строк о компании и товарах (необязательно)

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
  async get(k) {
    const v = R_URL() ? await redis(['GET', k]) : mem.get(k);
    return v ? JSON.parse(v) : null;
  },
  async set(k, v) {
    const s = JSON.stringify(v);
    if (R_URL()) await redis(['SET', k, s]); else mem.set(k, s);
  },
  async incr(k) {
    if (R_URL()) return redis(['INCR', k]);
    const n = (Number(mem.get(k)) || 0) + 1; mem.set(k, String(n)); return n;
  },
  // true — если ключ поставлен впервые (защита от повторной доставки апдейта)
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

// ---------- заявка ----------
const FIELDS = [
  ['product', '📦 Что нужно', 'Что именно нужно закупить?'],
  ['specs', '📐 Характеристики', 'Уточните, пожалуйста, марку, размеры или ГОСТ.'],
  ['quantity', '⚖️ Количество', 'Какой объём нужен (штуки, тонны, метры)?'],
  ['city', '📍 Доставка куда', 'В какой город и на какой адрес нужна доставка?'],
  ['deadline', '📅 Срок', 'К какому сроку нужна поставка?'],
  ['budget', '💵 Бюджет', 'Есть ли ориентир по бюджету или цене за единицу?'],
  ['payment', '💳 Оплата', 'Какие условия оплаты вам удобны: предоплата, частями, по факту?'],
  ['documents', '📄 Документы', 'Нужны ли сертификаты, паспорта качества или закрывающие документы с НДС?'],
  ['analogs', '🔁 Аналоги', 'Рассматриваете ли аналоги, если точной позиции не будет?'],
  ['company', '🏢 Компания', 'Как называется ваша компания (или вы покупаете как частное лицо)?'],
  ['phone', '📞 Телефон', 'Оставьте, пожалуйста, номер телефона для связи.']
];
const REQUIRED = ['product', 'quantity', 'city', 'deadline', 'phone'];

const STATUSES = {
  new: '🆕 Новая',
  collecting: '🔄 Собираем информацию',
  ready: '✅ Информация собрана — ждёт расчёта',
  work: '🛠 В работе у менеджера',
  kp: '💰 Коммерческое предложение отправлено',
  closed: '🏁 Закрыта'
};
const AUTO_ORDER = ['new', 'collecting', 'ready'];
const CLIENT_NOTE = {
  work: 'Менеджер взял вашу заявку в работу.',
  kp: 'Коммерческое предложение по вашей заявке готово. Менеджер свяжется с вами.',
  closed: 'Заявка закрыта. Спасибо, что обратились!'
};

function card(c) {
  const rows = [`📋 <b>Заявка №${c.id}</b>`, `Статус: <b>${STATUSES[c.status]}</b>`, '', `👤 Имя: ${esc(c.name)}`];
  for (const [k, label] of FIELDS) if (c.fields[k]) rows.push(`${label}: ${esc(c.fields[k])}`);
  const missing = REQUIRED.filter(k => !c.fields[k]).map(k => FIELDS.find(f => f[0] === k)[1].replace(/^\S+\s/, ''));
  if (missing.length) rows.push('', `⏳ Не хватает: ${missing.join(', ')}`);
  rows.push('', `💬 Telegram: ${c.user.username ? '@' + esc(c.user.username) : `<a href="tg://user?id=${c.user.id}">${esc(c.user.first_name || 'клиент')}</a>`}`);
  rows.push(`🕒 Создана: ${c.created}`);
  return rows.join('\n');
}
const buttons = id => ({
  inline_keyboard: [
    [{ text: '🛠 В работу', callback_data: `st:${id}:work` }, { text: '💰 КП отправлено', callback_data: `st:${id}:kp` }],
    [{ text: '🏁 Закрыть', callback_data: `st:${id}:closed` }, { text: '🔄 Вернуть в сбор', callback_data: `st:${id}:collecting` }]
  ]
});

// ---------- ИИ ----------
const SYSTEM = () => `Ты — менеджер по закупкам. Общаешься с клиентом в Telegram и принимаешь заявку на закупку.
${process.env.COMPANY_INFO ? 'О компании: ' + process.env.COMPANY_INFO + '\n' : ''}Твоя задача — вежливо и коротко собрать всё, что нужно для коммерческого предложения.
Порядок:
1. Если имя клиента неизвестно — сначала спроси, как к нему обращаться. Больше ничего не спрашивай, пока не узнаешь имя.
2. Потом по одному вопросу за сообщение (максимум два связанных) уточняй поля:
   product (что нужно), specs (марка, размеры, ГОСТ), quantity (объём), city (город и адрес доставки),
   deadline (срок), budget (бюджет), payment (условия оплаты), documents (сертификаты, НДС),
   analogs (подойдут ли аналоги), company (компания), phone (телефон).
   Обязательные: product, quantity, city, deadline, phone. Остальные спроси, если клиент не против.
3. Если ответ размытый («побольше», «скоро») — переспроси конкретно.
4. Когда обязательные поля собраны — коротко перечисли, что записал, скажи, что менеджер подготовит
   коммерческое предложение, и спроси, есть ли ещё пожелания. После этого продолжай отвечать и уточнять детали.
Не называй цены и сроки от себя, не обещай наличие. Пиши на языке клиента, по-человечески, без канцелярита, 1–3 предложения.
Ответь строго JSON-объектом:
{"reply":"текст клиенту","name":"имя клиента или пусто","fields":{"product":"","specs":"","quantity":"","city":"","deadline":"","budget":"","payment":"","documents":"","analogs":"","company":"","phone":""},"done":false}
В fields — всё, что известно на сейчас (включая ранее собранное). done=true, когда обязательные поля заполнены.`;

async function askAI(c, text) {
  const known = JSON.stringify({ name: c.name, fields: c.fields });
  const messages = [
    { role: 'system', content: SYSTEM() },
    ...c.history.slice(-16),
    { role: 'user', content: `Уже известно: ${known}\nСообщение клиента: ${text}` }
  ];
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({ model: 'deepseek-chat', temperature: 0.3, max_tokens: 700, response_format: { type: 'json_object' }, messages }),
    signal: AbortSignal.timeout(40000)
  });
  const j = await r.json();
  if (!r.ok) throw new Error('DeepSeek: ' + (j.error && j.error.message || r.status));
  return JSON.parse(j.choices[0].message.content);
}

// Запасной вариант без ИИ: вопросы по списку.
function scripted(c, text) {
  const out = { name: c.name, fields: { ...c.fields } };
  if (!c.name) {
    if (c.asked === 'name') out.name = text.trim().slice(0, 60);
    else { out.reply = 'Здравствуйте! Я менеджер по закупкам. Как к вам обращаться?'; out.ask = 'name'; return out; }
  } else if (c.asked && c.asked !== 'name') out.fields[c.asked] = text.trim().slice(0, 300);
  const next = FIELDS.find(([k]) => !out.fields[k]);
  const hello = !c.name && out.name ? `Приятно познакомиться, ${out.name}! ` : '';
  if (next) { out.reply = hello + next[2]; out.ask = next[0]; }
  else { out.reply = 'Спасибо, всё записал. Менеджер подготовит коммерческое предложение. Если появятся пожелания — пишите сюда.'; out.ask = null; }
  out.done = REQUIRED.every(k => out.fields[k]);
  return out;
}

// ---------- основная логика ----------
const today = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

async function logTo(cfg, topic, text, extra = {}) {
  if (!cfg || !cfg.topics || !cfg.topics[topic]) return null;
  return send(cfg.chatId, text, { message_thread_id: cfg.topics[topic], ...extra });
}

async function refreshCard(cfg, c) {
  if (!cfg || !c.statusMsgId) return;
  await tg('editMessageText', { chat_id: cfg.chatId, message_id: c.statusMsgId, text: card(c), parse_mode: 'HTML', reply_markup: buttons(c.id), disable_web_page_preview: true });
}

async function clientTurn(msg) {
  const text = (msg.text || msg.caption || '').trim();
  if (!text) return send(msg.chat.id, 'Пока я понимаю только текст. Напишите, пожалуйста, словами.', replyIn(msg));
  const key = `conv:${msg.chat.id}:${msg.from.id}`;
  const cfg = await db.get('cfg');
  let c = await db.get(key);
  if (!c || c.status === 'closed' || /^\/(start|new)\b/.test(text)) {
    c = { id: null, status: 'new', name: '', fields: {}, history: [], asked: null, chatId: msg.chat.id, thread: msg.is_topic_message ? msg.message_thread_id : null,
          user: { id: msg.from.id, username: msg.from.username || '', first_name: msg.from.first_name || '' }, first: '' };
  }
  const clientText = /^\/(start|new)\b/.test(text) ? 'Здравствуйте' : text;
  if (!c.first && clientText !== 'Здравствуйте') c.first = clientText.slice(0, 500);

  await tg('sendChatAction', { chat_id: msg.chat.id, action: 'typing', ...(msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {}) });

  let out;
  if (process.env.DEEPSEEK_API_KEY) {
    try { out = await askAI(c, clientText); }
    catch (e) { console.error(e); out = scripted(c, clientText); }
  } else out = scripted(c, clientText);

  const hadName = !!c.name;
  if (out.name) c.name = String(out.name).slice(0, 60);
  if (c.first && c.first === c.name) c.first = '';
  for (const [k] of FIELDS) {
    const v = out.fields && out.fields[k];
    if (v && String(v).trim()) c.fields[k] = String(v).trim().slice(0, 300);
  }
  if ('ask' in out) c.asked = out.ask;
  const reply = String(out.reply || 'Расскажите, пожалуйста, что нужно закупить?').slice(0, 3500);
  c.history.push({ role: 'user', content: clientText }, { role: 'assistant', content: reply });
  c.history = c.history.slice(-20);

  // Имя узнали впервые — заводим заявку и раскладываем по папкам
  if (!hadName && c.name && !c.id) {
    c.id = await db.incr('req:seq');
    c.created = today();
    c.status = 'collecting';
    await db.set(`req:${c.id}`, key);
    const idx = (await db.get('req:index')) || [];
    idx.unshift(c.id); await db.set('req:index', idx.slice(0, 300));
    const n = await logTo(cfg, 'new', `🆕 <b>Новая заявка №${c.id}</b>\n👤 ${esc(c.name)}${c.user.username ? ' (@' + esc(c.user.username) + ')' : ''}\n💬 ${esc(c.first || '—')}`);
    if (n) c.newMsgId = n.message_id;
    const s = await logTo(cfg, 'status', card(c), { reply_markup: buttons(c.id) });
    if (s) c.statusMsgId = s.message_id;
  }

  if (c.id) {
    if (out.done && AUTO_ORDER.indexOf(c.status) > -1 && AUTO_ORDER.indexOf(c.status) < 2) {
      c.status = 'ready';
      await logTo(cfg, 'new', `✅ Заявка №${c.id} (${esc(c.name)}): информация собрана, можно считать КП.`, c.newMsgId ? { reply_to_message_id: c.newMsgId } : {});
    }
    await logTo(cfg, 'questions', `№${c.id} · ${esc(c.name)}\n💬 <i>${esc(clientText.slice(0, 800))}</i>\n❓ ${esc(reply)}`);
    await refreshCard(cfg, c);
  }

  await db.set(key, c);
  return send(msg.chat.id, esc(reply), replyIn(msg));
}
const replyIn = msg => (msg.message_thread_id && msg.is_topic_message ? { message_thread_id: msg.message_thread_id } : {});

async function isAdmin(chatId, userId) {
  const m = await tg('getChatMember', { chat_id: chatId, user_id: userId });
  return !!m && (m.status === 'creator' || m.status === 'administrator');
}

async function setup(msg) {
  if (msg.chat.type !== 'supergroup' || !msg.chat.is_forum)
    return send(msg.chat.id, 'Нужна группа с включёнными темами: Настройки группы → Темы → включить. Затем дайте боту права администратора с «Управлением темами» и снова отправьте /setup.');
  if (!(await isAdmin(msg.chat.id, msg.from.id))) return send(msg.chat.id, 'Команду /setup может дать только администратор группы.', replyIn(msg));
  const old = await db.get('cfg');
  const topics = old && old.chatId === msg.chat.id ? old.topics : {};
  const want = { new: ['📥 Новые заявки', 0x6FB9F0], status: ['📊 Статус заявок', 0xFFD67E], questions: ['❓ Вопросы', 0xCB86DB] };
  for (const [k, [name, color]] of Object.entries(want)) {
    if (topics[k]) continue;
    const t = await tg('createForumTopic', { chat_id: msg.chat.id, name, icon_color: color });
    if (!t) return send(msg.chat.id, 'Не получилось создать тему. Проверьте, что бот — администратор с правом «Управление темами».');
    topics[k] = t.message_thread_id;
  }
  await db.set('cfg', { chatId: msg.chat.id, topics });
  await logTo({ chatId: msg.chat.id, topics }, 'new', 'Сюда падают новые заявки.');
  await logTo({ chatId: msg.chat.id, topics }, 'status', 'Здесь карточка каждой заявки. Кнопки под карточкой меняют статус.');
  await logTo({ chatId: msg.chat.id, topics }, 'questions', 'Здесь все вопросы, которые бот задаёт клиентам, и их ответы.');
  return send(msg.chat.id, '✅ Готово. Созданы папки: «Новые заявки», «Статус заявок», «Вопросы».\nКлиенты пишут боту в личку или в общий чат группы — бот сам заведёт заявку.\nКоманды: /zayavki — список заявок, /status 5 kp — сменить статус (new, collecting, ready, work, kp, closed).', replyIn(msg));
}

async function setStatus(id, code, cfg) {
  const key = await db.get(`req:${id}`);
  const c = key && (await db.get(key));
  if (!c || !STATUSES[code]) return null;
  c.status = code;
  await db.set(key, c);
  await refreshCard(cfg, c);
  if (CLIENT_NOTE[code]) await send(c.chatId, `Заявка №${c.id}: ${CLIENT_NOTE[code]}`, c.thread ? { message_thread_id: c.thread } : {});
  return c;
}

async function onMessage(msg) {
  if (!msg.from || msg.from.is_bot) return;
  const text = (msg.text || '').trim();
  const cmd = (text.match(/^\/(\w+)(?:@\w+)?/) || [])[1];
  const cfg = await db.get('cfg');
  const inManagers = cfg && msg.chat.id === cfg.chatId;

  if (cmd === 'setup') return setup(msg);

  if (inManagers && cmd === 'zayavki') {
    const idx = ((await db.get('req:index')) || []).slice(0, 30);
    const lines = [];
    for (const id of idx) {
      const key = await db.get(`req:${id}`); const c = key && (await db.get(key));
      if (c && c.status !== 'closed') lines.push(`№${c.id} · ${esc(c.name)} · ${STATUSES[c.status]}${c.fields.product ? ' · ' + esc(c.fields.product) : ''}`);
    }
    return send(msg.chat.id, lines.length ? '<b>Открытые заявки</b>\n' + lines.join('\n') : 'Открытых заявок нет.', replyIn(msg));
  }
  if (inManagers && cmd === 'status') {
    const [, id, code] = text.split(/\s+/);
    const c = await setStatus(Number(id), code, cfg);
    return send(msg.chat.id, c ? `Заявка №${c.id}: ${STATUSES[code]}` : 'Пример: /status 5 kp\nСтатусы: ' + Object.keys(STATUSES).join(', '), replyIn(msg));
  }

  if (msg.chat.type === 'private') return clientTurn(msg);

  // Группа: в папках менеджеров бот молчит
  if (inManagers && msg.message_thread_id && Object.values(cfg.topics).includes(msg.message_thread_id)) return;
  if (cmd && cmd !== 'start' && cmd !== 'new') return;
  // В общем чате отвечаем клиентам; админов — только если они обратились к боту
  const me = await tg('getMe', {});
  const toBot = (msg.reply_to_message && msg.reply_to_message.from && me && msg.reply_to_message.from.id === me.id)
    || (me && text.includes('@' + me.username));
  if (!toBot && (await isAdmin(msg.chat.id, msg.from.id))) return;
  return clientTurn(msg);
}

async function onCallback(q) {
  const m = /^st:(\d+):(\w+)$/.exec(q.data || '');
  const cfg = await db.get('cfg');
  if (!m || !cfg || !q.message || q.message.chat.id !== cfg.chatId) return tg('answerCallbackQuery', { callback_query_id: q.id });
  const c = await setStatus(Number(m[1]), m[2], cfg);
  return tg('answerCallbackQuery', { callback_query_id: q.id, text: c ? `№${c.id}: ${STATUSES[m[2]]}` : 'Заявка не найдена' });
}

module.exports = async (req, res) => {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!process.env.TELEGRAM_BOT_TOKEN || !secret) return res.status(500).json({ error: 'Не заданы TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET' });

  // Однократная настройка: открыть https://<сайт>/api/tgbot?setup=<TELEGRAM_WEBHOOK_SECRET>
  if (req.method === 'GET') {
    if (req.query.setup !== secret) return res.status(200).json({ ok: true, bot: 'procurement' });
    const url = `https://${req.headers['x-forwarded-host'] || req.headers.host}/api/tgbot`;
    const hook = await tg('setWebhook', { url, secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
    await tg('setMyCommands', { commands: [
      { command: 'start', description: 'Новая заявка' },
      { command: 'setup', description: 'Создать папки в группе менеджеров' },
      { command: 'zayavki', description: 'Открытые заявки' },
      { command: 'status', description: 'Сменить статус: /status 5 kp' }
    ] });
    return res.status(200).json({ webhook: !!hook, url, storage: R_URL() ? 'redis' : 'memory (данные пропадут — подключите Upstash Redis)', ai: !!process.env.DEEPSEEK_API_KEY });
  }

  if (req.headers['x-telegram-bot-api-secret-token'] !== secret) return res.status(401).end();
  const u = req.body || {};
  try {
    if (u.update_id != null && !(await db.once(`upd:${u.update_id}`))) return res.status(200).end();
    if (u.message) await onMessage(u.message);
    else if (u.callback_query) await onCallback(u.callback_query);
  } catch (e) { console.error(e); }
  return res.status(200).end();
};
