export function looksLikeFactDbg(s, strict = false) {
  if (s.length < 8 || s.length > 160) { console.log("gate", 1); return false }
  if (/[?？]\s*$/.test(s)) { console.log("gate", 2); return false } // 问句一律不收
  if (/^[?？]/.test(s)) { console.log("gate", 3); return false }
  if (/^[#>*-]\s/.test(s) && s.length < 16) { console.log("gate", 4); return false }
  if (/^[A-Za-z]:\\|^\/|^\.\//.test(s)) { console.log("gate", 5); return false }
  if (/^[\d\s.%+-]+$/.test(s)) { console.log("gate", 6); return false }
  if (isNoiseText(s)) { console.log("gate", 7); return false }
  if (isTaskInstruction(s)) { console.log("gate", 8); return false }
  // 聊天插件写回来的「AI 日记」：第三方叙述口吻，没有领域词就不算用户的事实
  if (!hasTechWord(s) && /(对方|互动|尚未|仍在|示意|回应说|答应先)/.test(s)) { console.log("gate", 9); return false }

  const decision = DECISION.test(s)
  // 「某人：……」是转发格式，不是本人在陈述（「记住：…」这类由 decision 放行）
  if (!decision && /^[^\s：:]{1,12}[：:]/.test(s)) { console.log("gate", 10); return false }

  // 没有任何具体锚点（项目名/技术词/书名/英文专名）的第一人称空话，只要不是明确偏好就丢
  const anchored = hasTechWord(s) || /《[^》]+》|\b[A-Z][A-Za-z]{2,}\b/.test(s) || /\d/.test(s)
  if (!decision && !anchored) {
    if (!/(我喜欢|我不喜欢|我习惯|我讨厌|我决定|我在做|我在用|我用的是)/.test(s)) { console.log("gate", 11); return false }
  }

  // 群聊里的主人发言大多是玩笑，只收明确的决定或带领域词的事实
  if (strict) return decision || (hasTechWord(s) && /(是|用|基于|采用)/.test(s))
  if (FIRST_PERSON.test(s) || decision) return true
  if (hasTechWord(s) && /(是|用|基于|采用|部署在|跑在|定位|指的是)/.test(s)) return true
  // 第三人称的技术陈述也是知识：「SQLite 的 WAL 模式要先关掉再删文件」「把索引换成自建倒排后召回降到 0.4ms」
  // 只放行带明确因果/操作结构 + 领域锚点的，避免把用户转述的闲话也收进来
  // 没有具体锚点（数字/专名/领域词）又带技术词，但只是泛泛一句「建议换成 X」——不算事实
  // 判据：领域词 + 操作/因果结构都命中才算。想调试某句话为什么被丢，用 __debugFact 看落点。
  if (anchored && CAUSAL.test(s)) return true
  { console.log("gate", 12); return false }
}

