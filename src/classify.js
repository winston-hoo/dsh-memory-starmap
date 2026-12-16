// 判级：密级 / 保留期 / 分区 / 重要度 / 标签。
// 全部是规则，不联网、不调模型。宁保守勿激进：识别不出来一律按 L1。

export const SECRECY = [
  { id: 0, name: '公开', hint: '技术知识、公开资料' },
  { id: 1, name: '个人', hint: '偏好、习惯、日常' },
  { id: 2, name: '敏感', hint: '项目细节、内部数据、财务' },
  { id: 3, name: '机密', hint: '密钥、账号、私密关系' },
]

export const TIERS = [
  { id: 0, label: '永久', days: null },
  { id: 3, label: '重要', days: 90 },
  { id: 2, label: '一般', days: 30 },
  { id: 5, label: '小事', days: 15 },
  { id: 1, label: '琐碎', days: 7 },
  { id: 4, label: '短暂', days: 1 },
]

export const TIER_DAYS = Object.fromEntries(TIERS.filter((t) => t.days !== null).map((t) => [t.id, t.days]))

// ---- 密级 ----

const SECRET_RULES = [
  { re: /(密码|口令|passwd|password|api\s*[_-]?\s*key|secret\s*[_-]?\s*key|私钥|秘钥|access\s*token|refresh\s*token|bearer\s+[a-z0-9]|authorization\s*[:=])/i, level: 3, why: '疑似凭据' },
  { re: /(\bsk-[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|glpat-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})/, level: 3, why: '疑似密钥串' },
  { re: /(-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/, level: 3, why: '私钥或令牌' },
  { re: /([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{1,}@|(?:密码|口令|token|secret|key)\s*(?:是|为|[:：=])\s*[^\s，。；;]{3,})/i, level: 3, why: '含明文凭据' },
  { re: /(身份证|银行卡|信用卡|社保号|护照号|验证码|\b\d{17}[\dxX]\b)/, level: 3, why: '身份/支付信息' },
  { re: /(私密|只跟你说|别告诉|不要外传|保密)/, level: 3, why: '用户明示保密' },
  { re: /(工资|薪资|收入|报价|合同金额|成本价|利润|流水|余额)/, level: 2, why: '财务信息' },
  { re: /(客户|甲方|内部数据|未公开|商业计划|投标|竞标)/, level: 2, why: '商业敏感' },
  { re: /(病历|体检|用药|抑郁|焦虑|诊断)/, level: 2, why: '健康信息' },
  { re: /(住址|家庭住址|门牌|小区|车牌)/, level: 2, why: '位置/财产' },
  { re: /\b1[3-9]\d{9}\b/, level: 2, why: '手机号' },
  { re: /([\w.+-]+@[\w-]+\.[\w.]+)/, level: 1, why: '邮箱' },
]

/** 密级判定：取命中的最高级别；一个都没命中 → 会话默认级别（缺省 1）。 */
export function judgeSecrecy(text, fallback = 1) {
  const s = String(text || '')
  let level = null
  const reasons = []
  for (const rule of SECRET_RULES) {
    if (!rule.re.test(s)) continue
    reasons.push(rule.why)
    if (level === null || rule.level > level) level = rule.level
  }
  if (level === null) return { level: normalizeSecrecy(fallback), why: '未命中规则，按会话默认' }
  return { level, why: reasons.join('、') }
}

export function normalizeSecrecy(v) {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 && n <= 3 ? Math.trunc(n) : 1
}

// ---- 分区 ----

const PERSON_RE = /(喜欢|讨厌|习惯|脾气|性格|口味|生日|叫|称呼|女朋友|男朋友|老婆|老公|孩子|妈妈|爸爸|同事|老板|朋友)/
// 核心：用户自己立的规矩。这一条不命中就只能靠 tier=永久 兜。
const CORE_RE = /(永远记住|绝不能忘|永远不要|永远别|原则|底线|规矩|以后都|以后别|决不允许|不许|禁止|铁律)/
// 核心分区必须能被 tier=0（永久）带进来：用户手动钉死的东西就是「核心」
const EVENT_RE = /(今天|昨天|前天|上周|刚才|去了|吃了|见了|做了|完成了|上线了|发布了|搞定了|失败了|踩坑)/

/**
 * 分区判定。core 优先——「永远不要假装删除」这种句子同时含「不要」和「删除」，
 * 归到 knowledge 就丢了它的份量。
 */
export function judgeRegion(text, tags = []) {
  const s = String(text || '')
  if (CORE_RE.test(s)) return 'core'
  if (/(最重要|核心|永远记住|绝不能忘)/.test(s)) return 'core'
  if (PERSON_RE.test(s) && !/\.(js|ts|py|java|vue)\b/.test(s)) return 'person'
  if (tags.includes('经历') || EVENT_RE.test(s)) return 'event'
  return 'knowledge'
}

// ---- 保留期 ----

const TIER_BY_WORD = [
  // 永久（tier 0）只认「用户要求永久记住」的措辞。单说「永远/永久」不行——
  // 「对话永远在白天」「永久车牌」「被永久封禁」都只是正文里的副词，
  // 按它判永久会让一条随手记的东西再也不会过期。
  { re: /(永远记住|永远记得|永远别忘了?|永久记住|永久保存|一直记着|不能忘|别忘(了)?[：:，,]?$|立个规矩|定个规矩|原则是|底线是)/, id: 0 },
  { re: /(重要|关键|必须|一定要|重点)/, id: 3 },
  { re: /(今天|今晚|明天|待会|一会儿|临时)/, id: 4 },
  { re: /(这周|本周|下周)/, id: 1 },
  { re: /(这个月|本月|月底)/, id: 5 },
]

// 「重要」的例外通道：显式结论措辞，不含「所以/因此/导致」这类纯因果连词。
const STRONG_TIER_RE = /(结论|根因|本质是|定义是|定论|规则是|口径是|规范是|原则是|必须|禁止|铁律|以后都|一律|统一按)/

/**
 * 保留期。默认给「一般（30 天）」，不再拿「有标签」当挡箭牌升到 90 天。
 * 升级只有三条路：显式措辞、被反复召回、用户钉死（force.tier）。
 */
export function judgeTier(text, region = 'knowledge', { tags = [], hits = 0, hitDays = 0, revisions = 0, force = null } = {}) {
  if (force !== null && force !== undefined) return force
  const s = String(text || '')
  if (CORE_RE.test(s)) return 0
  if (region === 'core') return 0
  for (const rule of TIER_BY_WORD) if (rule.re.test(s)) return rule.id
  // 「重要（90 天）」只给真正被用过的东西：召回 ≥3 次、命中 ≥3 天、改过 ≥2 次。
  if (hits >= 3 || hitDays >= 3 || revisions >= 2) return 3
  // 例外只有一种：显式结论词 + 足够长。因果连词（所以/因此/导致）不算——
  // 实测 439 条存量里 94.5% 的 tier3 都靠它命中，等于把「重要」变成长度函数。
  if (s.length >= 20 && STRONG_TIER_RE.test(s)) return 3
  return 2
}

// ---- 重要度 ----

export function judgeImportance(text, { secrecy = 1, region = 'knowledge' } = {}) {
  const s = String(text || '')
  let v = 0.5
  if (/(最重要|核心|关键|必须|一定|绝不要|禁止)/.test(s)) v += 0.2
  if (/(记住|记一下|别忘|以后都)/.test(s)) v += 0.1
  if (region === 'core') v += 0.15
  if (region === 'knowledge') v += 0.05
  if (secrecy >= 2) v += 0.05
  if (s.length > 60) v += 0.05
  return Math.max(0.1, Math.min(1, Number(v.toFixed(2))))
}

// ---- 标签 ----

const TECH_WORDS = ['Spring Boot', 'SpringBoot', 'Vue3', 'Vue 3', 'Vue', 'React', 'TypeScript', 'Node.js', 'Java', 'Python', '微信小程序', '小程序', 'MySQL', 'Redis', 'Docker', 'Kubernetes', 'SQLite', 'jQuery', 'RuoYi', 'uni-app', 'HBuilderX', 'DSH', 'DeepSeek']
const TOPIC_WORDS = ['记忆插件', '记忆星图', '星图', 'LibreTV', '公众号', '公众号选题', '资产预警', '停车场', '报文', '小说', '关山灯', '股票', '中国西电', '荣联科技', '集合竞价', 'ISO', '申报', '专利', '论文', '竞品', '剪贴板', '上下文压缩', '检索评测']

// 主题归一：同义词并到一个稳定主题；太泛的词只用于检索，不拿来成团。
export const TOPIC_ALIASES = {
  '记忆': '记忆插件', '记忆库': '记忆插件', '记忆系统': '记忆插件', '记忆星图': '记忆插件', 'dsh-memory-starmap': '记忆插件', 'starmap': '记忆插件',
  '记忆插件': '记忆插件', '星图': '记忆插件', '公众号选题': '公众号', '公众号文章': '公众号',
  '检索评测': '记忆检索', '检索': '记忆检索', 'recall': '记忆检索', 'BM25': '记忆检索',
}
const GENERIC_TAGS = new Set(['插件', '汇报', '代码', '项目', '工作', '总结', '问题', '任务', '请求', '文档', '系统', '开发', '测试', '功能', '优化', '汇报', '知识', '经历', '其他', '杂项', 'workspace', 'DSH'])
export function canonicalTopic(tag) {
  const s = String(tag || '').trim()
  if (!s) return ''
  const k = Object.entries(TOPIC_ALIASES).find(([from]) => from.toLowerCase() === s.toLowerCase())
  const v = k ? k[1] : s
  return GENERIC_TAGS.has(v) ? '' : v.slice(0, 18)
}

export function scopeOf(cwd) {
  const raw = String(cwd || '').replace(/[\\/]+$/, '')
  if (!raw) return { kind: 'global', id: 'global', label: '全局', cwd: '' }
  const name = raw.split(/[\\/]/).pop() || '工作区'
  return { kind: 'project', id: `project:${name.toLowerCase()}`, label: name, cwd: raw }
}

export function semanticTopics(item) {
  const out = []
  for (const tag of [...(item?.topics || []), ...(item?.tags || [])]) {
    const t = canonicalTopic(tag)
    if (t && !out.includes(t)) out.push(t)
  }
  return out
}

/** 句子里有没有领域词（技术栈 / 长期主题）。 */
export function hasTechWord(text) {
  const s = String(text || '')
  return [...TECH_WORDS, ...TOPIC_WORDS].some((w) => s.includes(w))
}

export function extractTags(text, { cwd = '', secrecy = 1 } = {}) {
  const s = String(text || '')
  const tags = new Set()
  for (const w of [...TOPIC_WORDS, ...TECH_WORDS]) if (s.includes(w)) { const t = canonicalTopic(w); if (t) tags.add(t) }
  // 机密条目不抽自由标识符：标签会出现在筛选器上，等于二次泄露。
  if (secrecy < 3) {
    for (const m of s.matchAll(/\b[a-zA-Z][a-zA-Z0-9]*(?:[-_][a-zA-Z0-9]+){1,4}\b/g)) {
      const w = m[0]
      if (w.length >= 5 && w.length <= 40) { const t = canonicalTopic(w); if (t) tags.add(t) }
    }
  }
  // cwd/项目名是作用域（scope），不是语义主题；这里刻意不再把目录名塞进标签。
  return [...tags].slice(0, 6)
}

// ---- 汇总 ----

export function classify(text, { sessionSecrecy = 1, cwd = '', force = {}, hits = 0, hitDays = 0, revisions = 0 } = {}) {
  const s = String(text || '').trim()
  const secrecy = judgeSecrecy(s, sessionSecrecy)
  const tags = extractTags(s, { cwd, secrecy: secrecy.level })
  const scope = scopeOf(cwd)
  const region = force.region || judgeRegion(s, tags)
  const tier = judgeTier(s, region, { tags, hits, hitDays, revisions, force: force.tier })
  const importance = force.importance !== undefined ? force.importance : judgeImportance(s, { secrecy: secrecy.level, region })
  const days = TIER_DAYS[tier] ?? null
  return {
    region,
    tags,
    topics: [...tags],
    scope,
    tier,
    secrecy: secrecy.level,
    secrecyWhy: secrecy.why,
    importance,
    expiresAt: days === null ? null : Date.now() + days * 86400000,
  }
}
