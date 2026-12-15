// Серверная функция: проверяет код доступа и обращается к DeepSeek.
// Ключ берётся только из переменной окружения DEEPSEEK_API_KEY.
const seed = require('./_seed.js');
const demoSeed = require('./_demo.js');
// Демо-вход по QR-коду: код открытый, данные вымышленные.
const DEMO_CODE = 'demo';

const RULES = `Ты помощник по контролю поставок металла из Китая в Казахстан (Хоргос → Актау).
Правила, по которым ты поднимаешь тревогу:
1. Груз готов или на складе, а номера машины и даты подачи нет больше 24 часов.
2. Срок коммерческого предложения (КП) заканчивается раньше даты забора или погрузки.
3. «Подтвердили» без документа: нет письма, номера брони, фото.
4. Нет даты инспекции Bureau Veritas после подписания контракта; оплата остатка до отчёта BV.
5. Плановая дата прошла, а факта нет и нового срока нет.
6. Одно и то же действие запрашивают повторно (документы, адрес, платёжка).
Ты не принимаешь решения о брони, оплате и допуске к погрузке: это делают люди. Ты только находишь риск, называешь ответственного, срок и что сделать.
Пиши по-русски, коротко и по делу, без обвинений людей. Даты в формате ГГГГ-ММ-ДД.
Читатель — руководитель старше 60 лет, читает с телефона. Пиши простыми словами: короткие предложения, сначала главное,
без англицизмов и непонятных сокращений (вместо «КП» — «предложение перевозчика», вместо «BV» — «инспекция Bureau Veritas» при первом упоминании).
Всегда называй: что сделать, кто делает, до какого числа.`;

const PROMPTS = {
  extract: `${RULES}
Тебе дают переписку (WhatsApp или почта) и текущий реестр. Найди события по партиям и сигналы риска.
Ответь строго JSON-объектом:
{"lots":[{"lot":"номер партии","status":"red|amber|ok","summary":"1–2 предложения: где груз и что нужно сейчас"}],
 "events":[{"date":"ГГГГ-ММ-ДД","lot":"...","stage":"этап","kind":"plan|fact|slip|risk","owner":"роль","text":"что произошло"}],
 "signals":[{"date":"ГГГГ-ММ-ДД когда тревогу надо было поднять","lot":"...","level":"red|amber","text":"в чём риск","action":"что сделать, кто и до какого срока"}],
 "updates":[{"lot":"...","stage":"этап реестра","plan":"ГГГГ-ММ-ДД или пусто","fact":"ГГГГ-ММ-ДД или пусто","owner":"роль","proof":"подтверждение или пусто","next":"следующий шаг"}]}
Не выдумывай даты и суммы: если в тексте их нет, оставь пусто. Вместо имён и телефонов пиши роль (Логист, Закупщик, Поставщик, Бухгалтерия, Руководитель).`,
  ask: `${RULES}
Ответь на вопрос руководителя, опираясь только на данные ниже. Если данных не хватает, скажи, чего не хватает и у кого спросить. До 8 предложений или короткий список.`,
  lot: `Ты менеджер по закупкам компании «Евро-Плита» (Казахстан, металл, металлопрокат, плиты, ЖБИ).
Тебе дают лот с портала госзакупок РК. Ответь коротко, простыми словами, для руководителя 60+:
1. Что закупают и сколько (одной строкой).
2. Подходит ли нам и почему (да / возможно / нет).
3. До какого числа подать заявку и сколько дней осталось.
4. Какие документы подготовить для участия при этом способе закупки (обычно: справка об отсутствии налоговой задолженности, регистрационные документы, лицензии при необходимости, сертификаты соответствия / качества на товар, ценовое предложение, техническая спецификация от поставщика). Не выдумывай требования, которых нет в лоте — пиши «проверьте в технической спецификации».
5. На что обратить внимание (сроки поставки, место, объём, риски).
Не больше 12 строк.`,
  brief: `${RULES}
Составь короткий статус для WhatsApp по каждой партии: где груз, что подтверждено документом, что под риском, что нужно от людей и до какого срока. Не больше 12 строк. Используй *жирный* для номеров партий. Без эмодзи, кроме 🔴🟡🟢 в начале строк партий.`
};

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Только POST' });
  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  // два кода: полный (поставки и закупки) и отдельный только для закупок
  const role = process.env.ACCESS_CODE && b.code === process.env.ACCESS_CODE ? 'full'
    : process.env.ZAKUP_CODE && b.code === process.env.ZAKUP_CODE ? 'zakup'
    : b.code === DEMO_CODE ? 'demo' : null;
  if (!role) return res.status(401).json({ error: 'Неверный код доступа' });
  if (role === 'zakup' && b.mode === 'seed') return res.status(200).json({ role });
  if (role === 'zakup' && b.mode !== 'lot') return res.status(403).json({ error: 'С этим кодом доступны только закупки' });
  if (role === 'demo' && b.mode === 'seed') return res.status(200).json({ ...demoSeed(), role });
  if (b.mode === 'seed') return res.status(200).json({ ...seed, role });
  if (!PROMPTS[b.mode]) return res.status(400).json({ error: 'Неизвестный режим' });
  if (!process.env.DEEPSEEK_API_KEY) return res.status(500).json({ error: 'Не задан ключ DeepSeek на сервере' });

  const today = new Date().toISOString().slice(0, 10);
  const ctx = JSON.stringify({ today, registry: b.registry || [], timeline: b.timeline || [] }).slice(0, 40000);
  const text = String(b.text || '').slice(0, role === 'demo' ? 6000 : 100000);
  const user = b.mode === 'extract'
    ? `Сегодня ${today}.\nТекущие данные:\n${ctx}\n\nПереписка:\n${text}`
    : b.mode === 'ask'
      ? `Сегодня ${today}.\nДанные:\n${ctx}\n\nВопрос: ${String(b.question || '').slice(0, 2000)}`
      : b.mode === 'lot'
        ? `Сегодня ${today}.\nЛот:\n${JSON.stringify(b.lot || {}).slice(0, 8000)}`
        : `Сегодня ${today}.\nДанные:\n${ctx}`;

  try {
    const r = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({
        model: 'deepseek-chat',
        temperature: 0.2,
        max_tokens: b.mode === 'extract' ? (role === 'demo' ? 2500 : 6000) : (role === 'demo' ? 800 : 1500),
        ...(b.mode === 'extract' ? { response_format: { type: 'json_object' } } : {}),
        messages: [{ role: 'system', content: PROMPTS[b.mode] }, { role: 'user', content: user }]
      })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ error: 'DeepSeek: ' + (j.error && j.error.message || r.status) });
    const out = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content || '';
    if (b.mode === 'extract') {
      try { return res.status(200).json({ result: JSON.parse(out) }); }
      catch { return res.status(502).json({ error: 'ИИ вернул неразборчивый ответ, попробуйте ещё раз' }); }
    }
    return res.status(200).json({ answer: out });
  } catch (e) {
    return res.status(502).json({ error: 'Нет связи с DeepSeek: ' + e.message });
  }
};
