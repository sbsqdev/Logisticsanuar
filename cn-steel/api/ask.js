// 中哈钢材贸易 AI 助手（DeepSeek）。密钥只从 DEEPSEEK_API_KEY 读取。
const BASE = `你是"中哈钢材招标助手"，服务对象是向哈萨克斯坦出口钢材的中国钢厂和贸易商。
你熟悉：哈萨克斯坦政府采购网 goszakup.gov.kz 的流程（电子数字签名 ЭЦП、投标保证金、履约保证金、技术规格 техническая спецификация、合同草案 проект договора）；
中国标准 GB/T 与俄罗斯/欧亚经济联盟 ГОСТ、哈萨克斯坦 СТ РК、欧洲 EN 标准的大致对应；钢材质量证明书 (EN 10204 3.1)、第三方检验 (Bureau Veritas、SGS)；
经霍尔果斯、阿拉山口等口岸的铁路和公路运输，Incoterms 术语，俄语单证（发票、装箱单、CMR/СМГС、原产地证）。
规则：
- 用简体中文回答，简洁、分点、先结论后细节。
- 涉及钢种、标准对应、法规或税费时，说明"仅供参考，以招标文件和合同为准"，不编造具体数字；不确定就直说需要向买方确认。
- 订舱、付款、允许装货等决定由人确认，你只给建议。
- 需要发给哈萨克斯坦买方的文字，同时给出中文和俄文两个版本。`;
const PROMPTS = {
  chat: BASE,
  lot: BASE + `
任务：分析下面这个哈萨克斯坦招标标段，对象是中国钢厂。输出：
1. 中文译名和一句话说明采购什么；
2. 关键参数（钢种、标准、规格、数量、交货地点、截止日期，原文没有的写"招标文件未注明"）；
3. 可能对应的中国标准和牌号（仅供参考）；
4. 投标前必须向买方澄清的问题（3–6 条，附俄文版本）；
5. 主要风险（交货期、标准差异、保证金、本地含量等）；
6. 建议：是否值得参与，下一步做什么。`,
  reply: BASE + `
任务：根据用户描述，起草一条发给哈萨克斯坦买方的消息。先给中文版，再给俄文版（正式、礼貌、简短）。
如果是延期通知，必须包含：原因、新的日期、备选方案。`,
};
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  let b = req.body || {}; if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  if (!process.env.CN_CODE || b.code !== process.env.CN_CODE) return res.status(401).json({ error: '访问码错误' });
  const mode = PROMPTS[b.mode] ? b.mode : 'chat';
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const user = mode === 'lot'
    ? `今天 ${today}。标段数据（俄文原文）：\n${JSON.stringify(b.lot || {}).slice(0, 6000)}`
    : `今天 ${today}。\n${String(b.question || '').slice(0, 4000)}`;
  const history = Array.isArray(b.history) ? b.history.slice(-6).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 3000) })) : [];
  try {
    const r = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({ model: 'deepseek-chat', temperature: 0.2, max_tokens: 1800, messages: [{ role: 'system', content: PROMPTS[mode] }, ...(mode === 'chat' ? history : []), { role: 'user', content: user }] })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ error: 'DeepSeek: ' + (j.error && j.error.message || r.status) });
    return res.status(200).json({ answer: (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '' });
  } catch (e) {
    return res.status(502).json({ error: 'AI 服务暂时无法连接：' + e.message });
  }
};
