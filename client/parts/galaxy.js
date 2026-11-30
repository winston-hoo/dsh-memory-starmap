// 银河云图：把记忆按时间铺成四条旋臂。
// 半径 = 时间（越靠外越新），角度 = 分区（人物/经历/知识/核心），亮度 = 记得多牢。
// 纯 Canvas 2D，无第三方库；数据走和关系星图同一个 /graph 接口。

const GL_ARMS = [
  { region: 'person', label: '人物', color: [110, 231, 255], base: -Math.PI * 0.5 },
  { region: 'event', label: '经历', color: [255, 159, 205], base: 0 },
  { region: 'knowledge', label: '知识', color: [127, 178, 240], base: Math.PI * 0.5 },
  { region: 'core', label: '核心', color: [255, 209, 102], base: Math.PI },
]
const GL_ARM_OF = Object.fromEntries(GL_ARMS.map((a) => [a.region, a]))
const GL_MONTH = 30 * 86400000
const GL_DAY = 86400000

const clamp01 = (n) => Math.min(1, Math.max(0, n))

function fmtDate(ms) {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function monthLabel(ms) {
  const d = new Date(ms)
  return `${d.getFullYear() % 100}.${String(d.getMonth() + 1).padStart(2, '0')}`
}

function GalaxyView({ api, toast }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState('')
  const [sel, setSel] = useState(null)
  const [hoverId, setHoverId] = useState('')
  const [zoom, setZoom] = useState(1)
  const [center, setCenter] = useState(0.5)
  const [busy, setBusy] = useState(false)

  const wrapRef = useRef(null)
  const canvasRef = useRef(null)
  const viewRef = useRef({ zoom: 1, center: 0.5, hoverId: '', selId: '' })
  const starsRef = useRef([])
  const dragRef = useRef(null)

  viewRef.current.zoom = zoom
  viewRef.current.center = center
  viewRef.current.hoverId = hoverId
  viewRef.current.selId = sel ? sel.id : ''

  const load = useCallback(async () => {
    setBusy(true)
    try {
      const r = await api.getGraph()
      if (!r.ok) { toast(r.message || '银河云图加载失败', 'err'); return }
      setData(r)
    } catch (e) {
      toast('加载失败：' + e.message, 'err')
    } finally {
      setBusy(false)
    }
  }, [api, toast])

  useEffect(() => { load() }, [load])

  // ---- 绘制 ----
  useEffect(() => {
    const canvas = canvasRef.current
    const wrap = wrapRef.current
    if (!canvas || !wrap || !data) return
    let raf = 0
    let stop = false

    const draw = () => {
      if (stop) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const W = wrap.clientWidth || 600
      const H = Math.max(320, wrap.clientHeight || 420)
      if (canvas.width !== Math.round(W * dpr)) {
        canvas.width = Math.round(W * dpr)
        canvas.height = Math.round(H * dpr)
        canvas.style.width = W + 'px'
        canvas.style.height = H + 'px'
      }
      const ctx = canvas.getContext('2d')
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      const stars = data.stars || []
      const v = viewRef.current
      const cx = W / 2
      const cy = H / 2
      const R = Math.min(W, H) * 0.44

      const times = stars.map((s) => s.at || 0).filter((t) => t > 0)
      const t1 = times.length ? Math.max(...times) : Date.now()
      const t0raw = times.length ? Math.min(...times) : t1 - GL_MONTH
      // 时间跨度至少按一个月铺：刚建库时所有星都集中在同一天，若按真实跨度铺会全挤在圆心。
      const span = Math.max(GL_MONTH, t1 - t0raw)
      const t0 = t1 - span

      const win = clamp01(1 / Math.max(1, v.zoom))
      const lo = clamp01(v.center - win / 2)
      const hi = lo + win
      const inWin = (n) => n >= lo - 0.002 && n <= hi + 0.002
      const toR = (n) => R * (0.14 + 0.86 * clamp01((n - lo) / Math.max(1e-6, win)))

      // 背景
      ctx.fillStyle = '#050a14'
      ctx.fillRect(0, 0, W, H)
      const gl = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 1.5)
      gl.addColorStop(0, 'rgba(40, 70, 130, 0.22)')
      gl.addColorStop(1, 'rgba(5, 10, 20, 0)')
      ctx.fillStyle = gl
      ctx.fillRect(0, 0, W, H)

      // 分区扇形
      for (const arm of GL_ARMS) {
        ctx.beginPath()
        ctx.moveTo(cx, cy)
        ctx.arc(cx, cy, R * 1.02, arm.base - 0.34, arm.base + 0.34)
        ctx.closePath()
        ctx.fillStyle = `rgba(${arm.color.join(',')},0.045)`
        ctx.fill()
        // 臂的母线
        ctx.beginPath()
        ctx.moveTo(cx + Math.cos(arm.base) * R * 0.12, cy + Math.sin(arm.base) * R * 0.12)
        ctx.lineTo(cx + Math.cos(arm.base) * R * 1.02, cy + Math.sin(arm.base) * R * 1.02)
        ctx.strokeStyle = `rgba(${arm.color.join(',')},0.14)`
        ctx.lineWidth = 1
        ctx.stroke()
        // 分区名
        const lx = cx + Math.cos(arm.base) * (R * 1.1)
        const ly = cy + Math.sin(arm.base) * (R * 1.1)
        ctx.fillStyle = `rgba(${arm.color.join(',')},0.75)`
        ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(arm.label, lx, ly)
      }

      // 时间环（按月）
      const startMs = t0 + span * lo
      const endMs = t0 + span * hi
      const months = []
      const first = new Date(startMs)
      let mark = new Date(first.getFullYear(), first.getMonth(), 1).getTime()
      if (mark < startMs) mark = new Date(first.getFullYear(), first.getMonth() + 1, 1).getTime()
      while (mark <= endMs && months.length < 40) { months.push(mark); mark += GL_MONTH }

      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      for (const m of months) {
        const n = (m - t0) / span
        if (!inWin(n)) continue
        const rr = toR(n)
        ctx.beginPath()
        ctx.arc(cx, cy, rr, 0, Math.PI * 2)
        ctx.strokeStyle = 'rgba(150, 185, 235, 0.07)'
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.fillStyle = 'rgba(160, 190, 230, 0.42)'
        ctx.font = '10px ui-monospace, monospace'
        ctx.fillText(monthLabel(m), cx + rr * 0.707 + 3, cy - rr * 0.707 - 3)
      }

      // 窗口边界提示
      if (win < 0.999) {
        const rr = R * 1.02
        ctx.beginPath()
        ctx.arc(cx, cy, rr, 0, Math.PI * 2)
        ctx.strokeStyle = 'rgba(160, 200, 255, 0.18)'
        ctx.setLineDash([3, 5])
        ctx.stroke()
        ctx.setLineDash([])
      }

      // 星
      const proj = []
      for (const s of stars) {
        const at = s.at || t0
        const n = clamp01((at - t0) / span)
        if (!inWin(n)) continue
        const arm = GL_ARM_OF[s.region] || GL_ARM_OF.knowledge
        const twist = 0.5
        const angle = arm.base + (clamp01((n - lo) / Math.max(1e-6, win)) - 0.5) * twist
        const rr = toR(n)
        const x = cx + Math.cos(angle) * rr
        const y = cy + Math.sin(angle) * rr
        const b = clamp01(Number(s.brightness) || 0.3)
        const imp = clamp01(Number(s.importance) || 0.5)
        const dead = Boolean(s.invalidAt || s.archivedAt)
        const size = (dead ? 2.2 : 2.4 + imp * 3.2) * (s.secrecy >= 3 ? 0.85 : 1)
        proj.push({ s, x, y, rr, b, dead, size, color: arm.color, angle })
      }
      starsRef.current = proj

      // 先画连线：同分区相邻时间点串成臂（让「时间」看得见）
      for (let i = 0; i < proj.length; i += 1) {
        const a = proj[i]
        let best = null
        for (let j = 0; j < proj.length; j += 1) {
          if (i === j) continue
          const b2 = proj[j]
          if (b2.s.region !== a.s.region) continue
          const dt = Math.abs((b2.s.at || 0) - (a.s.at || 0))
          if (dt > GL_MONTH) continue
          if (!best || dt < best.dt) best = { b2, dt }
        }
        if (!best) continue
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(best.b2.x, best.b2.y)
        ctx.strokeStyle = `rgba(${a.color.join(',')},0.10)`
        ctx.lineWidth = 1
        ctx.stroke()
      }

      const hoverId = v.hoverId
      const selId = v.selId
      for (const p of proj) {
        const isHover = p.s.id === hoverId
        const isSel = p.s.id === selId
        const alpha = p.dead ? 0.3 : 0.35 + 0.65 * p.b
        const col = `rgba(${p.color.join(',')},${alpha})`
        if (p.dead) {
          ctx.beginPath()
          ctx.arc(p.x, p.y, p.size + 1, 0, Math.PI * 2)
          ctx.strokeStyle = 'rgba(150, 165, 185, 0.55)'
          ctx.lineWidth = 1
          ctx.stroke()
        } else {
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.size * 3)
          g.addColorStop(0, `rgba(${p.color.join(',')},${alpha * 0.5})`)
          g.addColorStop(1, `rgba(${p.color.join(',')},0)`)
          ctx.fillStyle = g
          ctx.beginPath()
          ctx.arc(p.x, p.y, p.size * 3, 0, Math.PI * 2)
          ctx.fill()
          ctx.beginPath()
          ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2)
          ctx.fillStyle = col
          ctx.fill()
        }
        if (isHover || isSel) {
          ctx.beginPath()
          ctx.arc(p.x, p.y, p.size + 4, 0, Math.PI * 2)
          ctx.strokeStyle = isSel ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.55)'
          ctx.lineWidth = isSel ? 1.6 : 1
          ctx.stroke()
        }
      }

      // 悬停标签（只画一行，防重叠）
      if (hoverId) {
        const p = proj.find((q) => q.s.id === hoverId)
        if (p) {
          const label = String(p.s.text || '').slice(0, 18)
          ctx.font = '11px ui-sans-serif, system-ui, sans-serif'
          const tw = ctx.measureText(label).width
          let lx = p.x + 9
          let ly = p.y - 9
          if (lx + tw + 10 > W) lx = p.x - tw - 14
          if (ly < 12) ly = p.y + 14
          ctx.fillStyle = 'rgba(8, 14, 24, 0.9)'
          ctx.fillRect(lx - 4, ly - 9, tw + 8, 18)
          ctx.fillStyle = 'rgba(230, 240, 255, 0.95)'
          ctx.fillText(label, lx, ly)
        }
      }

      raf = requestAnimationFrame(draw)
    }

    raf = requestAnimationFrame(draw)
    return () => { stop = true; cancelAnimationFrame(raf) }
  }, [data])

  // ---- 交互 ----
  const pick = (clientX, clientY) => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    const x = clientX - rect.left
    const y = clientY - rect.top
    let best = null
    let bestD = 14
    for (const p of starsRef.current) {
      const d = Math.hypot(p.x - x, p.y - y)
      if (d < bestD) { bestD = d; best = p }
    }
    return best
  }

  const onMove = (e) => {
    if (dragRef.current) {
      const dx = e.clientX - dragRef.current.x
      const rect = canvasRef.current?.getBoundingClientRect()
      const w = rect?.width || 600
      const next = clamp01(dragRef.current.center - dx / w * (1 / Math.max(1, zoom)))
      setCenter(clamp01(next))
      return
    }
    const hit = pick(e.clientX, e.clientY)
    const id = hit ? hit.s.id : ''
    if (id !== hoverId) setHoverId(id)
  }

  const onDown = (e) => {
    dragRef.current = { x: e.clientX, center }
  }
  const onUp = (e) => {
    const moved = dragRef.current && Math.abs(e.clientX - dragRef.current.x) > 4
    dragRef.current = null
    if (moved) return
    const hit = pick(e.clientX, e.clientY)
    setSel(hit ? hit.s : null)
  }
  const onWheel = (e) => {
    e.preventDefault()
    const factor = e.deltaY > 0 ? 0.8 : 1.25
    setZoom((z) => Math.min(12, Math.max(1, z * factor)))
  }

  const stats = data?.stats || null
  const selNode = sel ? h('div', { className: 'gl-sel' },
    h('div', { className: 'gl-seltext' }, sel.text),
    h('div', { className: 'gl-selmeta' },
      h('span', null, (GL_ARM_OF[sel.region] || GL_ARM_OF.knowledge).label),
      h('span', null, 'L' + (sel.secrecy || 0)),
      sel.invalidAt ? h('span', { className: 'warn' }, '当时') : null,
      h('span', null, fmtDate(sel.at || Date.now())),
      h('span', null, '亮度 ' + (Number(sel.brightness) || 0).toFixed(2))
    ),
    h('button', { type: 'button', className: 'ms-btn sm', onClick: () => setSel(null) }, '关闭')
  ) : null

  return h('div', { className: 'gl-wrap' },
    h('div', { className: 'gl-bar' },
      h('span', { className: 'gl-title' }, '银河云图'),
      h('span', { className: 'gl-hint' }, stats
        ? `${stats.total} 条 · 半径=时间（外圈更新） · 角度=分区 · 亮度=记得多牢`
        : (busy ? '正在读…' : '还没有记忆')),
      h('span', { className: 'ms-grow' }),
      h('label', { className: 'gl-zoom' },
        '时间窗 ',
        h('input', {
          type: 'range', min: '1', max: '12', step: '0.5', value: String(zoom),
          onChange: (e) => setZoom(Number(e.target.value) || 1),
        })
      ),
      h('button', { type: 'button', className: 'ms-btn sm', onClick: () => { setZoom(1); setCenter(0.5) } }, '全时段'),
      h('button', { type: 'button', className: 'ms-btn sm', onClick: load }, busy ? '刷新中…' : '刷新')
    ),
    h('div', {
      className: 'gl-canvas',
      ref: wrapRef,
      onMouseMove: onMove,
      onMouseDown: onDown,
      onMouseUp: onUp,
      onMouseLeave: () => { setHoverId(''); dragRef.current = null },
      onWheel,
    }, h('canvas', { ref: canvasRef })),
    selNode,
    err ? h('div', { className: 'gl-err' }, err) : null
  )
}
