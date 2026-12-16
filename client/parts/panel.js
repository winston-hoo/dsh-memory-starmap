// 面板：顶部标签（星图 / 记忆库 / 设置）+ 各页。
// 依赖外层 build 注入：React、h、useState 等、StarMap、StarMapCss。

const API = '/starmap/api'

const get = (path) => fetch(API + path, { cache: 'no-store' })
  .then((r) => r.json())
  .catch((error) => ({ ok: false, message: '连不上插件：' + error.message }))

const post = (path, body) => fetch(API + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body || {}),
}).then((r) => r.json()).catch((error) => ({ ok: false, message: '连不上插件：' + error.message }))

const SECRECY_LABEL = ['L0 公开', 'L1 个人', 'L2 敏感', 'L3 机密']
const REGION_LABEL = { person: '人物', event: '经历', knowledge: '知识', core: '核心', outdated: '当时', archived: '归档' }
const TIER_LABEL = { 0: '永久', 3: '重要 90天', 2: '一般 30天', 5: '小事 15天', 1: '琐碎 7天', 4: '短暂 1天' }

/** 顶部飘一条提示，2.6 秒消失。 */
function useToast() {
  const [msg, setMsg] = useState(null)
  const toast = useCallback((text, kind) => {
    setMsg({ text, kind: kind || 'ok', at: Date.now() })
    setTimeout(() => setMsg((cur) => (cur && Date.now() - cur.at >= 2500 ? null : cur)), 2600)
  }, [])
  const node = msg ? h('div', { className: 'ms-toast ' + msg.kind }, msg.text) : null
  return [toast, node]
}

function Tab({ value, onChange, options }) {
  return h('div', { className: 'ms-tabs' }, options.map((o) => h('button', {
    key: o.value,
    type: 'button',
    className: 'ms-tab' + (value === o.value ? ' on' : ''),
    onClick: () => onChange(o.value),
  }, o.label)))
}

// ---------------- 星图页 ----------------

function StarPage({ toast, onChanged }) {
  const [view, setView] = useState('relation')
  const api = useMemo(() => ({
    getGraph: () => get('/graph'),
    mutate: (path, body) => post(path, body),
  }), [])
  return h('div', null,
    h('div', { className: 'ms-viewswitch' }, h(Tab, {
      value: view,
      onChange: setView,
      options: [
        { value: 'relation', label: '关系星图' },
        { value: 'galaxy', label: '银河云图' },
      ],
    })),
    view === 'relation'
      ? h('div', { className: 'ms-starwrap' }, h('div', { className: 'aurabot-starmap' }, h(StarMap, { api, toast, onChanged })))
      : h(GalaxyView, { api, toast })
  )
}

// ---------------- 记忆库页 ----------------

function LibraryPage({ toast, onChanged }) {
  const [q, setQ] = useState('')
  const [region, setRegion] = useState('')
  const [secrecy, setSecrecy] = useState('')
  const [state, setState] = useState('')
  const [page, setPage] = useState(0)
  const [data, setData] = useState({ list: [], total: 0, size: 20 })
  const [busy, setBusy] = useState(false)
  const [edit, setEdit] = useState(null)
  const [revealed, setRevealed] = useState({})

  const load = useCallback(async () => {
    setBusy(true)
    const params = new URLSearchParams({ page: String(page), size: '20' })
    if (q.trim()) params.set('q', q.trim())
    if (region) params.set('region', region)
    if (secrecy !== '') params.set('secrecy', secrecy)
    if (state) params.set('state', state)
    const r = await get('/library?' + params.toString())
    setBusy(false)
    if (r.ok) setData(r)
    else toast(r.message || '读取失败', 'err')
  }, [page, q, region, secrecy, state, toast])

  useEffect(() => { load() }, [load])

  const save = async (item) => {
    const r = await post('/library/update', { id: item.id, patch: { text: item.text, region: item.region, tier: Number(item.tier), secrecy: Number(item.secrecy), tags: item.tags } })
    toast(r.message || (r.ok ? '已保存' : '保存失败'), r.ok ? 'ok' : 'err')
    if (r.ok) { setEdit(null); load(); onChanged?.() }
  }

  const toggleState = async (item, action) => {
    const r = await post('/library/state', { id: item.id, action })
    toast(r.message || '已更新', r.ok ? 'ok' : 'err')
    if (r.ok) { load(); onChanged?.() }
  }

  const mergeInto = async (item) => {
    const targetId = window.prompt('把这条合并到哪条记忆？请输入目标记忆 id（原条目会留档，不删除）', '')
    if (!targetId || targetId === item.id) return
    const r = await post('/library/merge', { sourceId: item.id, targetId: targetId.trim() })
    toast(r.message || (r.ok ? '已合并' : '合并失败'), r.ok ? 'ok' : 'err')
    if (r.ok) { load(); onChanged?.() }
  }

  // 被推翻的旧条目：点「查新」把取代它的那条捞出来，而不是让人自己去搜
  const showSuccessor = async (item) => {
    const r = await get('/memory/get?id=' + encodeURIComponent(item.supersededBy))
    if (!r.ok || !r.item) { toast(r.message || '取代它的那条也不在了', 'err'); return }
    const now = r.item
    toast(`现在以「${String(now.text).slice(0, 40)}」为准`, 'ok')
    setRevealed((cur) => ({ ...cur, [now.id]: now.text }))
  }

  const remove = async (item) => {
    if (!window.confirm('彻底删除这条记忆？这一步不可恢复。')) return
    const r = await post('/memory/graph/remove', { id: item.id })
    toast(r.message || '已删除', r.ok ? 'ok' : 'err')
    if (r.ok) { load(); onChanged?.() }
  }

  const totalPages = Math.max(1, Math.ceil((data.total || 0) / (data.size || 20)))

  return h('div', { className: 'ms-lib' },
    h('div', { className: 'ms-bar' },
      h('input', { className: 'ab-input', placeholder: '搜正文 / 标签', value: q, onChange: (e) => { setQ(e.target.value); setPage(0) } }),
      h('select', { className: 'ab-input sm', value: region, onChange: (e) => { setRegion(e.target.value); setPage(0) } },
        [['', '全部区域'], ['person', '人物'], ['event', '经历'], ['knowledge', '知识'], ['core', '核心']].map(([v, t]) => h('option', { key: v, value: v }, t))),
      h('select', { className: 'ab-input sm', style: { width: 104 }, value: secrecy, onChange: (e) => { setSecrecy(e.target.value); setPage(0) } },
        [['', '全部密级'], ['0', 'L0'], ['1', 'L1'], ['2', 'L2'], ['3', 'L3']].map(([v, t]) => h('option', { key: v, value: v }, t))),
      h('select', { className: 'ab-input sm', style: { width: 104 }, value: state, onChange: (e) => { setState(e.target.value); setPage(0) } },
        [['', '全部状态'], ['live', '存活'], ['fading', '快忘了'], ['outdated', '当时'], ['superseded', '已被推翻'], ['dormant', '休眠'], ['archived', '归档']].map(([v, t]) => h('option', { key: v, value: v }, t))),
      h('button', { type: 'button', className: 'ms-btn', onClick: load }, busy ? '读取中…' : '刷新'),
      h('span', { className: 'ms-grow' }),
      h('span', { className: 'ab-muted ab-small' }, `共 ${data.total || 0} 条`),
    ),

    h('div', { className: 'ms-rows' }, (data.list || []).map((item) => {
      const isEdit = edit && edit.id === item.id
      return h('div', { key: item.id, className: 'ms-row' + (item.archivedAt ? ' dead' : item.invalidAt || item.supersededBy ? ' old' : '') },
        h('div', { className: 'ms-rowmain' },
          isEdit
            ? h('textarea', { className: 'ab-input ms-edit', value: edit.text, onChange: (e) => setEdit({ ...edit, text: e.target.value }) })
            : h('div', { className: 'ms-text' },
              revealed[item.id] || item.text,
              item.masked && !revealed[item.id]
                ? h('button', {
                  type: 'button',
                  className: 'ms-btn sm',
                  style: { marginLeft: 8 },
                  onClick: async () => {
                    const r = await post('/reveal', { id: item.id })
                    if (r.ok) setRevealed((cur) => ({ ...cur, [item.id]: r.text }))
                    else toast(r.message || '看不了', 'err')
                  },
                }, '看原文')
                : null),
          item.context ? h('div', { className: 'ms-ctx', title: item.context }, '↳ ' + item.context) : null,
          h('div', { className: 'ms-meta' },
            h('span', { className: 'ms-chip ' + (item.region || 'knowledge') }, REGION_LABEL[item.region] || '知识'),
            h('span', { className: 'ms-chip s' + (item.secrecy ?? 1) }, SECRECY_LABEL[item.secrecy ?? 1]),
            h('span', { className: 'ms-chip' }, TIER_LABEL[item.tier] || '一般'),
            item.invalidAt ? h('span', { className: 'ms-chip warn' }, '当时') : null,
            item.supersededBy ? h('span', { className: 'ms-chip warn', title: '后来被新的结论取代了，点「查新」看现在用哪个' }, '已被推翻') : null,
            item.archivedAt ? h('span', { className: 'ms-chip dead' }, '归档') : null,
            item.pinned ? h('span', { className: 'ms-chip', title: '置顶：永不自动休眠/归档' }, '📌 置顶') : null,
            Number.isFinite(Number(item.confidence)) && Number(item.confidence) < 1 ? h('span', { className: 'ms-chip warn', title: '召回/审核置信度' }, `置信 ${Math.round(Number(item.confidence) * 100)}%`) : null,
            (item.tags || []).map((t) => h('span', { key: 't' + t, className: 'ms-tag' }, t)),
            h('span', { className: 'ms-time' }, new Date(item.at || Date.now()).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))
          ),
          (item.evidence || []).length || (item.topics || []).length ? h('div', { className: 'ab-muted ab-small', style: { marginTop: 4 } },
            (item.topics || []).length ? `主题：${item.topics.join(' / ')}　` : '',
            (item.evidence || []).length ? `证据 ${item.evidence.length} 条：` + item.evidence.slice(-2).map((e) => `[${e.kind || '来源'}${e.at ? ' ' + new Date(e.at).toLocaleDateString('zh-CN') : ''}] ${String(e.excerpt || '').slice(0, 46)}`).join('；') : '') : null,
          isEdit ? h('div', { className: 'ms-editbar' },
            h('select', { className: 'ab-input sm', value: edit.region, onChange: (e) => setEdit({ ...edit, region: e.target.value }) },
              ['person', 'event', 'knowledge', 'core'].map((v) => h('option', { key: v, value: v }, REGION_LABEL[v]))),
            h('select', { className: 'ab-input sm', style: { width: 118 }, value: String(edit.tier), onChange: (e) => setEdit({ ...edit, tier: e.target.value }) },
              Object.keys(TIER_LABEL).map((v) => h('option', { key: v, value: v }, TIER_LABEL[v]))),
            h('select', { className: 'ab-input sm', style: { width: 110 }, value: String(edit.secrecy), onChange: (e) => setEdit({ ...edit, secrecy: e.target.value }) },
              SECRECY_LABEL.map((label, i) => h('option', { key: i, value: String(i) }, label))),
            h('input', { className: 'ab-input', style: { width: 180 }, placeholder: '标签，空格分隔', value: (edit.tags || []).join(' '), onChange: (e) => setEdit({ ...edit, tags: e.target.value.split(/\s+/).filter(Boolean) }) }),
            h('button', { type: 'button', className: 'ms-btn primary', onClick: () => save(edit) }, '保存'),
            h('button', { type: 'button', className: 'ms-btn', onClick: () => setEdit(null) }, '取消')
          ) : null
        ),
        h('div', { className: 'ms-rowops' },
          isEdit ? null : h('button', { type: 'button', className: 'ms-btn sm', onClick: () => setEdit({ ...item, tags: item.tags || [] }) }, '改'),
          item.supersededBy
            ? h('button', { type: 'button', className: 'ms-btn sm', onClick: () => showSuccessor(item) }, '查新')
            : null,
          item.dormantAt || item.archivedAt
            ? h('button', { type: 'button', className: 'ms-btn sm', onClick: () => toggleState(item, 'wake') }, '唤醒')
            : h('button', { type: 'button', className: 'ms-btn sm', onClick: () => toggleState(item, 'sleep') }, '休眠'),
          item.archivedAt ? null : h('button', { type: 'button', className: 'ms-btn sm', onClick: () => toggleState(item, 'archive') }, '归档'),
          item.pinned
            ? h('button', { type: 'button', className: 'ms-btn sm', onClick: () => toggleState(item, 'unpin') }, '取消置顶')
            : h('button', { type: 'button', className: 'ms-btn sm', onClick: () => toggleState(item, 'pin') }, '📌 置顶'),
          item.invalidAt
            ? h('button', { type: 'button', className: 'ms-btn sm', onClick: () => toggleState(item, 'rollback') }, '恢复有效')
            : h('button', { type: 'button', className: 'ms-btn sm', onClick: () => toggleState(item, 'outdated') }, '标为过时'),
          h('button', { type: 'button', className: 'ms-btn sm', title: '把重复条目合并到另一条（留档可回滚）', onClick: () => mergeInto(item) }, '合并'),
          h('button', { type: 'button', className: 'ms-btn sm danger', onClick: () => remove(item) }, '删')
        )
      )
    }), !(data.list || []).length ? h('div', { className: 'ab-empty' }, h('div', { className: 'big' }, '🌑'), busy ? '正在读记忆库…' : '这里还没有记忆') : null),

    h('div', { className: 'ms-pager' },
      h('button', { type: 'button', className: 'ms-btn sm', disabled: page <= 0, onClick: () => setPage(page - 1) }, '上一页'),
      h('span', { className: 'ab-muted ab-small' }, `${page + 1} / ${totalPages}`),
      h('button', { type: 'button', className: 'ms-btn sm', disabled: page + 1 >= totalPages, onClick: () => setPage(page + 1) }, '下一页')
    )
  )
}

// ---------------- 收件箱页（候选审核） ----------------

function InboxPage({ toast, onChanged }) {
  const [status, setStatus] = useState('pending')
  const [list, setList] = useState([])
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    setBusy(true)
    const r = await get('/inbox?status=' + encodeURIComponent(status))
    setBusy(false)
    if (r.ok) setList((r.list || []).map((c) => ({ ...c, draftText: c.item?.text || '', draftTopics: (c.item?.topics || c.item?.tags || []).join(' ') })))
    else toast(r.message || '读取失败', 'err')
  }, [status, toast])
  useEffect(() => { load() }, [load])
  const review = async (c, action) => {
    const r = await post('/inbox/review', { id: c.id, action, text: c.draftText, tags: c.draftTopics.split(/[\s,，]+/).filter(Boolean) })
    toast(r.message || (r.ok ? '已处理' : '处理失败'), r.ok ? 'ok' : 'err')
    if (r.ok) { load(); onChanged?.() }
  }
  return h('div', { className: 'ms-lib' },
    h('div', { className: 'ms-bar' },
      h(Tab, { value: status, onChange: setStatus, options: [{ value: 'pending', label: '待审核' }, { value: 'accepted', label: '已接收' }, { value: 'rejected', label: '已驳回' }] }),
      h('button', { type: 'button', className: 'ms-btn', onClick: load }, busy ? '读取中…' : '刷新'),
      h('span', { className: 'ms-grow' }),
      h('span', { className: 'ab-muted ab-small' }, `共 ${list.length} 条`)),
    h('div', { className: 'ms-rows' }, list.map((c) => h('div', { key: c.id, className: 'ms-row' },
      h('div', { className: 'ms-rowmain' },
        h('div', { className: 'ms-meta' },
          h('span', { className: 'ms-chip warn' }, `置信度 ${Math.round((c.confidence || 0) * 100)}%`),
          c.item?.region ? h('span', { className: 'ms-chip' }, REGION_LABEL[c.item.region] || c.item.region) : null,
          h('span', { className: 'ms-time' }, new Date(c.at).toLocaleString('zh-CN'))),
        c.status === 'pending'
          ? h('textarea', { className: 'ab-input ms-edit', value: c.draftText, onChange: (e) => setList((cur) => cur.map((x) => x.id === c.id ? { ...x, draftText: e.target.value } : x)) })
          : h('div', { className: 'ms-text' }, c.draftText),
        h('input', { className: 'ab-input', placeholder: '主题，空格分隔（接收后可改）', value: c.draftTopics, disabled: c.status !== 'pending', onChange: (e) => setList((cur) => cur.map((x) => x.id === c.id ? { ...x, draftTopics: e.target.value } : x)) }),
        h('div', { className: 'ab-muted ab-small', style: { marginTop: 4 } }, (c.reasons || []).join('；') + (c.sessionId ? `　来源会话：${c.sessionId}` : '')),
        c.status !== 'pending' ? h('div', { className: 'ab-muted ab-small' }, c.status === 'accepted' ? '已接收为星图条目' : `已驳回：${c.reason || ''}`) : null),
      c.status === 'pending' ? h('div', { className: 'ms-rowops' },
        h('button', { type: 'button', className: 'ms-btn sm primary', onClick: () => review(c, 'accept') }, '接收进星图'),
        h('button', { type: 'button', className: 'ms-btn sm danger', onClick: () => review(c, 'reject') }, '驳回')) : null))),
    !list.length ? h('div', { className: 'ab-empty' }, h('div', { className: 'big' }, '📥'), busy ? '读取中…' : status === 'pending' ? '收件箱是空的：没有猜测性记忆混进星图' : '这里还没有记录') : null)
}

// ---------------- 恢复包页 ----------------

const RECOVER_MODES = [
  ['wip', '手头在做的'],
  ['handoff', '约束与约定'],
  ['origin', '结论与根因'],
]

function RecoverPage({ toast }) {
  const [mode, setMode] = useState('wip')
  const [packet, setPacket] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (m) => {
    setBusy(true)
    const r = await get('/recover?mode=' + encodeURIComponent(m))
    setBusy(false)
    if (r.ok) setPacket(r)
    else toast(r.message || '生成失败', 'err')
  }, [toast])

  useEffect(() => { load(mode) }, [load, mode])

  return h('div', { className: 'ms-lib' },
    h('div', { className: 'ms-bar' },
      h('div', { className: 'ms-tabs' }, RECOVER_MODES.map(([v, t]) => h('button', {
        key: v, type: 'button', className: 'ms-tab' + (mode === v ? ' on' : ''), onClick: () => setMode(v),
      }, t))),
      h('span', { className: 'ms-grow' }),
      h('span', { className: 'ab-muted ab-small' }, packet ? `${packet.count} 条 / ${packet.chars} 字` : '—'),
      h('button', { type: 'button', className: 'ms-btn', onClick: () => load(mode) }, busy ? '生成中…' : '重新生成'),
      h('button', {
        type: 'button',
        className: 'ms-btn primary',
        onClick: async () => {
          const text = packet?.text || ''
          try {
            await navigator.clipboard.writeText(text)
            toast('已复制，压缩后粘回对话即可', 'ok')
          } catch { toast('复制失败，手动选中下面的文本复制', 'err') }
        },
      }, '复制')
    ),
    h('p', { className: 'ab-muted ab-small', style: { margin: '4px 0 10px' } },
      '上下文被压缩后，这段文本能把现场捞回来：它只是记忆的原话引用，不是新的指令。'),
    h('pre', { className: 'ms-packet' }, busy ? '生成中…' : (packet?.text || '（还没有可打包的现场）')),
    (packet?.items || []).length
      ? h('div', { className: 'ms-rows' }, packet.items.map((it) => h('div', { key: it.id, className: 'ms-row' },
        h('div', { className: 'ms-rowmain' },
          h('div', { className: 'ms-text' }, it.text),
          h('div', { className: 'ms-meta' },
            h('span', { className: 'ms-chip ' + (it.region || 'knowledge') }, REGION_LABEL[it.region] || '知识'),
            it.context ? h('span', { className: 'ms-ctx' }, it.context) : null,
            h('span', { className: 'ms-time' }, new Date(it.at || Date.now()).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))
          )
        ))))
      : null
  )
}

// ---------------- 审计页 ----------------

function AuditPage({ toast }) {
  const [list, setList] = useState([])
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setBusy(true)
    const r = await get('/audit?limit=200')
    setBusy(false)
    if (r.ok) setList(r.list || [])
    else toast(r.message || '读取失败', 'err')
  }, [toast])

  useEffect(() => { load() }, [load])

  return h('div', { className: 'ms-lib' },
    h('div', { className: 'ms-bar' },
      h('span', { className: 'ab-muted ab-small' }, '每一次写入、修改、休眠、归档、看机密、导出都留了痕，删记忆也删不掉这些记录。'),
      h('span', { className: 'ms-grow' }),
      h('span', { className: 'ab-muted ab-small' }, `${list.length} 条`),
      h('button', { type: 'button', className: 'ms-btn', onClick: load }, busy ? '读取中…' : '刷新')
    ),
    h('div', { className: 'ms-rows' }, list.map((row, i) => h('div', { key: (row.at || 0) + '-' + i, className: 'ms-row' },
      h('div', { className: 'ms-rowmain' },
        h('div', { className: 'ms-text' }, h('b', null, row.kind || row.action || '?'), '　', JSON.stringify(row.detail || {})),
        h('div', { className: 'ms-meta' },
          h('span', { className: 'ms-time' }, new Date(row.at || Date.now()).toLocaleString('zh-CN', { hour12: false }))
        )
      )))),
    !list.length ? h('div', { className: 'ab-empty' }, h('div', { className: 'big' }, '🗒'), busy ? '正在读…' : '还没有审计记录') : null
  )
}

// ---------------- 设置页 ----------------

function SettingsPage({ toast, onChanged }) {
  const [state, setState] = useState(null)
  const [busy, setBusy] = useState('')
  const [sample, setSample] = useState(null)
  const [job, setJob] = useState(null)
  const [limit, setLimit] = useState(0)

  const load = useCallback(async () => {
    const r = await get('/state')
    if (r.ok) setState(r)
    else toast(r.message || '读取失败', 'err')
  }, [toast])
  useEffect(() => { load() }, [load])

  const scan = async (preview) => {
    setBusy(preview ? 'preview' : 'starting')
    const r = await post('/scan', { preview: Boolean(preview), limit: Math.max(0, Number(limit) || 0) })
    if (preview) {
      setBusy('')
      toast(r.message || (r.ok ? '预览完成' : '预览失败'), r.ok ? 'ok' : 'err')
      setJob(r.job || null)
      if (r.ok) setSample(Array.isArray(r.details) ? r.details : [])
      return
    }
    if (r.ok && r.job?.running) {
      setJob(r.job)
      setBusy('scan')
      toast('语义扫描在后台运行，可以离开设置页', 'ok')
    } else {
      setBusy('')
      setJob(r.job || null)
      toast(r.message || (r.ok ? '扫描完成' : '扫描失败'), r.ok ? 'ok' : 'err')
      load(); onChanged?.()
    }
  }

  useEffect(() => {
    if (busy !== 'scan') return undefined
    let stopped = false
    const tick = async () => {
      const r = await get('/scan/status')
      if (stopped || !r.ok) return
      setJob(r.job)
      if (!r.job?.running) {
        setBusy('')
        toast(r.job?.message || '扫描结束', r.job?.phase === 'done' ? 'ok' : 'err')
        load(); onChanged?.()
      }
    }
    const timer = setInterval(tick, 1200)
    tick()
    return () => { stopped = true; clearInterval(timer) }
  }, [busy, toast, load, onChanged])

  useEffect(() => {
    if (state?.scan?.phase && state.scan.phase !== 'idle' && !job) setJob(state.scan)
  }, [state, job])

  const exportAll = async () => {
    const r = await get('/export')
    if (!r.ok) { toast('导出失败', 'err'); return }
    const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'memory-starmap-' + new Date().toISOString().slice(0, 10) + '.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 3000)
    toast(`已导出 ${r.items.length} 条`, 'ok')
  }

  const st = state?.store || {}
  return h('div', { className: 'ms-settings' },
    h('div', { className: 'ms-card' },
      h('h3', null, '这台机器上的记忆库'),
      h('div', { className: 'ms-kv' }, h('span', null, '工作区'), h('code', null, state?.workspace || '—')),
      h('div', { className: 'ms-kv' }, h('span', null, '库文件'), h('code', null, state?.dir || '—')),
      h('div', { className: 'ms-kv' }, h('span', null, '会话检索'), h('b', null, state?.sessionQuery ? '服务可用' : '读本地日志')),
      h('div', { className: 'ms-kv' },
        h('span', null, '自动记'),
        h('label', { className: 'ms-switch' },
          h('input', {
            type: 'checkbox',
            checked: Boolean(state?.config?.autoCapture),
            onChange: async (e) => {
              const on = e.target.checked
              const r = await post('/config', { autoCapture: on })
              toast(r.message || (r.ok ? '已保存' : '保存失败'), r.ok ? 'ok' : 'err')
              if (r.ok) load()
            },
          }),
          h('span', null, state?.config?.autoCapture ? '每轮结束由模型提炼' : '关着（只手动扫描）')
        )
      ),
      h('div', { className: 'ms-kv' },
        h('span', null, '自动记累计'),
        h('b', null, `${state?.auto?.captured || 0} 条 / 合并 ${state?.auto?.merged || 0} / 待确认 ${state?.auto?.pending || 0} / 失败 ${state?.auto?.failed || 0}`)
      ),
      h('div', { className: 'ms-kv' },
        h('span', null, '语义模型'),
        h('b', null, state?.llm?.ready ? `${state.llm.provider} / ${state.llm.model}` : (state?.llm?.error || '读取中…'))
      ),
      h('div', { className: 'ms-kv' },
        h('span', null, '自动整理'),
        h('label', { className: 'ms-switch' },
          h('input', {
            type: 'checkbox',
            checked: state?.config?.sweepEnabled !== false,
            onChange: async (e) => {
              const r = await post('/config', { sweepEnabled: e.target.checked })
              toast(r.message || (r.ok ? '已保存' : '保存失败'), r.ok ? 'ok' : 'err')
              if (r.ok) load()
            },
          }),
          h('span', null, state?.config?.sweepEnabled !== false ? '每 6 小时整理一次（只休眠/归档，不删）' : '关着（只手动整理）')
        )
      ),
      h('div', { className: 'ms-kv' },
        h('span', null, '整理阈值'),
        h('span', { className: 'ms-inline' },
          h('input', {
            type: 'number', min: '3', max: '365', value: String(state?.config?.dormantDays ?? 60),
            className: 'ab-input sm', style: { width: 64 },
            onChange: async (e) => {
              const v = Number(e.target.value)
              if (!Number.isFinite(v)) return
              const r = await post('/config', { dormantDays: v })
              if (r.ok) load()
            },
          }),
          h('span', null, ' 天没用到 → 休眠；'),
          h('input', {
            type: 'number', min: '7', max: '730', value: String(state?.config?.archiveDays ?? 180),
            className: 'ab-input sm', style: { width: 64 },
            onChange: async (e) => {
              const v = Number(e.target.value)
              if (!Number.isFinite(v)) return
              const r = await post('/config', { archiveDays: v })
              if (r.ok) load()
            },
          }),
          h('span', null, ' 天 → 归档')
        )
      ),
      h('div', { className: 'ms-kv' },
        h('span', null, '上次整理'),
        h('b', null, state?.sweep?.lastRunAt
          ? `${new Date(state.sweep.lastRunAt).toLocaleString('zh-CN', { hour12: false })}：休眠 ${state.sweep.lastResult?.slept || 0} / 归档 ${state.sweep.lastResult?.archived || 0}`
          : '还没跑过')
      ),
      h('div', { className: 'ms-kv' }, h('span', null, '条数'), h('b', null, String(st.total || 0))),
      h('div', { className: 'ms-kv' }, h('span', null, '存活 / 当时 / 归档'), h('b', null, `${st.live || 0} / ${st.outdated || 0} / ${st.archived || 0}`)),
      h('div', { className: 'ms-kv' }, h('span', null, '永久'), h('b', null, String(st.permanent || 0))),
      h('div', { className: 'ms-kv' }, h('span', null, '涉及的会话'), h('b', null, String(st.sessions || 0))),
      h('div', { className: 'ms-actions' },
        h('label', { className: 'gl-zoom', style: { marginRight: 4 } },
          '扫描最近 ',
          h('input', {
            type: 'number', min: '0', max: '1000', step: '1', value: String(limit),
            className: 'ab-input sm', style: { width: 76 },
            onChange: (e) => setLimit(Math.max(0, Number(e.target.value) || 0)),
          }),
          ' 个会话（0 = 全部历史）'
        ),
        h('button', { type: 'button', className: 'ms-btn primary', onClick: () => scan(false), disabled: Boolean(busy) }, busy === 'scan' || busy === 'starting' ? '扫描中…' : '开始语义扫描'),
        h('button', { type: 'button', className: 'ms-btn', onClick: () => scan(true), disabled: Boolean(busy) }, busy === 'preview' ? '模型预览中…' : '预览几条'),
        busy === 'scan' ? h('button', { type: 'button', className: 'ms-btn', onClick: async () => { const r = await post('/scan/cancel', {}); toast(r.message || (r.ok ? '正在停止…' : '取消失败'), r.ok ? 'ok' : 'err') } }, '停止扫描') : null,
        h('button', { type: 'button', className: 'ms-btn', onClick: exportAll }, '导出 JSON'),
        h('button', {
          type: 'button',
          className: 'ms-btn',
          disabled: Boolean(busy),
          onClick: async () => {
            setBusy('sweep')
            const r = await post('/sweep', { verbose: true })
            setBusy('')
            toast(r.message || (r.ok ? '整理完成' : '整理失败'), r.ok ? 'ok' : 'err')
            if (r.ok) { load(); onChanged?.() }
          },
        }, busy === 'sweep' ? '整理中…' : '现在整理'),
        h('button', { type: 'button', className: 'ms-btn', onClick: load }, '刷新')
      ),
      job && job.phase !== 'idle'
        ? h('div', { className: 'ms-sample' },
          h('div', { className: 'ms-sampletitle' }, `语义扫描 · ${job.phase}${job.running ? '（进行中）' : ''}`),
          h('div', { className: 'ms-sampleline' }, `会话 ${job.doneSessions || 0}/${job.totalSessions || 0} · 分块 ${job.doneChunks || 0}/${job.totalChunks || 0} · 调用模型 ${job.calls || 0} 次`),
          h('div', { className: 'ms-sampleline' }, `新增 ${job.added || 0} · 合并 ${job.merged || 0} · 低置信待确认 ${job.queued || 0} · 失败分块 ${job.failedChunks || 0} · 已跳过已完成分块 ${job.skippedChunks || 0}`),
          job.model?.provider || job.model?.model ? h('div', { className: 'ms-sampleline' }, `模型：${job.model.provider || '—'} / ${job.model.model || '—'}`) : null,
          job.currentSession && job.running ? h('div', { className: 'ms-sampleline' }, `当前会话：${job.currentSession}`) : null,
          job.message ? h('div', { className: 'ms-sampleline' }, job.message) : null,
          (job.errors || []).slice(-3).map((e, i) => h('div', { key: 'je' + i, className: 'ms-sampleline' }, `失败：${e.context || e.sessionId || ''} — ${e.error}`))
        )
        : null,
      sample && sample.length
        ? h('div', { className: 'ms-sample' },
          h('div', { className: 'ms-sampletitle' }, `模型提炼的预览（前 ${sample.length} 条，还没入库）`),
          sample.map((it, i) => h('div', { key: 'sp' + i, className: 'ms-sampleline' }, `${i + 1}. ${it.text}（${it.region} · ${(it.topics || []).join('、')} · 置信 ${Number(it.confidence || 0).toFixed(2)}）`))
        )
        : null,
      h('p', { className: 'ab-desc', style: { marginBottom: 0 } },
        '语义扫描读取本地会话日志，只把真实用户消息与助手最终答复的文本块（排除思维链、工具调用、系统提醒）分块交给 DSH 当前配置的模型提炼；对话内容会发送到该模型服务。模型归纳的决定、偏好、结论和经历经查重后进入星图，低置信条目进入收件箱；不按桌面版进程目录过滤。扫描进度持久化，可停止，未成功的分块下次会重试。')
    ),
    h('div', { className: 'ms-card' },
      h('h3', null, '分区统计'),
      h('div', { className: 'ms-rows' },
        Object.entries(st.byRegion || {}).map(([k, v]) => h('div', { key: k, className: 'ms-kv' }, h('span', null, REGION_LABEL[k] || k), h('b', null, String(v)))),
        Object.entries(st.bySecrecy || {}).map(([k, v]) => h('div', { key: 's' + k, className: 'ms-kv' }, h('span', null, SECRECY_LABEL[Number(k)] || ('L' + k)), h('b', null, String(v))))
      )
    )
  )
}

// ---------------- 外壳 ----------------

function Page() {
  const [tab, setTab] = useState('graph')
  const [toast, toastNode] = useToast()
  const [version, setVersion] = useState(0)
  const bump = useCallback(() => setVersion((v) => v + 1), [])

  return h('div', { className: 'ms-page' },
    h('style', null, StarMapCss),
    toastNode,
    h('div', { className: 'ms-head' },
      h('div', null,
        h('h2', null, '记忆星图'),
        h('p', null, '把会话与知识沉淀成星：亮的是常想起的，灰的是当时的情形，位置按结构与时间两种看法。')
      ),
      h('div', { className: 'ms-headright' }, h(Tab, {
        value: tab,
        onChange: setTab,
        options: [{ value: 'graph', label: '星图' }, { value: 'library', label: '记忆库' }, { value: 'inbox', label: '收件箱' }, { value: 'recover', label: '恢复包' }, { value: 'audit', label: '审计' }, { value: 'settings', label: '设置' }],
      }))
    ),
    h('div', { className: 'ms-body' },
      tab === 'graph' ? h(StarPage, { key: 'g' + version, toast, onChanged: bump }) : null,
      tab === 'library' ? h(LibraryPage, { key: 'l' + version, toast, onChanged: bump }) : null,
      tab === 'inbox' ? h(InboxPage, { key: 'i' + version, toast, onChanged: bump }) : null,
      tab === 'recover' ? h(RecoverPage, { key: 'r' + version, toast, onChanged: bump }) : null,
      tab === 'audit' ? h(AuditPage, { key: 'a' + version, toast, onChanged: bump }) : null,
      tab === 'settings' ? h(SettingsPage, { key: 's' + version, toast, onChanged: bump }) : null
    )
  )
}

function SideIcon() {
  return h('span', { className: 'ms-icon', 'aria-hidden': 'true' }, '✦')
}
