// Выгрузка лотов госзакупок за период для анализа спроса. Только с основным кодом.
// Отдаёт компактные строки и курсор продолжения: функция идёт страницами по 200, пока не дойдёт до даты since.
const BASE = 'https://ows.goszakup.gov.kz';
const pause = ms => new Promise(r => setTimeout(r, ms));
async function gql(query, variables) {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(BASE + '/v3/graphql', { method: 'POST', headers: { Authorization: `Bearer ${process.env.GOSZAKUP_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20000) });
      const j = JSON.parse(await r.text());
      if (j.errors && !j.data) throw new Error(j.errors.map(e => e.message).join('; '));
      return j;
    } catch (e) { last = e; if (/Cannot|Field|Unknown/.test(e.message)) throw e; await pause(800 * (i + 1)); }
  }
  throw last;
}
const Q = `query($f:LotsFiltersInput,$a:Int){Lots(filter:$f,limit:200,after:$a){id nameRu descriptionRu amount count refLotStatusId plnPointKatoList customerBin TrdBuy{publishDate kato}}}`;
module.exports = async (req, res) => {
  const p = req.query || {};
  if (!process.env.ACCESS_CODE || p.code !== process.env.ACCESS_CODE) return res.status(401).json({ error: 'Неверный код доступа' });
  const term = String(p.q || '').trim().slice(0, 80);
  if (!term) return res.status(400).json({ error: 'Нет слова' });
  const since = String(p.since || '2025-12-11');
  let after = p.after ? Number(p.after) : undefined;
  const start = Date.now(), rows = [];
  let done = false, total = null;
  try {
    while (Date.now() - start < 240000) {
      const j = await gql(Q, { f: { nameRu: term }, a: after });
      const list = (j.data && j.data.Lots) || [];
      const pi = (j.extensions && j.extensions.pageInfo) || {};
      if (total === null) total = pi.totalCount;
      for (const l of list) {
        const d = (l.TrdBuy && l.TrdBuy.publishDate) || '';
        if (d && d < since) { done = true; continue; }
        rows.push([l.id, l.nameRu, String(l.descriptionRu || '').slice(0, 90), l.amount, l.count, l.refLotStatusId,
          [...(l.plnPointKatoList || []), ...((l.TrdBuy && l.TrdBuy.kato) || [])].find(Boolean) || '', l.customerBin, d.slice(0, 10)]);
      }
      if (done || !pi.hasNextPage || !list.length) { done = true; break; }
      after = pi.lastId;
      await pause(150);
    }
    return res.status(200).json({ term, since, total, done, next: done ? null : after, n: rows.length, rows });
  } catch (e) {
    return res.status(502).json({ error: 'Госзакупки не ответили: ' + e.message, term, next: after, n: rows.length, rows });
  }
};
