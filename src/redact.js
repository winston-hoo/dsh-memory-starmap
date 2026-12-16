// 写入前脱敏。原则：**先存原文，展示脱敏**——库里的东西不能在写入时就动手，
// 否则以后想恢复（或想审计泄露面）原始值就没了，那是另一种「假装删除」。
// 这一层负责把展示/导出/召回里的密钥、口令、令牌、身份证号、手机号遮掉。
//
// 唯一例外是「写库时把私有路径抹成 ~」这种无关语义的替换，不做。

const RULES = [
  // 私钥块整段遮掉
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{0,2048}?-----END [A-Z ]*PRIVATE KEY-----/g, to: '[私钥已隐藏]' },
  // 常见云/平台密钥前缀
  { name: 'api-key', re: /\b(sk|pk|rk|ak|ghp|gho|ghs|xox[baprs]|glpat|AIza|AKIA)[-_]?[A-Za-z0-9]{12,}\b/g, to: (m) => m.slice(0, 4) + '••••••' + m.slice(-2) },
  // jwt
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, to: '[令牌已隐藏]' },
  // key=value 形态的口令（也认中文的「口令是 xxx」「密码：xxx」「token 为 xxx」）
  { name: 'secret-kv', re: /\b(pass(?:word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|appsecret|client[-_]?secret)\s*(?:[:=：]|是|为)\s*["']?[^\s"',，。；;]{4,}/gi, to: (m) => m.replace(/([:=：]|是|为)\s*["']?[^\s"',，。；;]{4,}$/, '$1 ••••••') },
  // 中文说法：口令/密码/密钥/凭据 + 是/为/：+ 值
  { name: 'secret-cn', re: /(口令|密码|密钥|凭据|秘钥)(?:\s*(?:是|为|：|:|=)\s*|\s+)["']?[^\s"',，。；;]{4,}/g, to: '$1：••••••' },
  // 中国身份证
  { name: 'idcard', re: /\b\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g, to: '[身份证已隐藏]' },
  // 手机号（保留前三后二，方便人工认领）。要有边界，否则会咬到身份证里的 11 位
  { name: 'phone', re: /(?<![\d])(1[3-9]\d)\d{4}(\d{2})(?![\d])/g, to: '$1••••$2' },
  // 邮箱
  { name: 'email', re: /\b([A-Za-z0-9._%+-]{1,2})[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, to: '$1•••$2' },
  // 银行卡 / 长串数字（≥16）先收，否则会被下面的兜底规则按普通长数字打码
  { name: 'bankcard', re: /(?<!\d)(\d{4})\d{8,11}(\d{4})(?!\d)/g, to: '$1••••••••$2' },
  // 兜底：任何 ≥10 位的连续数字（账号/卡号漏网）只留头 2 尾 2
  { name: 'longdigits', re: /(?<!\d)\d{10,}(?!\d)/g, to: (m) => m.slice(0, 2) + '•'.repeat(Math.max(4, m.length - 4)) + m.slice(-2) },
  // 私有绝对路径只留末段
  { name: 'winpath', re: /\b[A-Za-z]:\\Users\\[^\\\s]+\\[^\s"'，。；)）]*/g, to: (m) => '~\\…\\' + m.split('\\').pop() },
  { name: 'unixpath', re: /(?:^|[\s("'=])\/(?:home|Users)\/[^/\s]+\/[^\s"'，。；)）]*/g, to: (m) => m.replace(/\/(?:home|Users)\/[^/]+/, '~') },
]

/** 是否命中过任何脱敏规则（用于审计「这条里有敏感值」）。 */
export function hasSensitive(text) {
  const s = String(text || '')
  return RULES.some((r) => { r.re.lastIndex = 0; return r.re.test(s) })
}

/** 脱敏后的文本。空输入原样返回。 */
export function redact(text) {
  let s = String(text ?? '')
  if (!s) return s
  for (const rule of RULES) {
    rule.re.lastIndex = 0
    s = s.replace(rule.re, typeof rule.to === 'function' ? rule.to : rule.to)
  }
  return s
}

/** 命中的规则名清单（导出前自查用）。 */
export function sensitiveKinds(text) {
  const s = String(text || '')
  const out = []
  for (const rule of RULES) {
    rule.re.lastIndex = 0
    if (rule.re.test(s)) out.push(rule.name)
  }
  return out
}

export const RULE_NAMES = RULES.map((r) => r.name)
