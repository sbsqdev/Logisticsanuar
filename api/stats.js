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
const low = s => String(s || '').toLowerCase();
module.exports = async (req, res) => {
  const p = req.query || {};
  if (!process.env.ACCESS_CODE || p.code !== process.env.ACCESS_CODE) return res.status(401).json({ error: 'Неверный код доступа' });
  const term = String(p.q || '').trim().slice(0, 80);
  if (!term) return res.status(400).json({ error: 'Нет слова' });
  const since = String(p.since || '2025-12-11');
  const inc = String(p.inc || '').split(',').map(low).filter(Boolean), ex = String(p.ex || '').split(',').map(low).filter(Boolean);
  const budget = Math.min(Number(p.budget) || 40000, 45000);
  let after = p.after ? Number(p.after) : undefined;
  const start = Date.now();
  // итоги, которые можно складывать между вызовами
  const A = { n: 0, sum: 0, skipped: 0, st: {}, reg: {}, mon: {}, desc: {}, cust: {}, uniq: 0, pages: 0, pageMs: [] };
  const seen = new Set();
  let done = false, total = null, last = '';
  try {
    while (Date.now() - start < budget) {
      const t0 = Date.now();
      const j = await gql(Q, { f: { nameRu: term }, a: after });
      A.pages++; A.pageMs.push(Date.now() - t0);
      const list = (j.data && j.data.Lots) || [];
      const pi = (j.extensions && j.extensions.pageInfo) || {};
      if (total === null) total = pi.totalCount;
      for (const l of list) {
        const d = (l.TrdBuy && l.TrdBuy.publishDate) || '';
        if (d && d < since) { done = true; continue; }
        last = d || last;
        const text = low(l.nameRu) + ' ' + low(l.descriptionRu) + ' ';
        if (ex.some(w => text.includes(w)) || (inc.length && !inc.some(w => text.includes(w)))) { A.skipped++; continue; }
        const amt = Number(l.amount) || 0, st = String(l.refLotStatusId), m = d.slice(0, 7);
        const k = String([...(l.plnPointKatoList || []), ...((l.TrdBuy && l.TrdBuy.kato) || [])].find(Boolean) || '').slice(0, 2);
        const ds = (String(l.descriptionRu || l.nameRu || '').slice(0, 70)).trim();
        A.n++; A.sum += amt;
        const add = (o, key) => { o[key] = o[key] || [0, 0]; o[key][0]++; o[key][1] += amt; };
        add(A.st, st); add(A.reg, k); add(A.mon, m); add(A.desc, ds);
        const key = l.customerBin + '|' + ds + '|' + amt;
        if (!seen.has(key)) { seen.add(key); A.uniq++; }
        A.cust[l.customerBin] = 1;
      }
      if (done || !pi.hasNextPage || !list.length) { done = true; break; }
      after = pi.lastId;
      await pause(100);
    }
    A.cust = Object.keys(A.cust);
    return res.status(200).json({ term, since, total, done, next: done ? null : after, reached: last, ms: Date.now() - start, A });
  } catch (e) {
    A.cust = Object.keys(A.cust);
    return res.status(502).json({ error: 'Госзакупки не ответили: ' + e.message, term, done: false, next: after, reached: last, A });
  }
};
