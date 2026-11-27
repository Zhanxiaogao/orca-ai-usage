(function () {
  var api = window.orca
  var I = window.UsageIcons
  var $ = function (s) { return document.querySelector(s) }
  var HOUR = 3600000, DAY = 86400000
  var SOURCES = [
    { id: 'claude', name: 'Claude Code', color: '#ff8b6b', path: '~/.claude/projects/**/*.jsonl' },
    { id: 'codex', name: 'Codex', color: '#34d399', path: '~/.codex/sessions/**/*.jsonl (+Orca codex home)' },
    { id: 'antigravity', name: 'Antigravity', color: '#38bdf8', path: '~/.gemini/antigravity-cli/brain/*/…/transcript_full.jsonl' },
    { id: 'gemini', name: 'Gemini CLI', color: '#bd93f9', path: '~/.gemini/tmp/*/chats/*.json' }
  ]
  var SRC = {}
  SOURCES.forEach(function (s) { SRC[s.id] = s })
  var PALETTE = ['#bd93f9', '#ff79c6', '#38bdf8', '#34d399', '#ffb86c', '#818cf8', '#f472b6', '#2dd4bf', '#facc15', '#fb7185', '#a78bfa', '#60a5fa']

  var S = {
    range: 'today', from: null, to: null,
    sources: new Set(SOURCES.map(function (s) { return s.id })),
    models: new Set(),
    onlyCurrentWs: false, activeWs: null, lastWsSig: '',
    metric: 'tokens', groupBy: 'model', tab: 'model', view: 'overview',
    defaultView: 'overview', viewBooted: false, hashView: false,
    refreshSec: 60, currency: 'USD', usdToCny: 7.2, statusBar: 'both',
    contextWarnK: 400, contextDangerK: 500,
    enabled: new Set(SOURCES.map(function (s) { return s.id })),
    customPrices: {},
    liveLimit: 60, liveOnlyAnom: false,
    autoWide: false, forceWide: false,
    data: null, modelOpts: [], cfgSnap: null,
    updatedAt: Date.now(), nextRefreshAt: 0, busy: false
  }

  function detectInitialTheme() {
    var html = document.documentElement
    if (html.classList.contains('dark') || html.classList.contains('light')) return
    var bg = getComputedStyle(document.body).getPropertyValue('--orca-background').trim()
    if (bg && /^#[0-9a-f]{6}$/i.test(bg)) {
      var n = parseInt(bg.slice(1), 16)
      var lum = (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255
      html.classList.toggle('dark', lum < 0.5)
    } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      html.classList.add('dark')
    }
  }
  detectInitialTheme()

  $('#brandMark').innerHTML = I.ui('logo')
  $('#refBtn').innerHTML = I.ui('refresh')
  $('#wideBtn').innerHTML = I.ui('expand')
  $('#gear').innerHTML = I.ui('settings')
  $('#vtOverview').innerHTML = I.ui('overview') + '<span>概览</span>'
  $('#vtLive').innerHTML = I.ui('live') + '<span>实时明细</span>'
  $('#csv').innerHTML = I.ui('download') + '<span>导出 CSV</span>'
  $('#privNote').innerHTML = I.ui('shield') + '<span>仅读取本机日志 · 不上传</span>'

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }
  function colorForKey(k) {
    var h = 0, str = String(k || '')
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0
    return PALETTE[h % PALETTE.length]
  }
  function pad2(n) { return String(n).padStart(2, '0') }
  function sod(t) { var d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
  function fmtTok(n) {
    n = Number(n || 0)
    return n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(Math.round(n))
  }
  function fmtCost(c) {
    var v = S.currency === 'CNY' ? Number(c || 0) * S.usdToCny : Number(c || 0)
    var sym = S.currency === 'CNY' ? '¥' : '$'
    return sym + (v >= 1000 ? v.toFixed(0) : v >= 1 || v === 0 ? v.toFixed(2) : v.toFixed(3))
  }
  function fmtMetric(v) {
    if (S.metric === 'tokens') return fmtTok(v)
    if (S.metric === 'cost') return fmtCost(v)
    if (S.metric === 'speed') return Number(v) > 0 ? Math.round(Number(v)) + ' tok/s' : '—'
    return Math.round(Number(v || 0)).toLocaleString()
  }
  function fmtSec(ms) { return ms < 10000 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms / 1000) + 's' }
  function durCls(ms) { return !ms ? '' : ms >= 60000 ? 'vslow' : ms >= 10000 ? 'slow' : 'fast' }
  function fmtTime(t) { var d = new Date(t); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) }
  function fmtClock(t) { var d = new Date(t); return fmtTime(t) + ':' + pad2(d.getSeconds()) }
  function fmtDate(t) { var d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate() }
  function isoDate(t) { var d = new Date(t); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) }
  function toast(msg) {
    var t = $('#toast'); t.textContent = msg; t.classList.add('show')
    clearTimeout(toast._h); toast._h = setTimeout(function () { t.classList.remove('show') }, 1900)
  }
  function req(name, input) {
    if (!api || !api.plugin || !api.plugin.request) return Promise.reject(new Error('Orca bridge unavailable'))
    return api.plugin.request(name, input, { timeoutMs: 25000 })
  }
  window.__AI_USAGE = { S: S, SOURCES: SOURCES, SRC: SRC, I: I, esc: esc, colorForKey: colorForKey, sod: sod, fmtTok: fmtTok, fmtCost: fmtCost, fmtMetric: fmtMetric, fmtSec: fmtSec, durCls: durCls, fmtTime: fmtTime, fmtClock: fmtClock, fmtDate: fmtDate, isoDate: isoDate, toast: toast, req: req, HOUR: HOUR, DAY: DAY }
})()

;(function () {
  var U = window.__AI_USAGE
  var S = U.S, SOURCES = U.SOURCES, SRC = U.SRC, I = U.I, esc = U.esc
  var fmtTok = U.fmtTok, fmtCost = U.fmtCost, fmtSec = U.fmtSec
  var fmtTime = U.fmtTime, fmtDate = U.fmtDate
  var $ = function (s) { return document.querySelector(s) }

  function deltaHtml(cur, old) {
    if (!old) return '<span class="dl flat">—</span>'
    var d = ((cur - old) / old) * 100
    return '<span class="dl ' + (d >= 0 ? 'up' : 'down') + '" title="较上一周期同时段">' + (d >= 0 ? '↑' : '↓') + Math.abs(d).toFixed(0) + '%</span>'
  }

  function priceTagOf(priceInfo) {
    if (!priceInfo) return ['no', '未定价']
    if (priceInfo.source === 'custom') return ['cu', '自定义']
    if (priceInfo.source === 'third-party') return ['tp', '第三方 · ' + priceInfo.provider]
    return ['of', '官方 · ' + priceInfo.provider]
  }

  var PRESET_REF = [[0, '手动'], [10, '10s'], [30, '30s'], [60, '1m'], [300, '5m'], [900, '15m']]
  function fmtRefLabel(sec) {
    sec = Number(sec || 0)
    if (sec <= 0) return '手动'
    if (sec >= 3600 && sec % 3600 === 0) return (sec / 3600) + 'h'
    if (sec >= 60 && sec % 60 === 0) return (sec / 60) + 'm'
    return sec + 's'
  }
  function syncRefSelect() {
    var sel = $('#refSel')
    if (!sel) return
    var cur = Number(S.refreshSec || 0)
    var hasPreset = PRESET_REF.some(function (p) { return p[0] === cur })
    var opts = PRESET_REF.slice()
    if (!hasPreset && cur > 0) {
      opts.push([cur, fmtRefLabel(cur)])
      opts.sort(function (a, b) { return a[0] - b[0] })
    }
    sel.innerHTML = opts.map(function (o) {
      return '<option value="' + o[0] + '">' + o[1] + '</option>'
    }).join('') + '<option value="custom">自定义…</option>'
    sel.value = String(cur)
  }

  function renderHeader(a, b) {
    var setOn = function (sel, attr, val) {
      document.querySelectorAll(sel + ' button').forEach(function (el) {
        el.classList.toggle('on', el.dataset[attr] === val)
      })
    }
    setOn('#rangeSeg', 'r', S.range)
    setOn('#metricSeg', 'm', S.metric)
    setOn('#groupSeg', 'g', S.groupBy)
    setOn('#tabs', 't', S.tab)
    document.querySelectorAll('#viewTabs button').forEach(function (el) {
      el.classList.toggle('on', el.dataset.v === S.view)
    })
    syncRefSelect()

    var liveSrcs = SOURCES.filter(function (s) { return S.enabled.has(s.id) })
    var allSelected = liveSrcs.length > 0 && liveSrcs.every(function (s) { return S.sources.has(s.id) })
    $('#chips').innerHTML =
      '<button class="chip all-chip ' + (allSelected ? '' : 'off') + '" data-src="*">全部</button>' +
      SOURCES.map(function (s) {
        var cls = !S.enabled.has(s.id) ? 'dis' : S.sources.has(s.id) ? '' : 'off'
        return '<button class="chip ' + cls + '" style="--c:' + s.color + '" data-src="' + s.id + '">' +
          '<span class="cico">' + I.brand(s.id) + '</span><span>' + esc(s.name) + '</span></button>'
      }).join('')

    var end = Math.min(b, Date.now())
    $('#fsum').textContent = fmtDate(a) + ' ' + fmtTime(a) + ' – ' + fmtDate(end) + ' ' + fmtTime(end)

    var wsBtn = $('#wsBtn')
    var wsName = S.activeWs && S.activeWs.label ? S.activeWs.label : ''
    wsBtn.classList.toggle('on', Boolean(S.onlyCurrentWs))
    wsBtn.title = S.onlyCurrentWs
      ? '正在跟随当前工作树' + (wsName ? '：' + wsName : '') + '（点击恢复全部工作区）'
      : '点击仅统计当前聚焦的 Orca 工作树' + (wsName ? '（' + wsName + '）' : '')
    wsBtn.innerHTML = I.ui('branch') +
      '<span style="overflow:hidden;text-overflow:ellipsis">' + esc(S.onlyCurrentWs ? (wsName || '当前工作树') : '当前工作树') + '</span>'

    var n = S.models.size
    var firstM = n ? Array.from(S.models)[0] : ''
    var leadIcon = n === 1 ? I.vendorForModel(firstM) : I.ui('cpu')
    var labelTxt = n === 0 ? '全部模型' : n === 1 ? esc(firstM) : n + ' 个模型'
    $('#modelBtn').innerHTML = leadIcon + '<span style="overflow:hidden;text-overflow:ellipsis">' + labelTxt + '</span>' + I.ui('chevron', 'chev')
  }

  function renderOverview(d) {
    var s = d.summary, p = d.prevSummary, sp = d.speed
    var over200kN = Number(s.over200k || 0)
    var costSub = '缓存省 ' + fmtCost(s.saved) +
      (s.unpriced ? ' · ' + s.unpriced + ' 未定价' : '') +
      (over200kN ? ' · ' + over200kN + ' >200k' : '')
    var cards = [
      ['tokens', '#bd93f9', '总 Tokens', fmtTok(s.tokens), deltaHtml(s.tokens, p.tokens), '入 ' + fmtTok(s.input) + ' · 出 ' + fmtTok(s.output)],
      ['cost', '#34d399', '估算费用', fmtCost(s.cost), deltaHtml(s.cost, p.cost), costSub],
      ['requests', '#38bdf8', '请求数', s.requests.toLocaleString(), deltaHtml(s.requests, p.requests), s.sessions + ' 个会话'],
      ['cache', '#ff79c6', '缓存命中', (s.hitRate * 100).toFixed(1) + '%', deltaHtml(s.hitRate, p.hitRate), '读 ' + fmtTok(s.cached) + ' · 写 ' + fmtTok(s.cacheWrite)]
    ]
    $('#cards').innerHTML = cards.map(function (c) {
      var bg = 'color-mix(in srgb,' + c[1] + ' 16%,var(--well))'
      return '<div class="kc"><div class="kl"><span class="kl-left"><span class="kico" style="background:' + bg + ';color:' + c[1] + '">' + I.ui(c[0]) + '</span>' + c[2] + '</span>' + c[4] + '</div>' +
        '<div class="kv">' + esc(c[3]) + '</div><div class="ks" title="' + esc(c[5]) + '">' + esc(c[5]) + '</div></div>'
    }).join('')

    $('#speedStrip').innerHTML =
      '<div class="chd" style="margin-bottom:7px"><b class="sec-title">' + I.ui('gauge') + ' 生成速度</b><span class="grow"></span><span class="muted" title="P50 即中位数：将有效请求按速度排序后居于中间 50% 的速度，比平均值更不易受偶发慢请求干扰">中位数 (P50) · 本地时间戳 ≈</span></div>' +
      '<div class="sstrip">' +
      '<div class="scell"><small>速度</small><span>' + (sp.p50Speed != null ? Math.round(sp.p50Speed) + ' <em class="unit">tok/s</em>' : '—') + '</span></div>' +
      '<div class="scell"><small>首字</small><span>' + (sp.p50TtftMs != null ? '≈' + fmtSec(sp.p50TtftMs) : '—') + '</span></div>' +
      '<div class="scell"><small>耗时</small><span>' + (sp.p50DurMs != null ? '≈' + fmtSec(sp.p50DurMs) : '—') + '</span></div>' +
      '<div class="scell"><small>失败率</small><span>' + (sp.failRate != null ? (sp.failRate * 100).toFixed(1) + '%' : '—') + '</span></div>' +
      '</div>'
  }

  U.priceTagOf = priceTagOf
  U.fmtRefLabel = fmtRefLabel
  U.syncRefSelect = syncRefSelect
  U.renderHeader = renderHeader
  U.renderOverview = renderOverview
})()

;(function () {
  var U = window.__AI_USAGE
  var S = U.S, SRC = U.SRC, I = U.I, esc = U.esc, colorForKey = U.colorForKey
  var fmtTok = U.fmtTok, fmtCost = U.fmtCost, fmtMetric = U.fmtMetric, fmtSec = U.fmtSec
  var durCls = U.durCls, fmtClock = U.fmtClock, isoDate = U.isoDate, priceTagOf = U.priceTagOf
  var $ = function (s) { return document.querySelector(s) }

  function renderChartsAndBreakdown(d) {
    var tr = window.UsageChart.renderTrendSvg(d.trend, d.summary.requests > 0, fmtMetric)
    $('#chart').innerHTML = tr.svgHtml
    $('#legend').innerHTML = tr.legendHtml

    var rows = d.breakdown || []
    $('#bd').innerHTML = rows.length ? rows.map(function (g) {
      var col = S.tab === 'source' && SRC[g.key] ? SRC[g.key].color
        : (g.source && SRC[g.source] && S.tab === 'session' ? SRC[g.source].color : colorForKey(g.key))
      var icoHtml = S.tab === 'source' ? I.brand(g.key)
        : S.tab === 'model' ? I.vendorForModel(g.key)
          : S.tab === 'project' ? I.ui('folder') : I.ui('chat')
      var attr = S.tab === 'model' ? 'data-model="' + esc(g.key) + '"'
        : S.tab === 'source' ? 'data-src="' + esc(g.key) + '"' : ''
      var branchHtml = g.branch ? ' <span class="bpill">' + I.ui('branch') + esc(g.branch) + '</span>' : ''
      var jumpHtml = (S.tab === 'session' || S.tab === 'project')
        ? ' <button type="button" class="ws-btn" data-open-ws="1" data-cwd="' + esc(g.cwd || '') + '" data-proj="' + esc(g.project || '') + '" data-branch="' + esc(g.branch || '') + '" title="跳转到对应工作树" aria-label="跳转到对应工作树">' + I.ui('external') + '</button>'
        : ''
      var titleHtml = '<span>' + esc(g.name) + '</span>' + branchHtml + jumpHtml
      var subText = g.sub + (S.tab === 'project' ? ' · ' + fmtCost(g.cost) : '')
      return '<div class="row" ' + attr + '><span class="rico" style="--rc:' + col + '">' + icoHtml + '</span>' +
        '<div class="rc"><div class="rt"><span class="rn">' + titleHtml + '</span><span class="rv">' + esc(fmtMetric(g.value)) + '</span></div>' +
        '<div class="rbar"><i style="width:' + Math.min(100, g.pct).toFixed(1) + '%;background:' + col + '"></i></div>' +
        '<div class="rs"><span>' + esc(subText) + '</span><span class="num">' + (S.metric === 'speed' ? (g.cost ? fmtCost(g.cost) : '') : g.pct.toFixed(1) + '%') + '</span></div></div></div>'
    }).join('') : '<div class="empty">该时间段暂无用量记录</div>'

    $('#heat').innerHTML = window.UsageChart.renderHeatmapHtml(d.heatmap, fmtMetric, isoDate)
    $('#heatSum').textContent = (S.metric === 'speed' ? '中位 ' : '合计 ') + fmtMetric(d.heatmap ? d.heatmap.total : 0)
  }

  function renderLive(d) {
    var lv = d.live || { total: 0, anomCount: 0, rows: [], hasMore: false }
    var rows = lv.rows || []
    var hitStr = function (e) { return e.hitRate != null ? (e.hitRate * 100).toFixed(1) + '%' : '—' }
    var spStr = function (e) { return e.speed != null ? Math.round(e.speed) + ' tok/s' : '—' }
    var stStr = function (e) { return e.status === 'ok' ? '<span class="st"><i></i>成功</span>' : '<span class="st err"><i></i>' + esc(e.status) + '</span>' }
    var costHtml = function (e) {
      if (e.cost == null) return '<span class="muted">未定价</span>'
      var pt = priceTagOf(e.priceInfo)
      return '<span class="cost" title="' + esc(pt[1]) + '">' + esc(fmtCost(e.cost)) + '</span>'
    }
    var ttftStr = function (e) { return e.ttftMs ? '≈' + fmtSec(e.ttftMs) : '—' }
    var durStr = function (e) { return e.durMs ? '≈' + fmtSec(e.durMs) : '—' }
    var aTags = function (e) { return (e.anomalies || []).map(function (x) { return '<span class="atag">' + esc(x) + '</span>' }).join('') }

    var compact = rows.map(function (e) {
      var src = SRC[e.source] || { name: e.source, color: '#bd93f9' }
      var cls = 'lr' + (e.isNew ? ' new' : '') + (e.anomalies && e.anomalies.length ? ' anom' : '')
      return '<div class="' + cls + '" data-id="' + esc(e.id) + '">' +
        '<div class="l1"><b class="mono-t">' + fmtClock(e.ts) + '</b><span class="mini-b" style="--c:' + src.color + '">' + I.brand(e.source) + esc(src.name) + '</span><span class="lm">' + esc(e.model) + '</span>' + costHtml(e) + '</div>' +
        '<div class="l2"><span>↑' + fmtTok(e.input + e.cached + e.cacheWrite) + ' ↓' + fmtTok(e.output) + '</span><span>命中 ' + hitStr(e) + '</span><span class="grow"></span><span>首字 ' + ttftStr(e) + '</span><span class="' + durCls(e.durMs) + '">' + durStr(e) + '</span><span>' + spStr(e) + '</span>' + stStr(e) + '</div>' +
        (e.anomalies && e.anomalies.length ? '<div class="l2">' + aTags(e) + '</div>' : '') + '</div>'
    }).join('')

    var table = '<div class="table-wrap"><table class="lt"><thead><tr><th>时间</th><th>Agent</th><th>请求模型</th><th>项目 · 分支</th><th>实际模型</th><th>输入</th><th>输出</th><th>缓存命中</th><th>费用</th><th>首字</th><th>耗时</th><th>速度</th><th>状态</th></tr></thead><tbody>' +
      rows.map(function (e) {
        var src = SRC[e.source] || { name: e.source, color: '#bd93f9' }
        var cls = (e.isNew ? 'new ' : '') + (e.anomalies && e.anomalies.length ? 'anom' : '')
        var projCell = esc(e.project) + (e.branch ? ' <span class="bpill">' + I.ui('branch') + esc(e.branch) + '</span>' : '')
        return '<tr class="' + cls.trim() + '" data-id="' + esc(e.id) + '"><td class="mono-t">' + fmtClock(e.ts) + '</td><td><span class="mini-b" style="--c:' + src.color + '">' + I.brand(e.source) + esc(src.name) + '</span></td><td class="muted">' + esc(e.reqModel || '—') + '</td><td>' + projCell + '</td><td class="mcell">' + esc(e.model) + ' ' + aTags(e) + '</td><td>' + fmtTok(e.input + e.cached + e.cacheWrite) + '</td><td>' + fmtTok(e.output) + '</td><td>' + hitStr(e) + '</td><td>' + costHtml(e) + '</td><td>' + ttftStr(e) + '</td><td class="' + durCls(e.durMs) + '">' + durStr(e) + '</td><td>' + spStr(e) + '</td><td>' + stStr(e) + '</td></tr>'
      }).join('') + '</tbody></table></div>'

    $('#vLive').innerHTML =
      '<div class="lbar"><span class="muted">共 ' + lv.total + ' 条 · 最新在上</span><span class="grow"></span>' +
      '<button class="chip all-chip ' + (S.liveOnlyAnom ? '' : 'off') + '" style="--c:var(--red)" id="liveErr">' + I.ui('alert') + ' 仅异常 ' + lv.anomCount + '</button></div>' +
      '<div class="card" style="padding:4px 8px"><div class="lcompact">' + (compact || '<div class="empty">该时间段暂无请求记录</div>') + '</div>' + (rows.length ? table : '') +
      (lv.hasMore ? '<div style="text-align:center;padding:8px"><button class="btn" id="liveMore">加载更多</button></div>' : '') + '</div>'
  }

  U.renderChartsAndBreakdown = renderChartsAndBreakdown
  U.renderLive = renderLive
})()

;(function () {
  var U = window.__AI_USAGE
  var S = U.S, SOURCES = U.SOURCES, SRC = U.SRC, I = U.I, esc = U.esc
  var sod = U.sod, fmtTok = U.fmtTok, fmtCost = U.fmtCost, fmtMetric = U.fmtMetric, fmtSec = U.fmtSec
  var fmtTime = U.fmtTime, isoDate = U.isoDate, priceTagOf = U.priceTagOf, req = U.req, DAY = U.DAY
  var $ = function (s) { return document.querySelector(s) }
  var pop = $('#pop'), drawer = $('#drawer')

  function closePop() { pop.classList.remove('open') }
  function openPop(html, topPx) {
    pop.innerHTML = html
    pop.style.top = Math.max(48, topPx || 90) + 'px'
    pop.classList.add('open')
  }

  function openDetail(id, clickY) {
    var rows = (S.data && S.data.live && S.data.live.rows) || []
    var e = rows.find(function (x) { return x.id === id })
    if (!e) return
    var pt = priceTagOf(e.priceInfo), p = e.priceInfo
    var kv = function (k, v) {
      return '<div class="srow" style="padding:3px 0"><span class="muted" style="width:76px;flex:none">' + esc(k) + '</span><span style="flex:1;text-align:right;word-break:break-all">' + v + '</span></div>'
    }
    var src = SRC[e.source] || { name: e.source, color: '#bd93f9' }
    var hit = e.hitRate != null ? (e.hitRate * 100).toFixed(2) + '%' : '—'
    var st = e.status === 'ok' ? '<span class="st"><i></i>成功</span>' : '<span class="st err"><i></i>' + esc(e.status) + '</span>'
    var projTxt = esc(e.project) + (e.branch ? ' <span class="bpill">' + I.ui('branch') + esc(e.branch) + '</span>' : '') + ' · <span class="mono-t">' + esc(e.session) + '</span>'
    var priceLine = (e.cost != null ? '<span class="cost">' + esc(fmtCost(e.cost)) + '</span>' : '未定价') + ' <span class="ptag ' + pt[0] + '">' + esc(pt[1]) + '</span>'
    var overHint = p && p.over200k && (e.input + e.cached + e.cacheWrite > 200000) ? '（已触发 >200k 阶梯价）' : ''
    openPop(
      '<div class="chd"><b>请求详情</b><span class="grow"></span><button class="ib" data-close>' + I.ui('close') + '</button></div>' +
      kv('时间', '<span class="mono-t">' + esc(new Date(e.ts).toLocaleString('zh-CN')) + '</span>') +
      kv('Agent', '<span class="mini-b" style="--c:' + src.color + '">' + I.brand(e.source) + esc(src.name) + '</span>') +
      kv('项目 · 会话', projTxt) +
      kv('请求模型', '<span class="mono-t">' + esc(e.reqModel || '—') + '</span>') +
      kv('实际模型', '<span class="mono-t">' + esc(e.model) + '</span>') +
      kv('输入', fmtTok(e.input) + ' · 缓存读 ' + fmtTok(e.cached) + ' · 写 ' + fmtTok(e.cacheWrite)) +
      kv('输出', fmtTok(e.output) + (e.reasoning ? ' · 推理 ' + fmtTok(e.reasoning) : '')) +
      kv('缓存命中', hit) +
      kv('费用', priceLine) +
      (p ? kv('单价', '入 $' + p.input + ' · 出 $' + p.output + ' · 缓 $' + p.cacheRead + '/$' + p.cacheWrite + esc(overHint)) : '') +
      kv('首字 / 耗时', (e.ttftMs ? '≈' + fmtSec(e.ttftMs) : '—') + ' / ' + (e.durMs ? '≈' + fmtSec(e.durMs) : '—')) +
      kv('速度', e.speed != null ? Math.round(e.speed) + ' tok/s' : '—') +
      kv('状态', st) +
      '<div style="display:flex;justify-content:flex-end;gap:6px;margin-top:10px">' +
      '<button class="btn" data-open-ws data-cwd="' + esc(e.cwd || '') + '" data-proj="' + esc(e.project || '') + '" data-branch="' + esc(e.branch || '') + '">打开工作树</button>' +
      '<button class="btn" data-edit-price="' + esc(e.model) + '">自定义单价</button><button class="btn pri" data-close>关闭</button></div>',
      clickY - 30
    )
  }

  function quickRange(k) {
    var t0 = sod(Date.now()), d = new Date(t0), wd = (d.getDay() + 6) % 7
    if (k === 'w0') return [t0 - wd * DAY, t0]
    if (k === 'w1') return [t0 - (wd + 7) * DAY, t0 - (wd + 1) * DAY]
    if (k === 'd90') return [t0 - 89 * DAY, t0]
    var m0 = new Date(d.getFullYear(), d.getMonth(), 1).getTime()
    if (k === 'm0') return [m0, t0]
    return [new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(), m0 - DAY]
  }

  function openCustom() {
    var a = S.data ? S.data.rangeStart : sod(Date.now())
    var b = S.data ? S.data.rangeEnd : Date.now()
    var qs = [['近 24h', 'h24'], ['本周', 'w0'], ['上周', 'w1'], ['上月', 'm1'], ['近 90 天', 'd90']]
    openPop(
      '<div class="chd"><b>自定义范围</b><span class="grow"></span><button class="ib" data-close>' + I.ui('close') + '</button></div>' +
      '<div style="display:flex;gap:6px;margin:8px 0"><input type="date" id="cf" value="' + isoDate(a) + '"><input type="date" id="ct" value="' + isoDate(Math.max(a, b - 1)) + '"></div>' +
      '<div class="chips">' + qs.map(function (q) { return '<button class="chip all-chip" data-q="' + q[1] + '">' + q[0] + '</button>' }).join('') + '</div>' +
      '<div style="display:flex;justify-content:flex-end;gap:6px;margin-top:10px"><button class="btn" data-close>取消</button><button class="btn pri" id="capply">应用</button></div>',
      84
    )
  }

  function openCustomRefresh() {
    var cur = Number(S.refreshSec || 0)
    var isMin = cur >= 60 && cur % 60 === 0
    var initVal = cur > 0 ? (isMin ? cur / 60 : cur) : 45
    openPop(
      '<div class="chd"><b>自定义自动刷新间隔</b><span class="grow"></span><button class="ib" data-close>' + I.ui('close') + '</button></div>' +
      '<div style="display:flex;gap:6px;align-items:center;margin:8px 0">' +
      '<input type="number" id="rfVal" min="0" max="86400" step="1" value="' + initVal + '" style="flex:1">' +
      '<select id="rfUnit" style="width:96px;border:1px solid var(--bd);border-radius:7px;padding:5px 8px;background:var(--well);color:var(--fg)">' +
      '<option value="1" ' + (!isMin ? 'selected' : '') + '>秒 (s)</option>' +
      '<option value="60" ' + (isMin ? 'selected' : '') + '>分钟 (m)</option></select></div>' +
      '<div class="muted">最小 5 秒（输入 0 关闭自动刷新），设置会自动保存</div>' +
      '<div style="display:flex;justify-content:flex-end;gap:6px;margin-top:10px"><button class="btn" data-close>取消</button><button class="btn pri" id="rfSave">保存</button></div>',
      48
    )
    var inp = $('#rfVal')
    if (inp) {
      inp.focus()
      inp.select()
      inp.onkeydown = function (ev) { if (ev.key === 'Enter') $('#rfSave').click() }
    }
  }

  U.closePop = closePop; U.openPop = openPop; U.openDetail = openDetail; U.quickRange = quickRange; U.openCustom = openCustom; U.openCustomRefresh = openCustomRefresh; U.pop = pop; U.drawer = drawer
})()

;(function () {
  var U = window.__AI_USAGE
  var S = U.S, SRC = U.SRC, I = U.I, esc = U.esc
  var fmtMetric = U.fmtMetric, fmtTime = U.fmtTime, priceTagOf = U.priceTagOf
  var openPop = U.openPop, drawer = U.drawer, req = U.req
  var $ = function (s) { return document.querySelector(s) }

  function renderModelList(q) {
    var kw = String(q || '').toLowerCase().trim()
    var ms = (S.modelOpts || []).filter(function (m) { return m.model.toLowerCase().includes(kw) })
    $('#ml').innerHTML = ms.length ? ms.map(function (m) {
      var srcNames = (m.sources || []).map(function (id) { return SRC[id] ? SRC[id].name : id }).join(' / ')
      return '<label class="mi"><input type="checkbox" data-m="' + esc(m.model) + '" ' + (S.models.has(m.model) ? 'checked' : '') + '>' +
        '<span class="rico" style="width:22px;height:22px;--rc:var(--pri)">' + I.vendorForModel(m.model) + '</span>' +
        '<span><b class="mono-t">' + esc(m.model) + '</b>' + (m.priced ? '' : ' <span class="ptag no">未定价</span>') + '<br><small>' + esc(srcNames) + '</small></span>' +
        '<span class="mv">' + (m.value > 0 ? esc(fmtMetric(m.value)) : '—') + '</span></label>'
    }).join('') : '<div class="empty">无匹配模型</div>'
  }

  function openModels() {
    openPop(
      '<div class="search-box">' + I.ui('search') + '<input type="text" id="mq" placeholder="搜索模型…"></div>' +
      '<div class="ml" id="ml"><div class="empty">加载中…</div></div>' +
      '<div style="display:flex;justify-content:space-between;margin-top:8px"><button class="btn" id="mclear">全部模型</button><button class="btn pri" data-close>完成</button></div>',
      122
    )
    var mq = $('#mq')
    if (mq) { mq.oninput = function (e) { renderModelList(e.target.value) }; mq.focus() }
    req('usage.models', {
      range: S.range, from: S.from, to: S.to,
      sources: Array.from(S.sources), metric: S.metric,
      onlyCurrentWorkspace: S.onlyCurrentWs
    }).then(function (out) {
      S.modelOpts = (out && out.models) || []
      if ($('#ml')) renderModelList($('#mq') ? $('#mq').value : '')
    }).catch(function () { if ($('#ml')) renderModelList('') })
  }

  function renderSettingsHtml(snap) {
    S.cfgSnap = snap
    var cfg = snap.config
    var syncTxt = snap.pricesSyncedAt ? fmtTime(snap.pricesSyncedAt) : '内置快照'
    var sbOpts = [['both', 'Tokens + 费用 + 近期均速'], ['tokens', 'Tokens + 近期均速'], ['cost', '费用 + 近期均速'], ['hide', '隐藏']]
    drawer.innerHTML =
      '<div class="ph"><button class="ib" data-close>' + I.ui('back') + '</button><b>设置</b></div>' +
      '<div class="dsec"><h4>数据源</h4>' +
      snap.sources.map(function (s) {
        var meta = SRC[s.id] || { color: '#bd93f9' }
        var on = cfg.enabledSources.indexOf(s.id) >= 0
        return '<div class="srow"><span class="rico" style="--rc:' + meta.color + '">' + I.brand(s.id) + '</span>' +
          '<div style="flex:1;min-width:0"><div><b>' + esc(s.name) + '</b> <span class="muted">' + s.files + ' 个文件 · ' + s.events.toLocaleString() + ' 条</span></div>' +
          '<code title="' + esc(s.path) + '">' + esc(s.path) + '</code></div>' +
          '<button class="sw ' + (on ? 'on' : '') + '" data-en="' + s.id + '"></button></div>'
      }).join('') +
      '<div class="muted" style="margin-top:4px">首次启用按近 180 天扫描，之后按文件字节偏移增量读取</div></div>' +
      '<div class="dsec"><h4>货币</h4><div class="seg" id="curSeg"><button data-c="USD" class="' + (cfg.currency === 'USD' ? 'on' : '') + '">USD $</button><button data-c="CNY" class="' + (cfg.currency === 'CNY' ? 'on' : '') + '">CNY ¥</button></div>' +
      '<div class="srow" style="margin-top:6px"><span style="flex:1">汇率：1 USD =</span><input type="number" id="rateIn" value="' + cfg.usdToCny + '" step="0.01" style="width:86px"><span>CNY</span></div></div>' +
      '<div class="dsec"><h4>默认展示视图</h4>' +
      '<div class="seg" id="defViewSeg"><button data-dv="overview" class="' + ((cfg.defaultView || 'overview') === 'overview' ? 'on' : '') + '">概览</button><button data-dv="live" class="' + (cfg.defaultView === 'live' ? 'on' : '') + '">实时明细</button></div>' +
      '<div class="muted" style="margin-top:4px">打开面板时的初始页面，在面板顶部切换「概览 / 实时明细」也会自动记住上次选择</div>' +
      '<div class="srow" style="margin-top:8px"><span style="flex:1">自动刷新间隔（秒，0 为手动）</span>' +
      '<input type="number" id="refCustomIn" value="' + (cfg.refreshSec != null ? cfg.refreshSec : 60) + '" min="0" max="86400" step="5" style="width:86px"></div></div>' +
      '<div class="dsec"><h4>状态栏展示</h4><select id="sbSel">' +
      sbOpts.map(function (o) { return '<option value="' + o[0] + '" ' + (cfg.statusBar === o[0] ? 'selected' : '') + '>' + o[1] + '</option>' }).join('') +
      '</select>' +
      '<div class="srow" style="margin-top:8px"><span style="flex:1">活跃上下文预警 / 高危 (k)</span>' +
      '<input type="number" id="ctxWarnIn" value="' + (cfg.contextWarnK || 400) + '" step="10" min="10" style="width:74px" title="预警阈值 (k)">' +
      '<input type="number" id="ctxDangerIn" value="' + (cfg.contextDangerK || 500) + '" step="10" min="10" style="width:74px" title="高危阈值 (k)"></div>' +
      '<div class="muted">扫描近 15 分钟活跃会话单轮上下文，超阈值时在底部状态栏独立预警（与 Orca 插件设置实时同步）</div></div>' +
      '<div class="dsec"><h4>模型单价 <span class="muted">USD / 1M tokens（点击模型可自定义）</span></h4>' +
      '<div class="srow"><span style="flex:1" class="muted">自定义 › 官方厂商 › 第三方渠道 · 上次同步 ' + esc(syncTxt) + '</span><button class="btn" id="syncP">立即同步</button></div>' +
      '<table class="ptbl"><tr class="muted"><td>模型</td><td>输入</td><td>输出</td><td>缓读</td><td>缓写</td></tr>' +
      snap.models.map(function (item) {
        var p = item.price, pt = priceTagOf(p)
        var cells = p ? [p.input, p.output, p.cacheRead, p.cacheWrite].map(function (v) { return '<td>' + (v || '—') + '</td>' }).join('')
          : '<td colspan="4"><button class="btn" data-edit-price="' + esc(item.model) + '">补充价格</button></td>'
        return '<tr class="prow" data-edit-price="' + esc(item.model) + '"><td><span class="mono-t">' + esc(item.model) + '</span><br><span class="ptag ' + pt[0] + '">' + esc(pt[1]) + '</span></td>' + cells + '</tr>'
      }).join('') + '</table></div>'
    drawer.classList.add('open')
  }

  function openSettings() { req('usage.config.get', {}).then(renderSettingsHtml) }

  function openPriceEditor(model) {
    var existing = S.customPrices[model]
    if (!existing && S.cfgSnap && S.cfgSnap.models) {
      var found = S.cfgSnap.models.find(function (x) { return x.model === model })
      if (found && found.price) existing = found.price
    }
    var def = existing || { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 }
    openPop(
      '<div class="chd"><b>自定义单价 · ' + esc(model) + '</b><span class="grow"></span><button class="ib" data-close>' + I.ui('close') + '</button></div>' +
      '<div class="muted" style="margin-bottom:6px">单位：USD / 1M tokens</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">' +
      '<label>输入<input type="number" id="piIn" step="0.001" value="' + def.input + '"></label>' +
      '<label>输出<input type="number" id="piOut" step="0.001" value="' + def.output + '"></label>' +
      '<label>缓存读<input type="number" id="piCr" step="0.001" value="' + def.cacheRead + '"></label>' +
      '<label>缓存写<input type="number" id="piCw" step="0.001" value="' + def.cacheWrite + '"></label></div>' +
      '<div style="display:flex;justify-content:space-between;gap:6px;margin-top:10px">' +
      (S.customPrices[model] ? '<button class="btn" id="pReset" data-m="' + esc(model) + '">恢复默认</button>' : '<span></span>') +
      '<div style="display:flex;gap:6px"><button class="btn" data-close>取消</button><button class="btn pri" id="pSave" data-m="' + esc(model) + '">保存</button></div></div>',
      90
    )
  }

  U.openModels = openModels; U.renderModelList = renderModelList; U.openSettings = openSettings; U.renderSettingsHtml = renderSettingsHtml; U.openPriceEditor = openPriceEditor
})()

;(function () {
  var U = window.__AI_USAGE
  var S = U.S, toast = U.toast, req = U.req, drawer = U.drawer
  var $ = function (s) { return document.querySelector(s) }

  function applyConfig(cfg) {
    if (!cfg) return
    S.currency = cfg.currency || 'USD'
    S.usdToCny = Number(cfg.usdToCny || 7.2)
    S.statusBar = cfg.statusBar || 'both'
    var nextDef = cfg.defaultView === 'live' ? 'live' : 'overview'
    var defChanged = S.defaultView !== nextDef
    S.defaultView = nextDef
    if (!S.viewBooted) {
      S.viewBooted = true
      if (!S.hashView) S.view = nextDef
    } else if (defChanged) {
      S.view = nextDef
    }
    S.refreshSec = cfg.refreshSec != null ? Number(cfg.refreshSec) : 60
    S.contextWarnK = Number(cfg.contextWarnK || 400)
    S.contextDangerK = Number(cfg.contextDangerK || 500)
    S.customPrices = cfg.customPrices || {}
    var prevEn = S.enabled
    S.enabled = new Set(cfg.enabledSources || ['claude', 'codex', 'antigravity', 'gemini'])
    Array.from(S.sources).forEach(function (id) { if (!S.enabled.has(id)) S.sources.delete(id) })
    S.enabled.forEach(function (id) { if (!prevEn.has(id)) S.sources.add(id) })
    if (!S.sources.size) S.sources = new Set(S.enabled)
  }

  function scheduleCountdown() {
    S.nextRefreshAt = S.refreshSec > 0 ? Date.now() + S.refreshSec * 1000 : 0
  }

  function tickUpd() {
    var rem = S.nextRefreshAt ? Math.max(0, Math.ceil((S.nextRefreshAt - Date.now()) / 1000)) : 0
    $('#upd').innerHTML = '<i class="live-dot"></i>' + U.fmtTime(S.updatedAt) + ' 更新' + (rem ? ' · ' + rem + 's' : '')
  }

  function paint() {
    var d = S.data
    if (!d) return
    U.renderHeader(d.rangeStart, d.rangeEnd)
    $('#vOverview').style.display = S.view === 'overview' ? '' : 'none'
    $('#vLive').style.display = S.view === 'live' ? '' : 'none'
    if (S.view === 'overview') {
      U.renderOverview(d)
      U.renderChartsAndBreakdown(d)
    } else {
      U.renderLive(d)
    }
  }

  function fetchAndRender(flash) {
    return req('usage.query', {
      range: S.range, from: S.from, to: S.to,
      sources: Array.from(S.sources), models: Array.from(S.models),
      onlyCurrentWorkspace: S.onlyCurrentWs,
      metric: S.metric, groupBy: S.groupBy, tab: S.tab,
      liveLimit: S.liveLimit, liveOnlyAnom: S.liveOnlyAnom
    }).then(function (d) {
      S.data = d
      S.activeWs = d.activeWorkspace || null
      S.updatedAt = d.updatedAt || Date.now()
      applyConfig(d.config)
      paint()
      tickUpd()
      if (flash) {
        document.querySelectorAll('.kc').forEach(function (k) {
          k.classList.add('flash')
          setTimeout(function () { k.classList.remove('flash') }, 700)
        })
      }
    }).catch(function (err) {
      $('#upd').textContent = '读取失败'
      toast('读取失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  function updateConfig(patch, cb) {
    req('usage.config.set', patch).then(function (snap) {
      applyConfig(snap.config)
      scheduleCountdown()
      if (drawer.classList.contains('open')) U.renderSettingsHtml(snap)
      fetchAndRender(false)
      if (cb) cb(snap)
    })
  }

  U.applyConfig = applyConfig; U.scheduleCountdown = scheduleCountdown; U.tickUpd = tickUpd
  U.paint = paint; U.fetchAndRender = fetchAndRender; U.updateConfig = updateConfig
})()

;(function () {
  var U = window.__AI_USAGE
  var S = U.S, isoDate = U.isoDate, toast = U.toast, req = U.req
  var closePop = U.closePop, pop = U.pop, drawer = U.drawer
  var fetchAndRender = U.fetchAndRender, updateConfig = U.updateConfig
  var $ = function (s) { return document.querySelector(s) }

  pop.addEventListener('click', function (e) {
    var t = e.target
    if (t.closest('[data-close]')) return closePop()
    var qBtn = t.closest('[data-q]')
    if (qBtn) {
      if (qBtn.dataset.q === 'h24') {
        S.range = '24h'; closePop(); fetchAndRender(false); return toast('已切换到近 24 小时')
      }
      var r = U.quickRange(qBtn.dataset.q)
      $('#cf').value = isoDate(r[0]); $('#ct').value = isoDate(r[1]); return
    }
    if (t.id === 'rfSave') {
      var rawN = Number($('#rfVal').value)
      var unit = Number($('#rfUnit').value || 1)
      if (!Number.isFinite(rawN) || rawN < 0) return toast('请输入有效的非负数字')
      var sec = rawN === 0 ? 0 : Math.min(86400, Math.max(5, Math.round(rawN * unit)))
      closePop()
      updateConfig({ refreshSec: sec }, function () {
        toast(sec ? '每 ' + U.fmtRefLabel(sec) + ' 自动刷新' : '已关闭自动刷新')
      })
      return
    }
    if (t.id === 'capply') {
      var f = new Date($('#cf').value + 'T00:00:00').getTime(), to = new Date($('#ct').value + 'T00:00:00').getTime()
      if (!(f <= to)) return toast('开始日期需早于结束日期')
      S.range = 'custom'; S.from = f; S.to = to; closePop(); fetchAndRender(false)
      return toast('已切换到 ' + isoDate(f) + ' ~ ' + isoDate(to))
    }
    if (t.id === 'mclear') { S.models.clear(); fetchAndRender(false); U.renderModelList($('#mq') ? $('#mq').value : ''); return }
    var ows = t.closest('[data-open-ws]')
    if (ows) {
      req('usage.workspace.open', { cwd: ows.dataset.cwd, project: ows.dataset.proj, branch: ows.dataset.branch }).then(function (res) {
        if (res && res.ok) { closePop(); toast('已切换到工作树：' + res.workspaceName) }
        else toast((res && res.reason) || '未找到对应工作树')
      })
      return
    }
    var ep = t.closest('[data-edit-price]')
    if (ep) return U.openPriceEditor(ep.dataset.editPrice)
    if (t.id === 'pSave') {
      var m = t.dataset.m, next = Object.assign({}, S.customPrices)
      next[m] = {
        input: Math.max(0, Number($('#piIn').value || 0)), output: Math.max(0, Number($('#piOut').value || 0)),
        cacheRead: Math.max(0, Number($('#piCr').value || 0)), cacheWrite: Math.max(0, Number($('#piCw').value || 0))
      }
      closePop(); updateConfig({ customPrices: next }, function () { toast(m + ' 单价已更新') }); return
    }
    if (t.id === 'pReset') {
      var rm = t.dataset.m, cp = Object.assign({}, S.customPrices); delete cp[rm]
      closePop(); updateConfig({ customPrices: cp }, function () { toast(rm + ' 已恢复默认价格') })
    }
  })

  pop.addEventListener('change', function (e) {
    var m = e.target.dataset.m
    if (!m) return
    if (S.models.has(m)) S.models.delete(m); else S.models.add(m)
    fetchAndRender(false)
  })

  drawer.addEventListener('click', function (e) {
    var t = e.target
    if (t.closest('[data-close]')) { closePop(); return drawer.classList.remove('open') }
    var enBtn = t.closest('[data-en]')
    if (enBtn) {
      var id = enBtn.dataset.en, cur = new Set(S.enabled)
      if (cur.has(id)) { if (cur.size === 1) return toast('至少保留一个数据源'); cur.delete(id) } else cur.add(id)
      return updateConfig({ enabledSources: Array.from(cur) })
    }
    var cBtn = t.closest('[data-c]')
    if (cBtn) return updateConfig({ currency: cBtn.dataset.c })
    var dvBtn = t.closest('[data-dv]')
    if (dvBtn) return updateConfig({ defaultView: dvBtn.dataset.dv })
    if (t.id === 'syncP') {
      t.disabled = true; t.textContent = '同步中…'
      req('usage.prices.sync', {}).then(function (res) {
        U.renderSettingsHtml(res.snapshot); fetchAndRender(false)
        toast(res.syncedCount ? '已从 models.dev 同步 ' + res.syncedCount + ' 个模型价格' : '同步失败，已保留现有价格快照')
      }); return
    }
    var ep = t.closest('[data-edit-price]')
    if (ep) U.openPriceEditor(ep.dataset.editPrice)
  })

  drawer.addEventListener('change', function (e) {
    if (e.target.id === 'rateIn') updateConfig({ usdToCny: Number(e.target.value) || 7.2 })
    if (e.target.id === 'sbSel') updateConfig({ statusBar: e.target.value })
    if (e.target.id === 'refCustomIn') {
      var rv = Number(e.target.value)
      var rSec = !Number.isFinite(rv) || rv <= 0 ? 0 : Math.min(86400, Math.max(5, Math.round(rv)))
      updateConfig({ refreshSec: rSec }, function () {
        toast(rSec ? '每 ' + U.fmtRefLabel(rSec) + ' 自动刷新' : '已关闭自动刷新')
      })
    }
    if (e.target.id === 'ctxWarnIn' || e.target.id === 'ctxDangerIn') {
      var w = Math.max(10, Number($('#ctxWarnIn').value) || 400)
      var d = Math.max(w, Number($('#ctxDangerIn').value) || 500)
      updateConfig({ contextWarnK: w, contextDangerK: d }, function () { toast('上下文预警阈值已更新 (' + w + 'k / ' + d + 'k)') })
    }
  })
})()

;(function () {
  var U = window.__AI_USAGE, api = window.orca, I = U.I
  var S = U.S, SRC = U.SRC, esc = U.esc, fmtMetric = U.fmtMetric, fmtTime = U.fmtTime, fmtDate = U.fmtDate
  var isoDate = U.isoDate, toast = U.toast, req = U.req, closePop = U.closePop, pop = U.pop, drawer = U.drawer
  var fetchAndRender = U.fetchAndRender, updateConfig = U.updateConfig, HOUR = U.HOUR
  var $ = function (s) { return document.querySelector(s) }, tip = $('#tip'), side = $('#side')

  function syncWide() {
    var w = S.autoWide || S.forceWide
    side.classList.toggle('wide', w)
    var wb = $('#wideBtn')
    wb.classList.toggle('on', S.forceWide)
    wb.innerHTML = I.ui(w ? 'collapse' : 'expand')
  }
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(function (es) { S.autoWide = es[0].contentRect.width >= 640; syncWide() }).observe(side)
  }

  document.addEventListener('mousedown', function (e) { if (!e.target.closest('#pop,#modelBtn,#rangeSeg,#refSel')) closePop() })
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closePop(); drawer.classList.remove('open') } })

  $('#rangeSeg').onclick = function (e) {
    var b = e.target.closest('button'); if (!b) return
    if (b.dataset.r === 'custom') return U.openCustom()
    closePop(); S.range = b.dataset.r; fetchAndRender(false)
  }
  $('#wsBtn').onclick = function () {
    if (!S.onlyCurrentWs && !S.activeWs) {
      return toast('当前未聚焦任何 Orca 工作树')
    }
    S.onlyCurrentWs = !S.onlyCurrentWs
    closePop()
    fetchAndRender(false).then(function () {
      var lbl = S.activeWs && S.activeWs.label ? S.activeWs.label : '当前工作树'
      toast(S.onlyCurrentWs ? '仅看当前工作树：' + lbl : '已恢复显示全部工作区')
    })
  }
  $('#modelBtn').onclick = function () { pop.classList.contains('open') && $('#ml') ? closePop() : U.openModels() }
  $('#chips').onclick = function (e) {
    var b = e.target.closest('.chip'); if (!b || b.classList.contains('dis')) return
    var id = b.dataset.src
    if (id === '*') S.sources = new Set(S.enabled)
    else { S.sources.has(id) ? S.sources.delete(id) : S.sources.add(id); if (!S.sources.size) S.sources = new Set(S.enabled) }
    fetchAndRender(false)
  }
  $('#chips').ondblclick = function (e) {
    var b = e.target.closest('.chip'); if (!b || b.dataset.src === '*' || b.classList.contains('dis')) return
    S.sources = new Set([b.dataset.src]); fetchAndRender(false); toast('仅看 ' + SRC[b.dataset.src].name)
  }
  $('#metricSeg').onclick = function (e) { var b = e.target.closest('button'); if (b) { S.metric = b.dataset.m; fetchAndRender(false) } }
  $('#groupSeg').onclick = function (e) { var b = e.target.closest('button'); if (b) { S.groupBy = b.dataset.g; fetchAndRender(false) } }
  $('#tabs').onclick = function (e) { var b = e.target.closest('button'); if (b) { S.tab = b.dataset.t; fetchAndRender(false) } }
  $('#viewTabs').onclick = function (e) {
    var b = e.target.closest('button'); if (!b) return
    var nextV = b.dataset.v === 'live' ? 'live' : 'overview'
    S.view = nextV
    closePop()
    U.paint()
    if (S.defaultView !== nextV) {
      S.defaultView = nextV
      req('usage.config.set', { defaultView: nextV }).then(function (snap) {
        if (snap && drawer.classList.contains('open')) U.renderSettingsHtml(snap)
      }).catch(function () {})
    }
  }
  $('#vLive').onclick = function (e) {
    var t = e.target.closest('#liveErr') || e.target
    if (t.id === 'liveErr') { S.liveOnlyAnom = !S.liveOnlyAnom; S.liveLimit = 60; return fetchAndRender(false) }
    if (t.id === 'liveMore') { S.liveLimit += 60; return fetchAndRender(false) }
    var r = e.target.closest('[data-id]'); if (r) U.openDetail(r.dataset.id, e.clientY - side.getBoundingClientRect().top)
  }
  $('#wideBtn').onclick = function () {
    S.forceWide = !S.forceWide
    syncWide()
    toast(S.forceWide ? '已开启宽栏布局' : '已恢复自适应布局')
  }
  $('#bd').onclick = function (e) {
    var wsBtn = e.target.closest('[data-open-ws]')
    if (wsBtn) {
      e.stopPropagation()
      req('usage.workspace.open', { cwd: wsBtn.dataset.cwd, project: wsBtn.dataset.proj, branch: wsBtn.dataset.branch }).then(function (res) {
        toast(res && res.ok ? '已切换到工作树：' + res.workspaceName : ((res && res.reason) || '未找到对应工作树'))
      })
      return
    }
    var r = e.target.closest('.row'); if (!r) return
    if (r.dataset.model) {
      var m = r.dataset.model; S.models = S.models.size === 1 && S.models.has(m) ? new Set() : new Set([m])
      fetchAndRender(false); toast(S.models.size ? '已筛选模型 ' + m : '已取消模型筛选')
    } else if (r.dataset.src) {
      S.sources = new Set([r.dataset.src]); S.tab = 'model'; fetchAndRender(false); toast('已下钻到 ' + SRC[r.dataset.src].name)
    }
  }
  $('#heat').onclick = function (e) {
    var d = e.target.dataset.day; if (!d) return
    S.range = 'custom'; S.from = S.to = Number(d); fetchAndRender(false); toast('查看 ' + isoDate(Number(d)))
  }
  $('#chart').addEventListener('mousemove', function (e) {
    var r = e.target.closest('[data-i]'), tr = S.data && S.data.trend
    if (!r || !tr) { tip.style.display = 'none'; return }
    var i = Number(r.dataset.i), t = tr.buckets[i], row = tr.grid[i] || []
    var nonZero = row.filter(function (v) { return v > 0 })
    var headVal = tr.mode === 'line'
      ? (nonZero.length ? fmtMetric(nonZero.reduce(function (a, b) { return a + b }, 0) / nonZero.length) : '—')
      : fmtMetric(row.reduce(function (x, y) { return x + y }, 0))
    var lbl = tr.stepMs === HOUR ? fmtDate(t) + ' ' + fmtTime(t) + '–' + fmtTime(t + HOUR) : isoDate(t)
    tip.innerHTML = '<div class="tr"><b>' + esc(lbl) + '</b><span class="mono-t">' + esc(headVal) + '</span></div>' +
      row.map(function (v, j) { return v ? '<div class="tr"><span><i class="sw-dot" style="background:' + esc(tr.series[j].color) + '"></i>' + esc(tr.series[j].name) + '</span><span class="mono-t">' + esc(fmtMetric(v)) + '</span></div>' : '' }).join('')
    var sr = side.getBoundingClientRect(), x = e.clientX - sr.left + 12
    if (x > sr.width - 180) x = Math.max(8, e.clientX - sr.left - 180)
    tip.style.left = x + 'px'; tip.style.top = (e.clientY - sr.top + 12) + 'px'; tip.style.display = 'block'
  })
  $('#chart').addEventListener('mouseleave', function () { tip.style.display = 'none' })
})()

;(function () {
  var U = window.__AI_USAGE, api = window.orca, I = U.I
  var S = U.S, toast = U.toast, req = U.req, fetchAndRender = U.fetchAndRender, updateConfig = U.updateConfig
  var $ = function (s) { return document.querySelector(s) }

  $('#refSel').onchange = function (e) {
    if (e.target.value === 'custom') {
      U.syncRefSelect()
      U.openCustomRefresh()
      return
    }
    var sec = Number(e.target.value)
    updateConfig({ refreshSec: sec }, function () {
      toast(sec ? '每 ' + U.fmtRefLabel(sec) + ' 自动刷新' : '已关闭自动刷新')
    })
  }

  $('#refBtn').onclick = function () {
    if (S.busy) return
    S.busy = true
    var btn = $('#refBtn')
    btn.innerHTML = I.ui('refresh', 'spin')
    req('usage.refresh', {}).then(function (res) {
      S.updatedAt = (res && res.updatedAt) || Date.now()
      U.scheduleCountdown()
      return fetchAndRender(true).then(function () {
        toast('增量扫描完成：新增 ' + ((res && res.added) || 0) + ' 条记录')
      })
    }).finally(function () {
      S.busy = false
      btn.innerHTML = I.ui('refresh')
    })
  }

  $('#gear').onclick = U.openSettings

  $('#csv').onclick = function () {
    req('usage.export', {
      range: S.range, from: S.from, to: S.to,
      sources: Array.from(S.sources), models: Array.from(S.models),
      onlyCurrentWorkspace: S.onlyCurrentWs
    }).then(function (out) {
      if (api && api.files && api.files.saveAs) {
        return api.files.saveAs({ suggestedName: out.filename, mimeType: 'text/csv;charset=utf-8', data: out.csv })
          .then(function (r) { if (r && r.status === 'saved') toast('已保存 ' + out.count + ' 行 CSV') })
      }
      var url = URL.createObjectURL(new Blob([out.csv], { type: 'text/csv;charset=utf-8' }))
      var a = document.createElement('a'); a.href = url; a.download = out.filename; a.click()
      toast('已导出 ' + out.count + ' 行 CSV')
    }).catch(function (err) {
      toast('导出失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  if (api && api.plugin && api.plugin.on) {
    api.plugin.on('usage.updated', function (payload) {
      if (S.busy) return
      S.updatedAt = (payload && payload.updatedAt) || Date.now()
      U.scheduleCountdown()
      fetchAndRender(Boolean(payload && payload.added > 0))
    })
  }
  if (api && api.on) {
    api.on('theme', function (th) {
      if (th && th.colorScheme) document.documentElement.classList.toggle('dark', th.colorScheme === 'dark')
    })
    try {
      api.on('workspace.changed', function (ev) {
        var ctx = ev && ev.context
        var sig = ctx ? (ctx.workspaceId || '') + '::' + (ctx.branch || '') + '::' + (ctx.displayName || '') : 'none'
        if (sig === S.lastWsSig) return
        var hadPrev = Boolean(S.lastWsSig)
        S.lastWsSig = sig
        if (hadPrev) fetchAndRender(false)
      })
    } catch (_e) {}
  }

  var h = location.hash.slice(1).split(',')
  if (h[0] === 'live') { S.view = 'live'; S.hashView = true }
  if (h.indexOf('wide') >= 0) { S.forceWide = true; $('#side').classList.add('wide') }

  setInterval(function () {
    if (S.nextRefreshAt && Date.now() >= S.nextRefreshAt && !S.busy) {
      U.scheduleCountdown()
      fetchAndRender(false)
    }
    U.tickUpd()
  }, 1000)

  fetchAndRender(false).then(function () { U.scheduleCountdown(); U.tickUpd() })
})()
