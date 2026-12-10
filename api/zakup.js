// Поиск по госзакупкам РК (ows.goszakup.gov.kz v3). Токен только из GOSZAKUP_TOKEN.
const BASE = 'https://ows.goszakup.gov.kz';
const H = () => ({ Authorization: `Bearer ${process.env.GOSZAKUP_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' });

async function rest(path) {
  const r = await fetch(BASE + path, { headers: H() });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 3000) }; }
  return { status: r.status, body: j };
}
async function gql(query, variables) {
  const r = await fetch(BASE + '/v3/graphql', { method: 'POST', headers: H(), body: JSON.stringify({ query, variables: variables || {} }) });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 3000) }; }
  return { status: r.status, body: j };
}

module.exports = async (req, res) => {
  const q = req.query || {};
  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  const p = { ...q, ...b };
  if (!process.env.ACCESS_CODE || p.code !== process.env.ACCESS_CODE) return res.status(401).json({ error: 'Неверный код доступа' });
  if (!process.env.GOSZAKUP_TOKEN) return res.status(500).json({ error: 'Не задан токен госзакупок' });
  try {
    if (p.mode === 'probe') {
      const path = String(p.path || '/v3/trd-buy?limit=1');
      if (!path.startsWith('/v3/')) return res.status(400).json({ error: 'path' });
      return res.status(200).json(await rest(path));
    }
    if (p.mode === 'gql') return res.status(200).json(await gql(String(p.query || '{ __schema { queryType { fields { name } } } }')));
    return res.status(400).json({ error: 'Неизвестный режим' });
  } catch (e) {
    return res.status(502).json({ error: 'Госзакупки недоступны: ' + e.message });
  }
};
