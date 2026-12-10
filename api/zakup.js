// Поиск по госзакупкам РК (ows.goszakup.gov.kz v3). Токен только из GOSZAKUP_TOKEN.
const BASE = 'https://ows.goszakup.gov.kz';
const H = () => ({ Authorization: `Bearer ${process.env.GOSZAKUP_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' });

const LOT_FIELDS = `id lotNumber nameRu descriptionRu count amount customerNameRu customerBin trdBuyId trdBuyNumberAnno
  RefLotsStatus{nameRu} Files{filePath originalName nameRu}
  TrdBuy{nameRu publishDate endDate kato RefBuyStatus{nameRu} RefTradeMethods{nameRu} Files{filePath originalName nameRu}}`;

const pause = ms => new Promise(r => setTimeout(r, ms));
// госзакупки часто обрывают соединение из-за рубежа: повторяем до 4 раз
async function gql(query, variables) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(BASE + '/v3/graphql', { method: 'POST', headers: H(), body: JSON.stringify({ query, variables: variables || {} }), signal: AbortSignal.timeout(15000) });
      const t = await r.text();
      let j; try { j = JSON.parse(t); } catch { throw new Error('ответ не JSON, код ' + r.status); }
      if (j.errors && !j.data) throw new Error(j.errors.map(e => e.message).join('; '));
      return j;
    } catch (e) {
      last = e; console.error('goszakup', i, e.message, e.cause && (e.cause.code || e.cause.message));
      if (/^(ответ не JSON|Cannot|Field|Unknown)/.test(e.message)) throw e;
      await pause(700 * (i + 1));
    }
  }
  throw last;
}

// статусы лотов, где ещё идёт приём: 210 опубликован, 220 приём заявок, 230/250/260/280 доработка и допуск, 240 приём ценовых предложений
const OPEN_STATUS = [210, 220, 230, 240, 250, 260, 280];
const clean = s => String(s || '').trim().slice(0, 80);
function shape(l) {
  const tb = l.TrdBuy || {};
  const files = [...(l.Files || []), ...(tb.Files || [])];
  const seen = new Set();
  return {
    id: l.id, lotNumber: l.lotNumber, name: l.nameRu, desc: l.descriptionRu, count: l.count, amount: l.amount,
    customer: l.customerNameRu, customerBin: l.customerBin, status: l.RefLotsStatus && l.RefLotsStatus.nameRu,
    anno: l.trdBuyNumberAnno, annoId: l.trdBuyId, annoName: tb.nameRu, published: tb.publishDate, deadline: tb.endDate,
    method: tb.RefTradeMethods && tb.RefTradeMethods.nameRu, kato: (tb.kato || [])[0] || '',
    files: files.filter(f => f && f.filePath && !seen.has(f.filePath) && seen.add(f.filePath)).map(f => ({ name: f.nameRu || f.originalName, file: f.originalName, url: f.filePath })),
    portal: `https://goszakup.gov.kz/ru/announce/index/${l.trdBuyId}`
  };
}

module.exports = async (req, res) => {
  const q = req.query || {};
  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  const p = { ...q, ...b };
  if (!process.env.ACCESS_CODE || p.code !== process.env.ACCESS_CODE) return res.status(401).json({ error: 'Неверный код доступа' });
  if (!process.env.GOSZAKUP_TOKEN) return res.status(500).json({ error: 'Не задан токен госзакупок' });
  try {
    if (p.mode === 'search') {
      const terms = String(p.q || '').split(',').map(clean).filter(Boolean).slice(0, 8);
      if (!terms.length) return res.status(400).json({ error: 'Введите, что искать' });
      const open = String(p.open) !== '0';
      const after = terms.length === 1 && p.after ? Number(p.after) : undefined;
      const fields = p.where === 'desc' ? ['nameRu', 'nameDescriptionRu'] : ['nameRu'];
      const query = `query($f:LotsFiltersInput,$a:Int){Lots(filter:$f,limit:50,after:$a){${LOT_FIELDS}}}`;
      // госзакупки обрывают частые и параллельные запросы: идём по очереди, с паузой и повтором
      const results = [];
      for (const t of terms) for (const fld of fields) {
        const vars = { f: open ? { [fld]: t, refLotStatusId: OPEN_STATUS } : { [fld]: t }, a: after };
        results.push(await gql(query, vars)); await pause(250);
      }
      const now = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 16).replace('T', ' '); // время Казахстана, UTC+5
      const map = new Map();
      let total = 0, next = null;
      results.forEach(r => {
        (r.data && r.data.Lots || []).forEach(l => {
          const x = shape(l);
          const closed = /состоял|отмен|расторг|архив/i.test(x.status || '') || (x.deadline && x.deadline.slice(0, 16) < now);
          if (!open || !closed) map.set(l.id, x);
        });
        const pi = r.extensions && r.extensions.pageInfo || {};
        total += pi.totalCount || 0;
        if (after !== undefined || terms.length === 1) { if (pi.hasNextPage) next = pi.lastId; }
      });
      const items = [...map.values()].sort((a, b) => String(b.published).localeCompare(String(a.published)));
      res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
      return res.status(200).json({ items, total, next: fields.length === 1 ? next : null });
    }
    if (p.mode === 'file') {
      const url = String(p.url || '');
      if (!/^https:\/\/ows\.goszakup\.gov\.kz\/download\//.test(url)) return res.status(400).json({ error: 'Неверная ссылка' });
      let r, err;
      for (let i = 0; i < 4 && !r; i++) {
        try { r = await fetch(url, { headers: { Authorization: `Bearer ${process.env.GOSZAKUP_TOKEN}` }, signal: AbortSignal.timeout(20000) }); }
        catch (e) { err = e; console.error('goszakup file', i, e.cause && e.cause.code); await pause(700 * (i + 1)); }
      }
      if (!r) throw err;
      if (!r.ok) return res.status(r.status).json({ error: 'Файл недоступен: ' + r.status });
      const buf = Buffer.from(await r.arrayBuffer());
      res.setHeader('Content-Type', r.headers.get('content-type') || 'application/pdf');
      const name = String(p.name || 'document.pdf').replace(/[^\w.\-]/g, '_');
      res.setHeader('Content-Disposition', `inline; filename="${name}"`);
      return res.status(200).send(buf);
    }
    if (p.mode === 'gql') return res.status(200).json(await gql(String(p.query || '{__typename}')));
    return res.status(400).json({ error: 'Неизвестный режим' });
  } catch (e) {
    return res.status(502).json({ error: 'Госзакупки не ответили: ' + e.message });
  }
};
