(function () {
  var HOUR_MS = 3600000

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }
  function pad2(n) { return String(n).padStart(2, '0') }
  function fmtDate(t) { var d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate() }

  function niceMax(raw) {
    if (!(raw > 0)) return 1
    var exp = Math.pow(10, Math.floor(Math.log10(raw)))
    var f = raw / exp
    var n = f <= 1 ? 1 : f <= 1.25 ? 1.25 : f <= 1.5 ? 1.5 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 3 ? 3 : f <= 4 ? 4 : f <= 5 ? 5 : f <= 6 ? 6 : f <= 8 ? 8 : 10
    return n * exp
  }

  function topRoundRectPath(x, y, w, h, r) {
    var rad = Math.min(r, w / 2, h)
    return 'M' + x.toFixed(1) + ',' + (y + h).toFixed(1) +
      'V' + (y + rad).toFixed(1) +
      'Q' + x.toFixed(1) + ',' + y.toFixed(1) + ' ' + (x + rad).toFixed(1) + ',' + y.toFixed(1) +
      'H' + (x + w - rad).toFixed(1) +
      'Q' + (x + w).toFixed(1) + ',' + y.toFixed(1) + ' ' + (x + w).toFixed(1) + ',' + (y + rad).toFixed(1) +
      'V' + (y + h).toFixed(1) + 'Z'
  }

  function smoothCurvePath(pts, minY, maxY) {
    if (pts.length < 2) return ''
    var clampY = function (v) { return Math.max(minY, Math.min(maxY, v)) }
    var d = 'M' + pts[0][0].toFixed(1) + ',' + pts[0][1].toFixed(1)
    for (var i = 0; i < pts.length - 1; i++) {
      var p0 = pts[Math.max(0, i - 1)]
      var p1 = pts[i]
      var p2 = pts[i + 1]
      var p3 = pts[Math.min(pts.length - 1, i + 2)]
      var cp1x = p1[0] + (p2[0] - p0[0]) / 6
      var cp1y = clampY(p1[1] + (p2[1] - p0[1]) / 6)
      var cp2x = p2[0] - (p3[0] - p1[0]) / 6
      var cp2y = clampY(p2[1] - (p3[1] - p1[1]) / 6)
      d += ' C' + cp1x.toFixed(1) + ',' + cp1y.toFixed(1) + ' ' + cp2x.toFixed(1) + ',' + cp2y.toFixed(1) + ' ' + p2[0].toFixed(1) + ',' + p2[1].toFixed(1)
    }
    return d
  }

  function renderTrendSvg(trend, hasEvents, fmtMetric, opts) {
    if (!hasEvents || !trend || !trend.buckets || !trend.buckets.length) {
      return { svgHtml: '<div class="empty">该时间段暂无用量记录</div>', legendHtml: '' }
    }
    opts = opts || {}
    var hidden = opts.hiddenSeries || new Set()
    var resolveCol = opts.resolveColor || function (sr) { return sr.color || '#bd93f9' }
    var W = 360, H = 160, L = 42, T = 10, B = 20, ph = H - T - B
    var buckets = trend.buckets
    var grid = trend.grid || []
    var series = trend.series || []
    var isLine = trend.mode === 'line'
    var isDaily = trend.stepMs > HOUR_MS
    var rawMax = 0, hasAnyVal = false
    for (var r = 0; r < grid.length; r++) {
      var sum = 0
      for (var c = 0; c < grid[r].length; c++) {
        if (series[c] && hidden.has(series[c].key)) continue
        var cellV = grid[r][c] || 0
        if (cellV > 0) hasAnyVal = true
        if (isLine) { if (cellV > rawMax) rawMax = cellV }
        else sum += cellV
      }
      if (!isLine && sum > rawMax) rawMax = sum
    }
    if (isLine && !hasAnyVal) {
      return { svgHtml: '<div class="empty">该时间段暂无有效生成速度样本</div>', legendHtml: '' }
    }
    var max = niceMax(rawMax || 1)
    var bw = (W - L) / buckets.length
    var defs = '<defs>'
    series.forEach(function (sr, idx) {
      var col = esc(resolveCol(sr, idx))
      defs += '<linearGradient id="tg-b-' + idx + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + col + '" stop-opacity="0.96"/><stop offset="100%" stop-color="' + col + '" stop-opacity="0.76"/></linearGradient>'
      defs += '<linearGradient id="tg-a-' + idx + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + col + '" stop-opacity="0.24"/><stop offset="100%" stop-color="' + col + '" stop-opacity="0.01"/></linearGradient>'
    })
    defs += '</defs>'
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '">' + defs
    ;[0, 0.5, 1].forEach(function (f) {
      var y = T + ph * (1 - f)
      s += '<line class="gl" x1="' + L + '" x2="' + W + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>'
      s += '<text class="axis" x="' + (L - 5) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + (f ? esc(fmtMetric(max * f)) : '0') + '</text>'
    })
    s += '<line class="xhair" id="chartXhair" x1="0" x2="0" y1="' + T + '" y2="' + (T + ph) + '"/>'
    var every = Math.max(1, Math.ceil(buckets.length / 6))
    var visSeriesCount = series.filter(function (sr) { return !hidden.has(sr.key) }).length
    if (isLine) {
      for (var sc = 0; sc < series.length; sc++) {
        if (hidden.has(series[sc].key)) continue
        var sCol = esc(resolveCol(series[sc], sc))
        var pts = [], dots = ''
        for (var bi = 0; bi < buckets.length; bi++) {
          var sv = (grid[bi] && grid[bi][sc]) || 0
          if (!sv) continue
          var cx = L + bi * bw + bw / 2
          var cy = T + ph * (1 - sv / max)
          pts.push([cx, cy, bi])
          dots += '<circle class="ldot" data-ci="' + bi + '" cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="2.7" stroke="' + sCol + '"/>'
        }
        if (pts.length > 1) {
          var pathD = smoothCurvePath(pts, T, T + ph)
          if (visSeriesCount <= 3) {
            var base = (T + ph).toFixed(1)
            var areaD = pathD + ' L' + pts[pts.length - 1][0].toFixed(1) + ',' + base + ' L' + pts[0][0].toFixed(1) + ',' + base + ' Z'
            s += '<path d="' + areaD + '" fill="url(#tg-a-' + sc + ')"/>'
          }
          s += '<path d="' + pathD + '" fill="none" stroke="' + sCol + '" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>'
        }
        s += dots
      }
    }
    for (var i = 0; i < buckets.length; i++) {
      var t = buckets[i], y = T + ph, x = L + i * bw, row = grid[i] || []
      if (!isLine) {
        var barW = Math.max(2.5, Math.min(22, bw * 0.68)), barX = x + (bw - barW) / 2
        var segs = []
        for (var j = 0; j < row.length; j++) {
          if (series[j] && hidden.has(series[j].key)) continue
          var v = row[j]
          if (!v) continue
          segs.push({ idx: j, h: Math.max((v / max) * ph, 1.2) })
        }
        if (segs.length) {
          s += '<g class="bcol" data-ci="' + i + '">'
          for (var si = 0; si < segs.length; si++) {
            var seg = segs[si]
            var gap = segs.length > 1 && seg.h > 2.4 ? 0.9 : 0
            y -= seg.h
            var drawH = Math.max(0.8, seg.h - gap)
            var drawY = y + (si < segs.length - 1 ? gap : 0)
            var fill = 'url(#tg-b-' + seg.idx + ')'
            if (si === segs.length - 1) {
              s += '<path d="' + topRoundRectPath(barX, drawY, barW, drawH, 2.5) + '" fill="' + fill + '"/>'
            } else {
              s += '<rect x="' + barX.toFixed(1) + '" y="' + drawY.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + drawH.toFixed(1) + '" fill="' + fill + '" rx="0.6"/>'
            }
          }
          s += '</g>'
        }
      }
      if (i % every === 0) {
        var lbl = isDaily ? fmtDate(t) : pad2(new Date(t).getHours()) + ':00'
        s += '<text class="axis" x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle">' + esc(lbl) + '</text>'
      }
      var cxAttr = (x + bw / 2).toFixed(1)
      var dayAttr = isDaily ? ' data-day="' + t + '"' : ''
      s += '<rect class="hz' + (isDaily ? ' clicky' : '') + '" data-i="' + i + '" data-cx="' + cxAttr + '"' + dayAttr + ' x="' + x.toFixed(1) + '" y="' + T + '" width="' + bw.toFixed(1) + '" height="' + ph + '" fill="transparent"/>'
    }
    s += '</svg>'
    var legendHtml = series.map(function (sr, idx) {
      var off = hidden.has(sr.key) ? ' off' : ''
      var col = resolveCol(sr, idx)
      return '<button type="button" class="lchip' + off + '" data-skey="' + esc(sr.key) + '" title="点击显隐 · 双击仅看该系列"><i class="sw-dot" style="background:' + esc(col) + '"></i><span>' + esc(sr.name) + '</span></button>'
    }).join('')
    return { svgHtml: s, legendHtml: legendHtml }
  }

  window.UsageChart = {
    renderTrendSvg: renderTrendSvg,
    renderHeatmapHtml: function (heatmap, fmtMetric, isoDate, selectedDay) {
      if (!heatmap || !heatmap.days) return ''
      var monthsHtml = '<div class="hmonths">'
      var lastMonth = -1, lastLblW = -99
      for (var mw = 0; mw < 26; mw++) {
        var firstCell = heatmap.days[mw * 7]
        var mLbl = ''
        if (firstCell) {
          var mo = new Date(firstCell.day).getMonth() + 1
          if (mo !== lastMonth) {
            if (mw - lastLblW >= 3) {
              mLbl = mo + '月'
              lastLblW = mw
            }
            lastMonth = mo
          }
        }
        monthsHtml += '<span>' + mLbl + '</span>'
      }
      monthsHtml += '</div>'

      var daysRail = '<div class="hdays"><span>一</span><span></span><span>三</span><span></span><span>五</span><span></span><span></span></div>'
      var cols = ''
      for (var w = 0; w < 26; w++) {
        cols += '<div class="hcol">'
        for (var d = 0; d < 7; d++) {
          var cell = heatmap.days[w * 7 + d]
          if (!cell || cell.future) cols += '<i class="hc fut"></i>'
          else {
            var cls = 'hc l' + cell.level +
              (cell.day === heatmap.today ? ' today' : '') +
              (selectedDay && cell.day === selectedDay ? ' sel' : '')
            cols += '<i class="' + cls + '" data-day="' + cell.day + '" title="' + esc(isoDate(cell.day) + ' · ' + fmtMetric(cell.value)) + '"></i>'
          }
        }
        cols += '</div>'
      }
      return monthsHtml + '<div class="hgrid">' + daysRail + '<div class="heat">' + cols + '</div></div>'
    }
  }
})()
