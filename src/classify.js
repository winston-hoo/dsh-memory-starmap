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
  { re: /(密码|口令|passwd|password|api\s*[_-]?\s*key|secret\s*[_-]?\s*key|私钥|秘钥|access\s*token|bearer\s+[a-z0-9])/i, level: 3, why: '疑似凭据' },
  { re: /(\bsk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{10,}|xox[bap]-[A-Za-z0-9-]{10,})/, level: 3, why: '疑似密钥串' },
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

export function judgeRegion(text, tags = []) {
  const s = String(text || '')
  if (tags.includes('经历') || /(今天|昨天|前天|上周|刚才|去了|吃了|见了|做了|完成|上线|发布)/.test(s)) return 'event'
  if (PERSON_RE.test(s)) return 'person'
  if (/(最重要|核心|永远记住|绝不能忘|原则|底线)/.test(s)) return 'core'
  return 'knowledge'
}

// ---- 保留期 ----

const TIER_BY_WORD = [
  { re: /(永远|永久|一直记着|别忘|不能忘|原则|底线)/, id: 0 },
  { re: /(重要|关键|必须|一定要|重点)/, id: 3 },
  { re: /(今天|今晚|明天|待会|一会儿|临时)/, id: 4 },
  { re: /(这周|本周|下周)/, id: 1 },
  { re: /(这个月|本月|月底)/, id: 5 },
]

export function judgeTier(text, region = 'knowledge', { tags = [] } = {}) {
  const s = String(text || '')
  for (const rule of TIER_BY_WORD) if (rule.re.test(s)) return rule.id
  // 知识类给「重要」（90 天），不给永久。
  // 早先「有标签就永久」的结果是 88% 的条目永不衰减，整理机制形同虚设。
  // 永久只留给上面的显式信号（永远/原则/底线）和核心分区。
  if (region === 'knowledge' && tags.length) return 3
  if (region === 'core') return 0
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
const TOPIC_WORDS = ['项目', '系统', '平台', '接口', '报文', '星图', '记忆', '文档', '论文', '专利', '汇报', '竞品', '剪贴板', '插件', '部署', '数据库', '重构', '迁移', 'ISO']

/** 句子里有没有领域词（技术栈 / 长期主题）。 */
export function hasTechWord(text) {
  const s = String(text || '')
  return [...TECH_WORDS, ...TOPIC_WORDS].some((w) => s.includes(w))
}

export function extractTags(text, { cwd = '', secrecy = 1 } = {}) {
  const s = String(text || '')
  const tags = new Set()
  for (const w of [...TECH_WORDS, ...TOPIC_WORDS]) if (s.includes(w)) tags.add(w)
  // 机密条目不抽自由标识符：标签会出现在筛选器上，等于二次泄露。
  if (secrecy < 3) {
    for (const m of s.matchAll(/\b[a-zA-Z][a-zA-Z0-9]*(?:[-_][a-zA-Z0-9]+){1,4}\b/g)) {
      const w = m[0]
      if (w.length >= 5 && w.length <= 40) tags.add(w)
    }
  }
  if (cwd) {
    const base = String(cwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop()
    if (base && base.length >= 2 && !base.startsWith('__')) tags.add(base)
  }
  return [...tags].slice(0, 6)
}

// ---- 汇总 ----

export function classify(text, { sessionSecrecy = 1, cwd = '', force = {} } = {}) {
  const s = String(text || '').trim()
  const secrecy = judgeSecrecy(s, sessionSecrecy)
  const tags = extractTags(s, { cwd, secrecy: secrecy.level })
  const region = force.region || judgeRegion(s, tags)
  const tier = force.tier !== undefined ? force.tier : judgeTier(s, region, { tags })
  const importance = force.importance !== undefined ? force.importance : judgeImportance(s, { secrecy: secrecy.level, region })
  const days = TIER_DAYS[tier] ?? null
  return {
    region,
    tags,
    tier,
    secrecy: secrecy.level,
    secrecyWhy: secrecy.why,
    importance,
    expiresAt: days === null ? null : Date.now() + days * 86400000,
  }
}
