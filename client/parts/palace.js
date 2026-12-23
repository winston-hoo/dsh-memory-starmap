// 记忆宫殿（P3 MVP）：2.5D 剖面，把记忆的四个楼层（殿堂/书房/客厅/储藏室）+ 门厅画成一座可点的剖面楼。
// 数据走 api.getGraph()（与关系星图、银河云图同一个 /graph 接口）；纯 Canvas 2D + React，无第三方依赖。
// 只读展示 + 详情抽屉（来源对话/用到了）；底层雾化 + 下潜二次确认；列表兜底；respects prefers-reduced-motion。

const PL_FLOORS = [
  { id: 'anchor', name: '殿堂', badge: '殿', color: [255, 209, 102], tip: '显式固定的锚点，常驻提示词（受预算限制）' },
  { id: 'knowledge', name: '书房', badge: '书', color: [127, 178, 240], tip: '确认过的长期知识，按需召回' },
  { id: 'contextual', name: '客厅', badge: '客', color: [110, 231, 255], tip: '自动捕获的当前情境，只在当前会话/项目有效，带有效期' },
  { id: 'basement', name: '储藏室', badge: '藏', color: [150, 160, 178], tip: '未复核/过期/低值/被推翻，永不默认进入提示词，只能下潜检索' },
]
const PL_FLOOR_MAP = Object.fromEntries(PL_FLOORS.map((f) => [f.id, f]))
const PL_REGION_LABEL = { person: '人物', event: '经历', knowledge: '知识', core: '核心', outdated: '当时', archived: '归档' }
const plFloorIdx = (floor) => {
  const i = PL_FLOORS.findIndex((f) => f.id === floor)
  return i < 0 ? PL_FLOORS.length - 1 : i
}

const plClamp = (n, a, b) => Math.min(b, Math.max(a, n))
const plHash = (str) => {
  let hsh = 2166136261
  const s = String(str || '')
  for (let i = 0; i < s.length; i += 1) { hsh ^= s.charCodeAt(i); hsh = Math.imul(hsh, 16777619) >>> 0 }
  return hsh
}
const plShort = (v, n) => {
  const s = String(v || '')
  return s.length > n ? s.slice(0, n) + '…' : s
}
const plFmt = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—')

// 画圆角矩形（老浏览器也安全）
function plRoundRect(ctx, x, y, w, hgt, r) {
  const rr = Math.min(r, w / 2, hgt / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.lineTo(x + w - rr, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr)
  ctx.lineTo(x + w, y + hgt - rr)
  ctx.quadraticCurveTo(x + w, y + hgt, x + w - rr, y + hgt)
  ctx.lineTo(x + rr, y + hgt)
  ctx.quadraticCurveTo(x, y + hgt, x, y + hgt - rr)
  ctx.lineTo(x, y + rr)
  ctx.quadraticCurveTo(x, y, x + rr, y)
  ctx.closePath()
}

/**
 * 宫殿一帧。返回/写入 hits（可点区域：展品点 + 门厅矩形），附带每个展品的坐标用于悬停。
 */
function plDraw(ctx, { W, H, data, view, time, hits }) {
  const stars = data.stars || []
  const groups = new Map(((data.layout && data.layout.groups) || []).map((g) => [g.id, g]))
  const byId = new Map(stars.map((s) => [s.id, s]))
  const depth = plClamp(W * 0.036, 22, 52)
  const padTop = 40
  const padBottom = 14
  const usableW = W - depth - 24
  const roomW = Math.max(240, Math.min(usableW, 620))
  const left = Math.max(12, (W - roomW - depth) / 2 - (W > 780 ? 26 : 0))
  const bandH = Math.max(84, (H - padTop - padBottom) / 4)
  const isHover = (id) => view.hoverId === id
  const isSel = (id) => view.selId === id

  // 背景
  ctx.clearRect(0, 0, W, H)
  const bgGrad = ctx.createLinearGradient(0, 0, 0, H)
  bgGrad.addColorStop(0, '#060b16')
  bgGrad.addColorStop(1, '#04070f')
  ctx.fillStyle = bgGrad
  ctx.fillRect(0, 0, W, H)
  // 远景星尘
  for (let i = 0; i < 46; i += 1) {
    const hx = plHash('dust' + i)
    const dx = (hx % 1000) / 1000 * W
    const dy = ((hx >>> 10) % 1000) / 1000 * H
    const tw = 0.25 + 0.35 * Math.abs(Math.sin(time * 0.0012 + i))
    ctx.fillStyle = `rgba(160,190,240,${tw * 0.35})`
    ctx.fillRect(dx, dy, 1.4, 1.4)
  }
  const focus = view.focusFloor ? PL_FLOOR_MAP[view.focusFloor] : null

  for (let i = 0; i < PL_FLOORS.length; i += 1) {
    const fl = PL_FLOORS[i]
    const col = fl.color.join(',')
    const fy = padTop + i * bandH
    const top = fy + 5
    const hgt = bandH - 12
    const dim = focus && focus.id !== fl.id
    ctx.save()
    ctx.globalAlpha = dim ? 0.42 : 1

    // 顶面 + 右侧面（2.5D 挤出）
    ctx.beginPath()
    ctx.moveTo(left, top)
    ctx.lineTo(left + depth, top - depth * 0.56)
    ctx.lineTo(left + roomW + depth, top - depth * 0.56)
    ctx.lineTo(left + roomW, top)
    ctx.closePath()
    ctx.fillStyle = `rgba(${col},0.16)`
    ctx.fill()
    ctx.strokeStyle = `rgba(${col},0.42)`
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(left + roomW, top)
    ctx.lineTo(left + roomW + depth, top - depth * 0.56)
    ctx.lineTo(left + roomW + depth, top - depth * 0.56 + hgt)
    ctx.lineTo(left + roomW, top + hgt)
    ctx.closePath()
    ctx.fillStyle = `rgba(${col},0.09)`
    ctx.fill()
    ctx.stroke()

    // 室内正面
    const grad = ctx.createLinearGradient(0, top, 0, top + hgt)
    grad.addColorStop(0, `rgba(${col},0.15)`)
    grad.addColorStop(1, `rgba(${col},0.045)`)
    plRoundRect(ctx, left, top, roomW, hgt, 8)
    ctx.fillStyle = '#08101e'
    ctx.fill()
    ctx.fillStyle = grad
    ctx.fill()
    ctx.strokeStyle = `rgba(${col},${isHover('floor:' + fl.id) || (focus && focus.id === fl.id) ? 0.9 : 0.42})`
    ctx.lineWidth = focus && focus.id === fl.id ? 1.8 : 1
    ctx.stroke()

    // 层徽章（圆形 + 单字）
    const bx = left + 16
    const by = top + 17
    ctx.beginPath()
    ctx.arc(bx, by, 9, 0, Math.PI * 2)
    ctx.fillStyle = `rgba(${col},0.22)`
    ctx.fill()
    ctx.strokeStyle = `rgba(${col},0.9)`
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.fillStyle = `rgba(${col},0.98)`
    ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(fl.badge, bx, by + 0.5)
    ctx.textAlign = 'left'

    const list = stars.filter((s) => s.floor === fl.id)
    ctx.fillStyle = 'rgba(230,238,250,0.92)'
    ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif'
    ctx.fillText(fl.name, left + 32, by)
    const nameW = ctx.measureText(fl.name).width
    ctx.fillStyle = `rgba(${col},0.9)`
    ctx.font = '11px ui-monospace, monospace'
    ctx.fillText(String(list.length), left + 38 + nameW, by)
    ctx.fillStyle = 'rgba(160,180,210,0.5)'
    ctx.font = '10px ui-sans-serif, system-ui, sans-serif'
    const tipText = plShort(fl.tip, Math.max(6, Math.floor((roomW - 120) / 10)))
    ctx.fillText(tipText, left + 32 + nameW + 34, by)

    // 房间 = cluster 分栏
    const areaX = left + 8
    const areaW = roomW - 16
    const areaTop = top + 32
    const areaH = hgt - 40
    const buckets = new Map()
    for (const s of list) {
      const cid = s.cluster || 'misc'
      if (!buckets.has(cid)) buckets.set(cid, [])
      buckets.get(cid).push(s)
    }
    const rooms = [...buckets.entries()].sort((a, b) => b[1].length - a[1].length)
    const MAX_ROOMS = 4
    let shownRooms = rooms.slice(0, MAX_ROOMS)
    const rest = rooms.slice(MAX_ROOMS)
    if (rest.length) {
      const merged = rest.flatMap((r) => r[1])
      if (shownRooms.length < MAX_ROOMS) shownRooms.push(['__other__', merged])
      else shownRooms[MAX_ROOMS - 1] = ['__other__', [...shownRooms[MAX_ROOMS - 1][1], ...merged]]
    }
    if (!shownRooms.length) {
      ctx.fillStyle = 'rgba(150,170,200,0.45)'
      ctx.font = '11px ui-sans-serif, system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText(fl.id === 'basement' ? '储藏室空着' : '这一层还空着', left + roomW / 2, top + hgt / 2 + 8)
      ctx.textAlign = 'left'
    }
    const roomCount = Math.max(1, shownRooms.length)
    const colW = areaW / roomCount
    for (let c = 0; c < shownRooms.length; c += 1) {
      const [cid, items] = shownRooms[c]
      const cellX = areaX + c * colW
      if (c > 0) {
        ctx.beginPath()
        ctx.moveTo(cellX, areaTop - 4)
        ctx.lineTo(cellX, top + hgt - 7)
        ctx.strokeStyle = `rgba(${col},0.13)`
        ctx.lineWidth = 1
        ctx.stroke()
      }
      const g = groups.get(cid)
      const label = cid === '__other__' ? '其他' : ((g && g.label) || '杂项')
      ctx.fillStyle = `rgba(${col},0.78)`
      ctx.font = '10px ui-sans-serif, system-ui, sans-serif'
      ctx.textAlign = 'left'
      const maxChars = Math.max(2, Math.floor((colW - 8) / 10))
      ctx.fillText(plShort(label, maxChars), cellX + 4, areaTop - 1)

      const dotAreaX = cellX + 5
      const dotAreaW = colW - 10
      const dotAreaY = areaTop + 10
      const dotAreaH = Math.max(10, areaH - 12)
      const stepX = 17
      const stepY = 17
      const cols = Math.max(1, Math.floor(dotAreaW / stepX))
      const rows = Math.max(1, Math.floor(dotAreaH / stepY))
      const cap = Math.max(1, cols * rows)
      // 重要/热/可用者优先展示；翻不到的在列表兜底里看
      const sorted = items.slice().sort((a, b) => {
        const wa = (a.hot ? 4 : 0) + (a.promptEligible ? 2 : 0) + (a.archivedAt ? 0 : 1) + (Number(a.importance) || 0)
        const wb = (b.hot ? 4 : 0) + (b.promptEligible ? 2 : 0) + (b.archivedAt ? 0 : 1) + (Number(b.importance) || 0)
        return wb - wa || (b.at || 0) - (a.at || 0)
      })
      const drawItems = sorted.slice(0, cap)
      const usedRows = Math.ceil(drawItems.length / cols)
      const gridH = usedRows * stepY
      const offsetY = dotAreaY + Math.max(0, (dotAreaH - gridH) / 2) + stepY / 2 - 3
      for (let k = 0; k < drawItems.length; k += 1) {
        const s = drawItems[k]
        const rIdx = Math.floor(k / cols)
        const cIdx = k % cols
        const hx = plHash(s.id)
        const jx = ((hx % 7) - 3) * 0.8
        const jy = (((hx >>> 4) % 7) - 3) * 0.8
        const x = dotAreaX + (cIdx + 0.5) * (dotAreaW / cols) + jx
        const y = offsetY + rIdx * stepY + jy
        const imp = plClamp(Number(s.importance) || 0.5, 0, 1)
        const baseR = 2.1 + imp * 2.1
        const hot = Boolean(s.hot)
        const dead = Boolean(s.archivedAt || s.dormantAt)
        const cool = Boolean(s.cold)
        let alpha = 0.5 + 0.5 * plClamp(Number(s.brightness) || 0.3, 0, 1)
        if (cool) alpha *= 0.55
        if (dead) alpha *= 0.55
        const hovered = isHover(s.id)
        const selected = isSel(s.id)
        const pulse = hot && !view.red ? 0.5 + 0.5 * Math.sin(time * 0.003 + (hx % 100)) : 0
        if (hot) {
          const gr = ctx.createRadialGradient(x, y, 0, x, y, baseR * 3.6 + pulse * 2)
          gr.addColorStop(0, `rgba(${col},${0.34 + pulse * 0.18})`)
          gr.addColorStop(1, `rgba(${col},0)`)
          ctx.fillStyle = gr
          ctx.beginPath()
          ctx.arc(x, y, baseR * 3.6 + pulse * 2, 0, Math.PI * 2)
          ctx.fill()
        }
        ctx.beginPath()
        ctx.arc(x, y, baseR, 0, Math.PI * 2)
        if (dead) {
          ctx.strokeStyle = `rgba(${col},${alpha * 0.85})`
          ctx.lineWidth = 1
          ctx.stroke()
        } else {
          ctx.fillStyle = `rgba(${col},${alpha})`
          ctx.fill()
        }
        if (s.floor === 'basement') {
          // 底层雾化：每个点再盖一层雾，视觉上“隔着雾看”
          ctx.beginPath()
          ctx.arc(x, y, baseR + 2.4, 0, Math.PI * 2)
          ctx.fillStyle = `rgba(140,152,172,${0.16 + pulse * 0.06})`
          ctx.fill()
        }
        if (hovered || selected) {
          ctx.beginPath()
          ctx.arc(x, y, baseR + 4, 0, Math.PI * 2)
          ctx.strokeStyle = selected ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.6)'
          ctx.lineWidth = selected ? 1.8 : 1
          ctx.stroke()
        }
        hits.push({ id: s.id, x, y, r: 11, floor: s.floor })
      }
      if (items.length > drawItems.length) {
        ctx.fillStyle = 'rgba(160,180,210,0.62)'
        ctx.font = '10px ui-monospace, monospace'
        ctx.textAlign = 'right'
        ctx.fillText('+' + (items.length - drawItems.length) + ' 条', cellX + colW - 6, top + hgt - 7)
        ctx.textAlign = 'left'
      }
    }

    // 储藏室整体雾化 + 水印
    if (fl.id === 'basement') {
      const fog = ctx.createLinearGradient(0, top, 0, top + hgt)
      fog.addColorStop(0, 'rgba(120,130,150,0.14)')
      fog.addColorStop(0.5, 'rgba(120,130,150,0.05)')
      fog.addColorStop(1, 'rgba(120,130,150,0.2)')
      plRoundRect(ctx, left, top, roomW, hgt, 8)
      ctx.fillStyle = fog
      ctx.fill()
      ctx.save()
      plRoundRect(ctx, left, top, roomW, hgt, 8)
      ctx.clip()
      ctx.fillStyle = 'rgba(180,190,205,0.09)'
      ctx.font = '600 15px ui-sans-serif, system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const wm = '勿直接采用 · 需下潜复核'
      const stepX2 = 240
      const stepY2 = 64
      const tilt = -0.24
      for (let row = -1; row * stepY2 < hgt + stepY2; row += 1) {
        for (let colI = -1; colI * stepX2 < roomW + stepX2; colI += 1) {
          const wx = left + (row % 2 ? stepX2 / 2 : 0) + colI * stepX2 + (view.red ? 0 : Math.sin(time * 0.0006 + row) * 10)
          const wy = top + row * stepY2 + 22
          ctx.save()
          ctx.translate(wx, wy)
          ctx.rotate(tilt)
          ctx.fillText(wm, 0, 0)
          ctx.restore()
        }
      }
      ctx.restore()
      // 门禁：这一层默认不向提示词开放
      ctx.fillStyle = 'rgba(200,210,225,0.72)'
      ctx.font = '10px ui-sans-serif, system-ui, sans-serif'
      ctx.textAlign = 'right'
      ctx.fillText('默认不可见 · 点击需下潜确认', left + roomW - 12, top + 17)
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
    }
    ctx.restore()

    // 殿堂穹顶（画在殿堂层上方）
    if (fl.id === 'anchor') {
      const domeBase = top - depth * 0.56
      const cxD = left + roomW * 0.5
      ctx.save()
      ctx.globalAlpha = dim ? 0.42 : 1
      const dg = ctx.createLinearGradient(0, domeBase - 30, 0, domeBase)
      dg.addColorStop(0, 'rgba(255,209,102,0.22)')
      dg.addColorStop(1, 'rgba(255,209,102,0.03)')
      ctx.beginPath()
      ctx.ellipse(cxD, domeBase, roomW * 0.26, 28, 0, Math.PI, Math.PI * 2)
      ctx.closePath()
      ctx.fillStyle = dg
      ctx.fill()
      ctx.strokeStyle = 'rgba(255,209,102,0.55)'
      ctx.lineWidth = 1.2
      ctx.stroke()
      // 穹顶星点
      for (let k = 0; k < 7; k += 1) {
        const ang = Math.PI + (k + 0.5) / 7 * Math.PI
        const px = cxD + Math.cos(ang) * roomW * 0.22
        const py = domeBase + Math.sin(ang) * 20
        const tw = view.red ? 0.7 : 0.45 + 0.5 * Math.abs(Math.sin(time * 0.002 + k))
        ctx.fillStyle = `rgba(255,225,150,${tw})`
        ctx.beginPath()
        ctx.arc(px, py, 1.6, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.restore()
    }
  }

  // 地基阴影
  const baseY = padTop + 4 * bandH - 4
  const sg = ctx.createLinearGradient(0, baseY, 0, baseY + 14)
  sg.addColorStop(0, 'rgba(0,0,0,0.35)')
  sg.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = sg
  ctx.fillRect(left - 10, baseY, roomW + depth + 20, 14)

  // 门厅：贴在建筑右侧、客厅层高度的小门廊
  const foyerX = left + roomW + depth + 12
  const foyerW = Math.min(126, W - foyerX - 6)
  if (foyerW >= 66) {
    const floorIdx = 2
    const fy0 = padTop + floorIdx * bandH + 16
    const fh0 = bandH - 34
    const fcol = '255, 180, 120'
    const fHover = isHover('__foyer__')
    plRoundRect(ctx, foyerX, fy0, foyerW, fh0, 8)
    const fg = ctx.createLinearGradient(0, fy0, 0, fy0 + fh0)
    fg.addColorStop(0, 'rgba(255,180,120,0.14)')
    fg.addColorStop(1, 'rgba(255,180,120,0.04)')
    ctx.fillStyle = '#08101e'
    ctx.fill()
    ctx.fillStyle = fg
    ctx.fill()
    ctx.strokeStyle = `rgba(${fcol},${fHover ? 0.9 : 0.4})`
    ctx.lineWidth = 1
    ctx.stroke()
    // 门
    const dx = foyerX + foyerW / 2
    const doorW = 20
    const doorH = Math.min(30, fh0 - 26)
    const dy0 = fy0 + fh0 - 16 - doorH
    ctx.beginPath()
    ctx.moveTo(dx - doorW / 2, dy0 + doorH)
    ctx.lineTo(dx - doorW / 2, dy0 + doorW / 2)
    ctx.arc(dx, dy0 + doorW / 2, doorW / 2, Math.PI, 0)
    ctx.lineTo(dx + doorW / 2, dy0 + doorH)
    ctx.closePath()
    ctx.fillStyle = `rgba(${fcol},${fHover ? 0.5 : 0.28})`
    ctx.fill()
    ctx.strokeStyle = `rgba(${fcol},0.8)`
    ctx.stroke()
    ctx.fillStyle = 'rgba(230,238,250,0.9)'
    ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('门厅', dx, fy0 + 14)
    ctx.fillStyle = 'rgba(255,190,140,0.72)'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('待审 ' + String(data.inboxCount || 0), dx, fy0 + 28)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    hits.push({ id: '__foyer__', rect: { x: foyerX, y: fy0, w: foyerW, h: fh0 } })
  }

  // 悬停提示条
  if (view.hoverId && view.hoverId !== '__foyer__' && view.hoverPos) {
    const s = byId.get(view.hoverId)
    if (s) {
      const label = plShort(s.text, 30)
      ctx.font = '11px ui-sans-serif, system-ui, sans-serif'
      const tw = ctx.measureText(label).width
      let lx = view.hoverPos.x + 12
      let ly = view.hoverPos.y - 12
      if (lx + tw + 12 > W) lx = view.hoverPos.x - tw - 16
      if (ly < 14) ly = view.hoverPos.y + 18
      ctx.fillStyle = 'rgba(8,14,24,0.94)'
      plRoundRect(ctx, lx - 6, ly - 10, tw + 12, 20, 5)
      ctx.fill()
      ctx.strokeStyle = 'rgba(160,190,230,0.25)'
      ctx.stroke()
      ctx.fillStyle = 'rgba(235,242,252,0.96)'
      ctx.fillText(label, lx, ly + 4)
    }
  }
}

function PalaceView({ api, toast }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState('palace')
  const [selId, setSelId] = useState('')
  const [hoverId, setHoverId] = useState('')
  const [focusFloor, setFocusFloor] = useState('')
  const [diveAsk, setDiveAsk] = useState('')
  const [dived, setDived] = useState(false)
  const [reduced, setReduced] = useState(false)
  const [lastUndo, setLastUndo] = useState(null)
  const [acting, setActing] = useState('')
  const [diveQ, setDiveQ] = useState('')
  const [diveRes, setDiveRes] = useState(null)
  const [diveBusy, setDiveBusy] = useState(false)

  const wrapRef = useRef(null)
  const canvasRef = useRef(null)
  const hitsRef = useRef([])
  const hoverPosRef = useRef(null)
  const viewRef = useRef({ hoverId: '', selId: '', focusFloor: '', hoverPos: null, red: false })

  viewRef.current.hoverId = hoverId
  viewRef.current.selId = selId
  viewRef.current.focusFloor = focusFloor
  viewRef.current.red = reduced

  const load = useCallback(async () => {
    setBusy(true)
    setErr('')
    try {
      const r = await api.getGraph()
      if (!r.ok) { setErr(r.message || '宫殿加载失败'); toast(r.message || '宫殿加载失败', 'err'); return }
      setData(r)
    } catch (e) {
      setErr(e.message || String(e))
      toast('加载失败：' + e.message, 'err')
    } finally {
      setBusy(false)
    }
  }, [api, toast])

  useEffect(() => { load() }, [load])

  // 尊重系统「减少动效」设置：不跑脉冲/漂移，只画静态帧
  useEffect(() => {
    let mq = null
    try { mq = window.matchMedia('(prefers-reduced-motion: reduce)') } catch (e) { mq = null }
    if (!mq) return undefined
    const apply = () => setReduced(Boolean(mq.matches))
    apply()
    if (mq.addEventListener) mq.addEventListener('change', apply)
    else if (mq.addListener) mq.addListener(apply)
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', apply)
      else if (mq.removeListener) mq.removeListener(apply)
    }
  }, [])

  // ---- 画布绘制 ----
  useEffect(() => {
    if (mode !== 'palace' || !data) return undefined
    const canvas = canvasRef.current
    const wrap = wrapRef.current
    if (!canvas || !wrap) return undefined
    let raf = 0
    let stop = false
    let lastSignature = ''
    const draw = (ts) => {
      if (stop) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const W = wrap.clientWidth || 640
      const H = Math.max(380, wrap.clientHeight || 500)
      if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
        canvas.width = Math.round(W * dpr)
        canvas.height = Math.round(H * dpr)
        canvas.style.width = W + 'px'
        canvas.style.height = H + 'px'
      }
      const ctx = canvas.getContext('2d')
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const v = viewRef.current
      const signature = [v.hoverId, v.selId, v.focusFloor, v.red ? 'r' : 'm', W, H].join('|')
      // 减少动效：状态没变就不重画
      if (v.red && signature === lastSignature) {
        raf = requestAnimationFrame(draw)
        return
      }
      lastSignature = signature
      const hits = []
      try {
        plDraw(ctx, { W, H, data, view: v, time: v.red ? 0 : ts || 0, hits })
        hitsRef.current = hits
      } catch (e) {
        // 不让一帧异常把整个面板打崩
        setErr('绘制异常：' + (e && e.message ? e.message : String(e)))
      }
      raf = requestAnimationFrame(draw)
    }
    raf = requestAnimationFrame(draw)
    return () => { stop = true; cancelAnimationFrame(raf) }
  }, [data, mode])

  // ---- 交互 ----
  const pick = (e) => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    let best = null
    let bestD = 15
    for (const hit of hitsRef.current) {
      if (hit.rect) {
        if (x >= hit.rect.x && x <= hit.rect.x + hit.rect.w && y >= hit.rect.y && y <= hit.rect.y + hit.rect.h) return hit
        continue
      }
      if (hit.id === '__foyer__') continue
      const d = Math.hypot(hit.x - x, hit.y - y)
      if (d < bestD) { bestD = d; best = hit }
    }
    return best
  }

  const onMove = (e) => {
    const hit = pick(e)
    // 展品点悬停优先于门厅
    let id = ''
    if (hit) id = hit.rect ? '__foyer__' : hit.id
    if (id !== hoverId) setHoverId(id)
    const rect = canvasRef.current?.getBoundingClientRect()
    hoverPosRef.current = rect && hit && !hit.rect ? { x: hit.x, y: hit.y } : null
    viewRef.current.hoverPos = hoverPosRef.current
  }

  const onLeave = () => {
    setHoverId('')
    hoverPosRef.current = null
    viewRef.current.hoverPos = null
  }

  const onClick = (e) => {
    const hit = pick(e)
    if (!hit) { setSelId(''); setDiveAsk(''); return }
    if (hit.rect) { setSelId('__foyer__'); setDiveAsk(''); return }
    if (hit.id === '__foyer__') { setSelId('__foyer__'); setDiveAsk(''); return }
    const item = starsById(hit.id)
    if (item && item.floor === 'basement' && !dived) { setDiveAsk(hit.id); return }
    setSelId(hit.id)
    setDiveAsk('')
  }

  // ---- 数据派生 ----
  const stars = data?.stars || []
  const starsMap = useMemo(() => new Map(stars.map((s) => [s.id, s])), [stars])
  const starsById = (id) => starsMap.get(id)
  const groupLabel = useMemo(() => {
    const m = new Map(((data?.layout && data.layout.groups) || []).map((g) => [g.id, g.label]))
    return (s) => m.get(s.cluster) || ''
  }, [data])

  const byFloor = useMemo(() => {
    const m = { anchor: [], knowledge: [], contextual: [], basement: [] }
    for (const s of stars) {
      const fl = PL_FLOOR_MAP[s.floor] ? s.floor : 'basement'
      m[fl].push(s)
    }
    for (const fl of Object.keys(m)) {
      m[fl].sort((a, b) => {
        const wa = (a.hot ? 4 : 0) + (a.promptEligible ? 2 : 0) + (a.archivedAt ? 0 : 1) + (Number(a.importance) || 0)
        const wb = (b.hot ? 4 : 0) + (b.promptEligible ? 2 : 0) + (b.archivedAt ? 0 : 1) + (Number(b.importance) || 0)
        return wb - wa || (b.at || 0) - (a.at || 0)
      })
    }
    return m
  }, [stars])

  const onPick = (id) => {
    const item = starsMap.get(id)
    if (!item) return
    if (item.floor === 'basement' && !dived) { setDiveAsk(id); return }
    setSelId(id)
    setDiveAsk('')
  }

  const confirmDive = () => {
    if (!diveAsk) return
    setDived(true)
    setSelId(diveAsk)
    setDiveAsk('')
    toast('已下潜查看储藏室条目（仍不会默认进入提示词）', 'ok')
  }

  const markUsed = async (item) => {
    const opId = 'palace-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10)
    const r = await api.mutate('/usage', { id: item.id, kind: 'used', source: 'palace', opId })
    toast(r.message || (r.ok ? '已标记采用' : '标记失败'), r.ok ? 'ok' : 'err')
    if (r.ok) load()
  }

  const doState = async (item, action, label) => {
    setActing(action)
    try {
      const r = await api.mutate('/library/state', { id: item.id, action })
      toast(r.message || (r.ok ? `已${label}` : `${label}失败`), r.ok ? 'ok' : 'err')
      if (r.ok) {
        if (r.auditId) setLastUndo({ auditId: r.auditId, label })
        if (action === 'outdated') setSelId('')
        await load()
      }
    } catch (e) {
      toast(`${label}失败：${e.message || e}`, 'err')
    } finally {
      setActing('')
    }
  }

  const doFloor = async (item, floor, label) => {
    setActing(floor)
    try {
      const patch = floor === 'anchor' && !item.pinned ? { floor, pinned: true } : { floor }
      const r = await api.mutate('/library/update', { id: item.id, patch })
      toast(r.ok ? `已${label}` : (r.message || `${label}失败`), r.ok ? 'ok' : 'err')
      if (r.ok) {
        if (r.auditId) setLastUndo({ auditId: r.auditId, label })
        if (floor === 'basement') setSelId('')
        await load()
      }
    } catch (e) {
      toast(`${label}失败：${e.message || e}`, 'err')
    } finally {
      setActing('')
    }
  }

  const undoLast = async () => {
    if (!lastUndo) return
    setActing('undo')
    try {
      const r = await api.mutate('/audit/undo', { auditId: lastUndo.auditId })
      toast(r.message || (r.ok ? '已撤销' : '撤销失败'), r.ok ? 'ok' : 'err')
      if (r.ok) { setLastUndo(null); await load() }
    } catch (e) {
      toast('撤销失败：' + (e.message || e), 'err')
    } finally {
      setActing('')
    }
  }

  const runDiveSearch = async () => {
    const kw = diveQ.trim()
    if (!kw) { setDiveRes(null); return }
    setDiveBusy(true)
    try {
      const r = await get('/library?size=20&floor=basement&q=' + encodeURIComponent(kw))
      if (!r.ok) { toast(r.message || '下潜搜索失败', 'err'); setDiveRes([]) }
      else setDiveRes(r.list || [])
    } catch (e) {
      toast('下潜搜索失败：' + (e.message || e), 'err')
      setDiveRes([])
    } finally {
      setDiveBusy(false)
    }
  }

  const counts = data?.stats?.byFloor || {}
  const total = stars.length
  const sel = selId === '__foyer__' ? null : starsMap.get(selId) || null
  const askItem = diveAsk ? starsMap.get(diveAsk) : null
  const selIdx = sel ? plFloorIdx(sel.floor) : -1
  // 从储藏室往上提时直接进书房（客厅需要当前会话/项目 + 有效期，手动提上去也没法生效）
  const liftTarget = sel && selIdx > 0 ? PL_FLOORS[selIdx === PL_FLOORS.length - 1 ? 1 : selIdx - 1] : null
  const sinkTarget = sel && selIdx < PL_FLOORS.length - 1 ? PL_FLOORS[selIdx + 1] : null

  // 撤销条：只保留本次打开宫殿后的「上一次可撤销操作」
  const undoStrip = lastUndo ? h('div', { className: 'pl-undo' },
    h('span', null, `已${lastUndo.label}（这次操作可撤销，恢复操作前状态）`),
    h('button', { type: 'button', className: 'ms-btn sm', disabled: acting !== '', onClick: undoLast }, acting === 'undo' ? '撤销中…' : '撤销')) : null

  // 下潜搜索：只在储藏室里搜，明示低可信
  const diveSearch = h('div', { className: 'pl-divesearch' },
    h('div', { className: 'pl-diverow' },
      h('input', {
        className: 'pl-diveinput',
        placeholder: '下潜搜索：输入关键词，只在储藏室里找线索…',
        value: diveQ,
        onChange: (e) => setDiveQ(e.target.value),
        onKeyDown: (e) => { if (e.key === 'Enter') runDiveSearch() },
      }),
      h('button', { type: 'button', className: 'ms-btn sm', disabled: diveBusy, onClick: runDiveSearch }, diveBusy ? '搜索中…' : '搜索储藏室')),
    h('p', { className: 'pl-tip pl-warn' }, '底层·仅供参考，不保证相关：这些条目不参与默认召回、不进提示词，只是帮你从储藏室里翻线索。'),
    diveRes ? (diveRes.length
      ? h('div', { className: 'pl-evidence' }, diveRes.map((it) => h('button', {
        key: it.id,
        type: 'button',
        className: 'pl-item foggy' + (selId === it.id ? ' on' : ''),
        onClick: () => { setDived(true); setSelId(it.id); setDiveAsk('') },
      },
      h('span', { className: 'pl-itemtext' }, it.text),
      h('span', { className: 'pl-itemmeta' }, `${plFmt(it.at)} · 储藏室`))))
      : h('div', { className: 'ab-muted ab-small' }, '储藏室里没有匹配的条目。')) : null)

  // ---- 详情抽屉 ----
  const drawer = diveAsk ? h('div', { className: 'pl-drawer pl-dive' },
      h('div', { className: 'pl-drawer-head' },
        h('span', { className: 'pl-floorchip basement' }, '藏'),
        h('b', null, '下潜确认'),
        h('span', { className: 'ms-grow' }),
        h('button', { type: 'button', className: 'ms-btn sm', onClick: () => setDiveAsk('') }, '算了')),
      h('p', { className: 'pl-tip pl-warn' }, '这条在储藏室：未复核、可能过期、低值或被推翻的记忆永不默认进入提示词，只能下潜检索。确定要下潜查看吗？'),
      askItem ? h('div', { className: 'pl-seltext' }, askItem.text) : null,
      h('div', { className: 'pl-drawer-ops' },
        h('button', { type: 'button', className: 'ms-btn primary sm', onClick: confirmDive }, '确认下潜查看')))
    : selId === '__foyer__' ? h('div', { className: 'pl-drawer' },
      h('div', { className: 'pl-drawer-head' },
        h('span', { className: 'pl-floorchip foyer' }, '门'),
        h('b', null, '门厅'),
        h('span', { className: 'ms-grow' }),
        h('button', { type: 'button', className: 'ms-btn sm', onClick: () => setSelId('') }, '关闭')),
      h('p', { className: 'pl-tip' }, '这里是入口：新记忆按来源落到不同楼层。'),
      h('div', { className: 'pl-kv' }, h('span', null, '收件箱待审'), h('b', null, String(data?.inboxCount || 0))),
      h('div', { className: 'pl-kv' }, h('span', null, '殿堂（常驻）'), h('b', null, String(counts.anchor || 0))),
      h('div', { className: 'pl-kv' }, h('span', null, '书房（按需召回）'), h('b', null, String(counts.knowledge || 0))),
      h('div', { className: 'pl-kv' }, h('span', null, '客厅（当前情境）'), h('b', null, String(counts.contextual || 0))),
      h('div', { className: 'pl-kv' }, h('span', null, '储藏室（需下潜）'), h('b', null, String(counts.basement || 0))),
      h('p', { className: 'pl-tip' }, '门厅本身不存记忆；它只是入口的示意。'))
    : sel ? h('div', { className: 'pl-drawer' },
        h('div', { className: 'pl-drawer-head' },
          h('span', { className: 'pl-floorchip ' + sel.floor }, (PL_FLOOR_MAP[sel.floor] || PL_FLOOR_MAP.basement).badge),
          h('b', null, (PL_FLOOR_MAP[sel.floor] || PL_FLOOR_MAP.basement).name),
          h('span', { className: 'ms-grow' }),
          h('button', { type: 'button', className: 'ms-btn sm', onClick: () => setSelId('') }, '关闭')),
        h('div', { className: 'pl-seltext' }, sel.text),
        h('div', { className: 'pl-meta' },
          sel.region ? h('span', { className: 'ms-chip' }, PL_REGION_LABEL[sel.region] || sel.region) : null,
          h('span', { className: 'ms-chip' }, '重要度 ' + Number(sel.importance || 0).toFixed(2)),
          h('span', { className: 'ms-chip' }, 'L' + (sel.secrecy || 0)),
          sel.pinned ? h('span', { className: 'ms-chip' }, '📌 置顶') : null,
          sel.hot ? h('span', { className: 'ms-chip hot' }, '🔥 热层') : null,
          sel.cold ? h('span', { className: 'ms-chip warn' }, '冷却中') : null,
          sel.promptEligible ? h('span', { className: 'ms-chip ok' }, '可进入提示词') : h('span', { className: 'ms-chip dead' }, '默认不进提示词'),
          sel.archivedAt ? h('span', { className: 'ms-chip dead' }, '已归档') : null,
          sel.invalidAt ? h('span', { className: 'ms-chip warn' }, '当时') : null,
          sel.dormantAt ? h('span', { className: 'ms-chip dead' }, '休眠') : null),
        h('div', { className: 'ab-muted ab-small' }, `${(PL_FLOOR_MAP[sel.floor] || PL_FLOOR_MAP.basement).tip}`),
        groupLabel(sel) ? h('div', { className: 'pl-kv' }, h('span', null, '房间（cluster）'), h('b', null, groupLabel(sel))) : null,
        (sel.tags || []).length ? h('div', { className: 'pl-tags' }, (sel.tags || []).map((t) => h('span', { key: t, className: 'ms-tag' }, t))) : null,
        h('div', { className: 'pl-kv' }, h('span', null, '写入时间'), h('b', null, plFmt(sel.at))),
        sel.lastAdoptedAt ? h('div', { className: 'pl-kv' }, h('span', null, '最近采用'), h('b', null, `${plFmt(sel.lastAdoptedAt)}（累计 ${sel.adoptionCount || 0}）`)) : null,
        h('div', { className: 'ab-section-title' }, `来源对话（${(sel.evidence || []).length}）`),
        (sel.evidence || []).length
          ? h('div', { className: 'pl-evidence' }, (sel.evidence || []).slice(-8).map((e, i) => h('div', { key: i, className: 'pl-ev' },
              h('div', { className: 'pl-evmeta' }, `[${e.kind || '来源'}${e.at ? ' ' + plFmt(e.at) : ''}]${e.sessionId ? ' 会话 ' + String(e.sessionId).slice(0, 16) : ''}${e.turnSeq != null ? ' · 第 ' + e.turnSeq + ' 轮' : ''}`),
              h('div', { className: 'pl-evtext' }, e.excerpt || '（无摘录）'))))
          : h('div', { className: 'ab-muted ab-small' }, '没有记录到来源对话摘录（手写或系统写入）'),
        h('div', { className: 'pl-drawer-ops' },
          sel.archivedAt ? null : h('button', { type: 'button', className: 'ms-btn primary sm', onClick: () => markUsed(sel) }, '用到了'),
          liftTarget ? h('button', { type: 'button', className: 'ms-btn sm', disabled: acting !== '', onClick: () => doFloor(sel, liftTarget.id, '提升到' + liftTarget.name) }, '提升一层') : null,
          sinkTarget ? h('button', { type: 'button', className: 'ms-btn sm', disabled: acting !== '', onClick: () => doFloor(sel, sinkTarget.id, '降低到' + sinkTarget.name) }, '降低一层') : null,
          sel.floor !== 'anchor' ? h('button', { type: 'button', className: 'ms-btn sm', disabled: acting !== '', onClick: () => doFloor(sel, 'anchor', '固定到殿堂') }, '固定顶层') : null,
          sel.floor !== 'basement' ? h('button', { type: 'button', className: 'ms-btn sm', disabled: acting !== '', onClick: () => doFloor(sel, 'basement', '沉到底层储藏室') }, '沉到底层') : null,
          (sel.floor === 'basement' || sel.floor === 'contextual') && sel.reviewStatus !== 'accepted'
            ? h('button', { type: 'button', className: 'ms-btn sm', disabled: acting !== '', onClick: () => doState(sel, 'confirm', '确认写回书房') }, '写回确认')
            : null,
          !sel.invalidAt && !sel.archivedAt && sel.region !== 'outdated'
            ? h('button', { type: 'button', className: 'ms-btn sm', disabled: acting !== '', onClick: () => doState(sel, 'outdated', '标记失效') }, '标记失效')
            : null,
          h('button', { type: 'button', className: 'ms-btn sm', onClick: () => setSelId('') }, '关闭')))
    : null

  // ---- 列表兜底 ----
  const listMode = h('div', { className: 'pl-list' }, PL_FLOORS.map((fl) => h('div', { key: fl.id, className: 'pl-listsec' },
    h('div', { className: 'pl-listhead' },
      h('span', { className: 'pl-floorchip ' + fl.id }, fl.badge),
      h('b', null, fl.name),
      h('span', { className: 'ab-muted ab-small' }, `${(byFloor[fl.id] || []).length} 条 · ${fl.tip}`)),
    h('div', { className: 'pl-grid' }, (byFloor[fl.id] || []).map((s) => h('button', {
      key: s.id,
      type: 'button',
      className: 'pl-item' + (selId === s.id ? ' on' : '') + (fl.id === 'basement' ? ' foggy' : ''),
      title: s.text,
      onClick: () => onPick(s.id),
    },
      h('span', { className: 'pl-itemtext' }, s.text),
      h('span', { className: 'pl-itemmeta' },
        s.hot ? h('i', { className: 'pl-dot hot' }) : null,
        s.cold ? h('i', { className: 'pl-dot cool' }) : null,
        `${PL_REGION_LABEL[s.region] || s.region || '知识'} · ${plFmt(s.at)}`)))),
    !(byFloor[fl.id] || []).length ? h('div', { className: 'ab-empty' }, h('div', { className: 'big' }, '🌫'), '这一层是空的') : null)))

  return h('div', { className: 'pl-wrap' },
    h('div', { className: 'pl-bar' },
      h('span', { className: 'pl-title' }, '记忆宫殿'),
      h('span', { className: 'pl-hint' }, busy ? '正在读…' : `${total} 条 · 殿堂 ${counts.anchor || 0} · 书房 ${counts.knowledge || 0} · 客厅 ${counts.contextual || 0} · 储藏室 ${counts.basement || 0}`),
      h('span', { className: 'ms-grow' }),
      h('button', { type: 'button', className: 'ms-btn sm' + (mode === 'palace' ? ' primary' : ''), onClick: () => setMode('palace') }, '剖面'),
      h('button', { type: 'button', className: 'ms-btn sm' + (mode === 'list' ? ' primary' : ''), onClick: () => setMode('list') }, '列表'),
      h('button', { type: 'button', className: 'ms-btn sm', onClick: load }, busy ? '刷新中…' : '刷新')),
    h('div', { className: 'pl-chips' }, PL_FLOORS.map((fl) => h('button', {
      key: fl.id,
      type: 'button',
      className: 'pl-chip ' + fl.id + (focusFloor === fl.id ? ' on' : ''),
      title: fl.tip + '（点击高亮/取消）',
      onClick: () => setFocusFloor(focusFloor === fl.id ? '' : fl.id),
    }, h('span', { className: 'pl-chipbadge' }, fl.badge), fl.name, h('b', null, String(counts[fl.id] || 0))))),
    undoStrip,
    (focusFloor === 'basement' || dived) ? diveSearch : null,
    h('div', { className: 'pl-body' },
      h('div', { className: 'pl-stage' },
        mode === 'palace'
          ? h('div', {
            className: 'pl-canvas' + (hoverId && hoverId !== '__foyer__' ? ' pointhover' : '') + (hoverId === '__foyer__' ? ' pointclick' : ''),
            ref: wrapRef,
            onMouseMove: onMove,
            onMouseLeave: onLeave,
            onClick,
          }, h('canvas', { ref: canvasRef }))
          : listMode,
        err ? h('div', { className: 'pl-err' }, err) : null,
        mode === 'palace' ? h('div', { className: 'ab-muted ab-small pl-foot' },
          '殿堂在最上层、书房居中、客厅贴地、储藏室在地下。圆点越大越重要，金色光晕=七日热层；储藏室整体雾化需下潜确认。列表模式看全部条目。') : null),
      drawer),
    reduced ? h('div', { className: 'ab-muted ab-small pl-foot' }, '已按系统偏好减少动效：关闭脉冲与漂移，只做静态重绘。') : null)
}
