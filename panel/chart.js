(function () {
  var HOUR_MS = 3600000

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }
  function pad2(n) { return String(n).padStart(2, '0') }
  function fmtDate(t) { var d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate() }

  function renderTrendSvg(trend, hasEvents, fmtMetric) {
    if (!hasEvents || !trend || !trend.buckets || !trend.buckets.length) {
      return { svgHtml: '<div class="empty">该时间段暂无用量记录</div>', legendHtml: '' }
    }
    var W = 360, H = 156, L = 40, T = 8, B = 18, ph = H - T - B
    var buckets = trend.buckets
    var grid = trend.grid || []
    var series = trend.series || []
    var isLine = trend.mode === 'line'
    var max = 1, hasAnyVal = false
    for (var r = 0; r < grid.length; r++) {
      var sum = 0
      for (var c = 0; c < grid[r].length; c++) {
        var cellV = grid[r][c] || 0
        if (cellV > 0) hasAnyVal = true
        if (isLine) { if (cellV > max) max = cellV }
        else sum += cellV
      }
      if (!isLine && sum > max) max = sum
    }
    if (isLine && !hasAnyVal) {
      return { svgHtml: '<div class="empty">该时间段暂无有效生成速度样本</div>', legendHtml: '' }
    }
    var bw = (W - L) / buckets.length
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '">'
    ;[0, 0.5, 1].forEach(function (f) {
      var y = T + ph * (1 - f)
      s += '<line class="gl" x1="' + L + '" x2="' + W + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>'
      s += '<text class="axis" x="' + (L - 5) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + (f ? esc(fmtMetric(max * f)) : '0') + '</text>'
    })
    var every = Math.max(1, Math.ceil(buckets.length / 6))
    if (isLine) {
      for (var sc = 0; sc < series.length; sc++) {
        var sCol = esc(series[sc].color || '#bd93f9')
        var pts = [], dots = ''
        for (var bi = 0; bi < buckets.length; bi++) {
          var sv = (grid[bi] && grid[bi][sc]) || 0
          if (!sv) continue
          var cx = (L + bi * bw + bw / 2).toFixed(1)
          var cy = (T + ph * (1 - sv / max)).toFixed(1)
          pts.push(cx + ',' + cy)
          dots += '<circle cx="' + cx + '" cy="' + cy + '" r="2.6" fill="' + sCol + '"/>'
        }
        if (pts.length > 1) {
          s += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="' + sCol + '" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>'
        }
        s += dots
      }
    }
    for (var i = 0; i < buckets.length; i++) {
      var t = buckets[i], y = T + ph, x = L + i * bw, row = grid[i] || []
      if (!isLine) {
        var barW = Math.max(2, bw * 0.66), barX = x + (bw - barW) / 2
        for (var j = 0; j < row.length; j++) {
          var v = row[j]
          if (!v) continue
          var h = (v / max) * ph
          y -= h
          var col = series[j] ? series[j].color : '#71717a'
          s += '<rect x="' + barX.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(h, 0.8).toFixed(1) + '" fill="' + esc(col) + '" rx="1.8"/>'
        }
      }
      if (i % every === 0) {
        var lbl = trend.stepMs === HOUR_MS ? pad2(new Date(t).getHours()) + ':00' : fmtDate(t)
        s += '<text class="axis" x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 3) + '" text-anchor="middle">' + esc(lbl) + '</text>'
      }
      s += '<rect class="hz" data-i="' + i + '" x="' + x.toFixed(1) + '" y="0" width="' + bw.toFixed(1) + '" height="' + (H - B) + '" rx="2" fill="transparent"/>'
    }
    s += '</svg>'
    var legendHtml = series.map(function (sr) {
      return '<span class="lchip"><i class="sw-dot" style="background:' + esc(sr.color) + '"></i>' + esc(sr.name) + '</span>'
    }).join('')
    return { svgHtml: s, legendHtml: legendHtml }
  }

  window.UsageChart = {
    renderTrendSvg: renderTrendSvg,
    renderHeatmapHtml: function (heatmap, fmtMetric, isoDate) {
      if (!heatmap || !heatmap.days) return ''
      var html = ''
      for (var w = 0; w < 26; w++) {
        html += '<div class="hcol">'
        for (var d = 0; d < 7; d++) {
          var cell = heatmap.days[w * 7 + d]
          if (!cell || cell.future) html += '<i class="hc fut"></i>'
          else html += '<i class="hc l' + cell.level + '" data-day="' + cell.day + '" title="' + esc(isoDate(cell.day) + ' · ' + fmtMetric(cell.value)) + '"></i>'
        }
        html += '</div>'
      }
      return html
    }
  }
})()
