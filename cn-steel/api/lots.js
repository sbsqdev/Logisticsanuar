// 哈萨克斯坦政府采购 (goszakup.gov.kz) 钢材类开放标段查询。令牌只从环境变量 GOSZAKUP_TOKEN 读取。
const BASE = 'https://ows.goszakup.gov.kz';
const H = () => ({ Authorization: `Bearer ${process.env.GOSZAKUP_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' });
const LOT_FIELDS = `id lotNumber nameRu descriptionRu count amount customerNameRu trdBuyId trdBuyNumberAnno
  plnPointKatoList RefLotsStatus{nameRu} Files{filePath originalName nameRu}
  TrdBuy{nameRu publishDate endDate kato RefTradeMethods{nameRu} Files{filePath originalName nameRu}}`;
const OPEN_STATUS = [210, 220, 230, 240, 250, 260, 280];
const pause = ms => new Promise(r => setTimeout(r, ms));

// 类别: 俄语检索词 | 排除词 | 必须包含其一(可空)
const CATS = {
  pipe: ['труба,трубы,трубы стальные', 'полиэтилен,пэ ,пнд,пвх,полипропилен,ппр,гофр,канализ,пластик,металлопласт,асбест,хризотил,водосточ,дренаж,резин,стекл,медн,латун,термоусад,вентиляц,дымоход,кабел,гибк,сифон,трубка,полимер,теплоизол,изоляц,свинц', 'стал,электросвар,бесшов,водогазопровод,вгп,оцинкован,профильн,газопровод,обсадн,нкт,насосно-компрессор'],
  rebar: ['арматура,арматурная,сталь арматурная', 'запорн,трубопровод,светильн,смесител,сантехн,душев,водоразбор,бачк,слив,кран', ''],
  sheet: ['лист стальной,сталь листовая,лист горячекатаный,лист холоднокатаный,прокат листовой', 'дерев,фанер,гипс,шифер,асбест', ''],
  shape: ['швеллер,балка,уголок стальной,двутавр,профиль стальной,металлопрокат,полоса стальная,круг стальной', 'дерев,брус,клеен,алюмин', ''],
  wire: ['проволока,катанка,сетка сварная,сетка кладочная,сетка рабица,канат стальной', 'медн,алюмин,пластик,москит,полимер,волейбол,теннис', ''],
  galv: ['лист оцинкованный,профнастил,профлист,металлочерепица,сталь оцинкованная', 'дерев,пластик,поликарбонат,шифер', ''],
  struct: ['металлоконструкция,металлоконструкции,конструкции стальные,опора,опоры', 'деревян,бетон,освещени,мебел', 'металл,стал'],
};
async function gql(query, variables) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(BASE + '/v3/graphql', { method: 'POST', headers: H(), body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(15000) });
      const j = JSON.parse(await r.text());
      if (j.errors && !j.data) throw new Error(j.errors.map(e => e.message).join('; '));
      return j;
    } catch (e) { last = e; await pause(700 * (i + 1)); }
  }
  throw last;
}
function shape(l) {
  const tb = l.TrdBuy || {}; const seen = new Set();
  const files = [...(l.Files || []), ...(tb.Files || [])].filter(f => f && f.filePath && !seen.has(f.filePath) && seen.add(f.filePath));
  return {
    id: l.id, name: l.nameRu, desc: l.descriptionRu, count: l.count, amount: +l.amount || 0, customer: l.customerNameRu,
    anno: l.trdBuyNumberAnno, published: tb.publishDate, deadline: tb.endDate, method: tb.RefTradeMethods && tb.RefTradeMethods.nameRu,
    status: l.RefLotsStatus && l.RefLotsStatus.nameRu, kato: [...(l.plnPointKatoList || []), ...(tb.kato || [])].map(String).find(Boolean) || '',
    files: files.map(f => ({ name: f.nameRu || f.originalName, file: f.originalName, url: f.filePath })),
    portal: `https://goszakup.gov.kz/ru/announce/index/${l.trdBuyId}`
  };
}
module.exports = async (req, res) => {
  const p = { ...(req.query || {}), ...(typeof req.body === 'object' && req.body || {}) };
  if (p.mode === 'check') return res.status(200).json({ ok: true });
  try {
    if (p.mode === 'file') {
      const url = String(p.url || '');
      if (!/^https:\/\/ows\.goszakup\.gov\.kz\/download\//.test(url)) return res.status(400).json({ error: '链接无效' });
      let r; for (let i = 0; i < 4 && !r; i++) { try { r = await fetch(url, { headers: { Authorization: `Bearer ${process.env.GOSZAKUP_TOKEN}` }, signal: AbortSignal.timeout(20000) }); } catch { await pause(700 * (i + 1)); } }
      if (!r || !r.ok) return res.status(502).json({ error: '文件暂时无法下载，请稍后再试' });
      res.setHeader('Content-Type', r.headers.get('content-type') || 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${String(p.name || 'document.pdf').replace(/[^\w.\-]/g, '_')}"`);
      return res.status(200).send(Buffer.from(await r.arrayBuffer()));
    }
    let terms, ex = [], inc = [];
    if (CATS[p.cat]) { const c = CATS[p.cat]; terms = c[0].split(','); ex = c[1] ? c[1].split(',') : []; inc = c[2] ? c[2].split(',') : []; }
    else terms = String(p.q || '').split(',').map(s => s.trim().slice(0, 60)).filter(Boolean).slice(0, 6);
    if (!terms.length) return res.status(400).json({ error: '请选择类别或输入俄语关键词' });
    const query = `query($f:LotsFiltersInput){Lots(filter:$f,limit:200){${LOT_FIELDS}}}`;
    const now = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
    const map = new Map();
    for (const t of terms) {
      const j = await gql(query, { f: { nameRu: t, refLotStatusId: OPEN_STATUS } }); await pause(120);
      for (const l of (j.data && j.data.Lots) || []) {
        const x = shape(l); const txt = ((x.name || '') + ' ' + (x.desc || '')).toLowerCase();
        if (x.deadline && x.deadline.slice(0, 16) < now) continue;
        if (ex.some(w => txt.includes(w))) continue;
        if (inc.length && !inc.some(w => txt.includes(w))) continue;
        map.set(l.id, x);
      }
    }
    const items = [...map.values()].sort((a, b) => b.amount - a.amount);
    res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=1200');
    return res.status(200).json({ items, total: items.length, asOf: now });
  } catch (e) {
    return res.status(502).json({ error: '哈萨克斯坦采购网站暂未响应，请一分钟后重试' });
  }
};
