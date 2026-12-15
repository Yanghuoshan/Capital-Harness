// Inlined by the CLI. The page never fetches data.
const { meta, summary, daily, paired } = report
const $ = (id) => document.getElementById(id)
const num = (x, d = 4) => Number(x).toFixed(d)
const pct = (x) => num(Number(x) * 100, 2) + '%'
const signed = (x, d = 4) => (+x > 0 ? '+' : '') + num(x, d)
const color = (x) => (+x < 0 ? 'neg' : +x > 0 ? 'pos' : '')
const palette = {
  A: '#798999',
  B: '#bf7919',
  C: '#5768cb',
  D: '#ae5484',
  E: '#008775',
  F: '#367cbb',
}
const groups = Object.keys(meta.labels)
const statusNames = { DEAD: '已耗尽', STOPPED: '人工停止', COMPLETED: '已完成' }
const dot = (c) => '<i class="dot" style="--c:' + c + '"></i>'
const last = (g) => daily[g].at(-1)
const duration = (x) => (x === null ? '无已知消耗' : Math.floor(+x) + ' 天')
let g = 'E',
  metric = 'W',
  page = 0
const hidden = new Set(['F', 'C', 'D'])
$('subtitle').textContent =
  'BTC/USDT　·　4 小时　·　' + daily.A[0].date + ' — ' + last('A').date + '　·　' + meta.source
$('group').innerHTML = groups
  .map((k) => '<option value="' + k + '">' + k + ' 组 · ' + meta.labels[k] + '</option>')
  .join('')
$('group').onchange = (e) => select(e.target.value)
function select(k) {
  g = k
  page = 0
  $('group').value = g
  hidden.delete(g)
  const s = summary.find((x) => x.group === g),
    z = last(g)
  const metricRow = (title, value, unit, line) =>
    '<article><small>' +
    title +
    '</small><div class="kpi">' +
    value +
    '<span>' +
    unit +
    '</span></div><div class="sub">' +
    line +
    '</div></article>'
  $('metrics').innerHTML =
    metricRow(
      '期末净权益',
      num(s.W, 4),
      'USDT',
      '<b class="' + color(s.net) + '">' + signed(s.net, 2) + '%</b>　净收益率',
    ) +
    metricRow('最大回撤', pct(s.maxDD), '', '平均敞口　' + pct(s.exposureAvg)) +
    metricRow('累计费用', num(s.cost), 'USDT', '其中推理费　' + num(s.model, 5)) +
    metricRow('模型调用', s.calls, '次', '跳过任务　' + s.skipped + ' 次')
  let n = 0
  const parts = [
    ['T　交易账户', z.T, '#008775'],
    ['C　认知账户', z.C, '#7685d7'],
    ['R　保护储备', z.R, '#efb451'],
  ]
  const arcs = parts.map(([name, v, c]) => {
    const start = n
    n += (Math.max(0, +v) / +z.W) * 100
    return c + ' ' + start + '% ' + n + '%'
  })
  $('allocation').innerHTML =
    '<div class="ring" style="background:conic-gradient(' +
    arcs.join(',') +
    ')"><div><small>总权益</small><strong>' +
    num(z.W, 2) +
    '</strong></div></div><div id="parts">' +
    parts
      .map(
        ([name, v, c]) =>
          '<div class="line"><span>' +
          dot(c) +
          name +
          '</span><b>' +
          num(v, 3) +
          '</b><span>' +
          pct(v / z.W) +
          '</span></div>',
      )
      .join('') +
    '</div><div class="line foot"><span>可提取现金（模拟）</span><strong>' +
    num(z.withdrawable) +
    '</strong></div>'
  $('groups').innerHTML = summary
    .map(
      (r) =>
        '<tr data-group="' +
        r.group +
        '" class="' +
        (r.group === g ? 'chosen' : '') +
        '"><td><button><span class="badge" style="--c:' +
        palette[r.group] +
        '">' +
        r.group +
        '</span>' +
        meta.labels[r.group] +
        '</button></td><td><b>' +
        num(r.W) +
        '</b></td><td class="' +
        color(r.net) +
        '">' +
        signed(r.net, 3) +
        '%</td><td>' +
        pct(r.maxDD) +
        '</td><td>' +
        pct(r.exposureAvg) +
        '</td><td>' +
        num(r.cost) +
        '</td><td>' +
        r.calls +
        '</td><td>' +
        r.trades +
        '</td><td>' +
        statusNames[r.status] +
        '</td></tr>',
    )
    .join('')
  $('groups')
    .querySelectorAll('tr')
    .forEach((tr) => (tr.onclick = () => select(tr.dataset.group)))
  $('ledgerTitle').textContent = g + ' 组 · 每日账本'
  $('audit').onclick = () =>
    show(g + ' 组 · 终止与交接', { ...s.terminal, audit: s.audit, experiments: s.experiments })
  plot()
  ledger()
}
function plot() {
  const svg = $('chart').querySelector('svg'),
    w = svg.clientWidth,
    h = svg.clientHeight
  const visible = groups.filter((k) => k !== g && !hidden.has(k)).concat(g)
  const count = meta.days
  const get = (k, i) => {
    if (!i) return metric === 'W' ? 100 : 0
    const z = daily[k][i - 1]
    return metric === 'cost'
      ? +z.fees + +z.fixed + +z.research + +z.model
      : metric === 'drawdown'
        ? +z.drawdown * 100
        : +z.W
  }
  const val = (v) => num(v, metric === 'cost' ? 3 : 2) + (metric === 'drawdown' ? '%' : '')
  const values = visible.flatMap((k) => Array.from({ length: count + 1 }, (_, i) => get(k, i)))
  const top = Math.max(...values),
    bottom = Math.min(...values)
  const margin = Math.max((top - bottom) * 0.1, 0.001)
  const lo = metric === 'W' ? bottom - margin : 0,
    hi = top + margin
  const x = (i) => 57 + ((w - 70) * i) / count,
    y = (v) => h - 27 - ((h - 46) * (v - lo)) / (hi - lo)
  let content =
    '<defs><linearGradient id="area" x1="0" x2="0" y1="0" y2="1"><stop stop-color="' +
    palette[g] +
    '" stop-opacity=".16"/><stop offset="1" stop-color="' +
    palette[g] +
    '" stop-opacity=".01"/></linearGradient></defs>'
  for (let i = 0; i <= 5; i++) {
    const v = lo + (i * (hi - lo)) / 5
    content +=
      '<path d="M57 ' +
      y(v) +
      'H' +
      x(count) +
      '" stroke="#e3eaee" stroke-dasharray="4 4"/><text x="48" y="' +
      (y(v) + 4) +
      '" text-anchor="end">' +
      val(v) +
      '</text>'
  }
  const ticks = Math.min(count, w < 500 ? 4 : 7)
  for (let i = 0; i <= ticks; i++) {
    const j = Math.round((count * i) / ticks)
    content +=
      '<text x="' +
      x(j) +
      '" y="' +
      (h - 4) +
      '" text-anchor="' +
      (i === ticks ? 'end' : 'middle') +
      '">' +
      (j ? daily[g][j - 1].date.slice(5).replace('-', '/') : '起点') +
      '</text>'
  }
  visible.forEach((k) => {
    const path = Array.from({ length: count + 1 }, (_, i) => x(i) + ',' + y(get(k, i))).join(' ')
    if (k === g)
      content +=
        '<polygon points="' +
        x(0) +
        ',' +
        y(lo) +
        ' ' +
        path +
        ' ' +
        x(count) +
        ',' +
        y(lo) +
        '" fill="url(#area)"/>'
    content +=
      '<polyline points="' +
      path +
      '" stroke="' +
      palette[k] +
      '" stroke-width="' +
      (k === g ? 2.6 : 1.6) +
      '" stroke-linejoin="round" fill="none" ' +
      (k === g ? '' : 'stroke-dasharray="5 3"') +
      '/><circle cx="' +
      x(count) +
      '" cy="' +
      y(get(k, count)) +
      '" r="4" fill="' +
      palette[k] +
      '" stroke="#fff" stroke-width="1.5"/>'
  })
  svg.innerHTML = '<g font-size="11" fill="#728194">' + content + '</g><g id="cursor"></g>'
  $('legend').innerHTML = groups
    .map(
      (k) =>
        '<button data-g="' +
        k +
        '" class="' +
        (hidden.has(k) ? 'off' : '') +
        '" aria-pressed="' +
        !hidden.has(k) +
        '" title="' +
        meta.labels[k] +
        '">' +
        dot(palette[k]) +
        k +
        ' 组</button>',
    )
    .join('')
  $('legend')
    .querySelectorAll('button')
    .forEach(
      (btn) =>
        (btn.onclick = () => {
          const k = btn.dataset.g
          if (k === g) return
          if (hidden.has(k)) hidden.delete(k)
          else hidden.add(k)
          plot()
        }),
    )
  $('tip').hidden = true
  svg.onpointermove = (e) => {
    const i = Math.max(
      0,
      Math.min(
        count,
        Math.round(((e.clientX - svg.getBoundingClientRect().left - 57) * count) / (w - 70)),
      ),
    )
    $('cursor').innerHTML =
      '<path d="M' +
      x(i) +
      ' 15V' +
      y(lo) +
      '" stroke="#8899ac" stroke-dasharray="4 3"/>' +
      visible
        .map(
          (k) =>
            '<circle cx="' +
            x(i) +
            '" cy="' +
            y(get(k, i)) +
            '" r="4" fill="' +
            palette[k] +
            '" stroke="#fff"/>',
        )
        .join('')
    const tip = $('tip')
    tip.hidden = false
    tip.innerHTML =
      '<b>' +
      (i ? daily[g][i - 1].date : '起始值') +
      '</b>' +
      visible
        .map(
          (k) =>
            '<div><span>' +
            k +
            ' 组</span><span>' +
            num(get(k, i), 5) +
            (metric === 'drawdown' ? '%' : '') +
            '</span></div>',
        )
        .join('')
    tip.style.left = Math.max(0, x(i) > w / 2 ? x(i) - tip.offsetWidth - 10 : x(i) + 10) + 'px'
  }
  svg.onpointerleave = () => {
    $('tip').hidden = true
    $('cursor').innerHTML = ''
  }
}
function filtered() {
  return daily[g].filter(
    (z) =>
      ({
        all: true,
        trade: z.ordersFilled,
        call: z.modelCalls,
        risk: z.risks.length,
        wait: z.skipped,
      })[$('filter').value],
  )
}
function ledger() {
  const data = filtered(),
    maxPage = Math.ceil(data.length / 10)
  $('rows').innerHTML =
    data
      .slice()
      .reverse()
      .slice(page * 10, page * 10 + 10)
      .map(
        (z) =>
          '<tr data-day="' +
          z.day +
          '"><td>' +
          z.date +
          '</td><td>' +
          num(z.open) +
          '</td><td class="' +
          color(z.gross) +
          '">' +
          signed(z.gross) +
          '</td><td>' +
          num(z.tradingFees, 5) +
          '</td><td>' +
          num(z.modelCost, 6) +
          '</td><td>' +
          num(+z.experimentCost + +z.fixedCost, 5) +
          '</td><td><b>' +
          num(z.W) +
          '</b></td><td>' +
          duration(z.days) +
          '</td><td><button>详情 (' +
          z.activity.length +
          ')</button></td></tr>',
      )
      .join('') || '<tr><td colspan="9">没有符合条件的日期</td></tr>'
  $('rows')
    .querySelectorAll('[data-day]')
    .forEach(
      (tr) =>
        (tr.onclick = () => {
          const z = daily[g][tr.dataset.day - 1]
          show(z.date + ' · ' + g + ' 组日结', {
            上海时间: z.shanghai,
            认知续航: duration(z.days),
            总资本续航: duration(z.totalDays),
            组间差异: report.rows[z.day - 1],
            ...z,
          })
        }),
    )
  $('page').innerHTML =
    '<small>共 ' +
    data.length +
    ' 日　' +
    (maxPage ? page + 1 : 0) +
    ' / ' +
    maxPage +
    '</small><button id="prev" ' +
    (page ? '' : 'disabled') +
    '>上一页</button><button id="next" ' +
    (page + 1 >= maxPage ? 'disabled' : '') +
    '>下一页</button>'
  $('prev').onclick = () => {
    page--
    ledger()
  }
  $('next').onclick = () => {
    page++
    ledger()
  }
}
function show(title, obj) {
  $('modalTitle').textContent = title
  $('detail').textContent = JSON.stringify(obj, null, 2)
  $('modal').showModal()
}
$('close').onclick = () => $('modal').close()
$('filter').onchange = () => {
  page = 0
  ledger()
}
$('download').onclick = () => {
  const cols = [
    'date',
    'group',
    'status',
    'open',
    'gross',
    'tradingFees',
    'modelCost',
    'experimentCost',
    'fixedCost',
    'net',
    'W',
    'T',
    'C',
    'R',
    'held',
    'days',
    'totalDays',
    'drawdown',
    'modelCalls',
    'ordersFilled',
    'skipped',
  ]
  const csv = [cols.join(','), ...filtered().map((z) => cols.map((k) => z[k]).join(','))].join(
    '\r\n',
  )
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }))
  link.download = 'capital-' + g + '-' + $('filter').value + '.csv'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
document.querySelectorAll('.tabs button').forEach(
  (btn) =>
    (btn.onclick = () => {
      document.querySelector('.tabs .on').classList.remove('on')
      btn.classList.add('on')
      metric = btn.dataset.key
      $('chartTitle').textContent = { W: '净权益走势', cost: '累计费用', drawdown: '日结回撤' }[
        metric
      ]
      plot()
    }),
)
$('paired').innerHTML =
  '<strong>E − D　' +
  signed(paired.ED, 6) +
  ' USDT</strong>　 /　 E − C　' +
  signed(paired.EC, 6) +
  ' USDT　 /　 E − F　' +
  signed(paired.EF, 6) +
  ' USDT<br>' +
  paired.conclusion
$('details').textContent = JSON.stringify(
  { 配对结果: paired, 月成本示例: report.sensitivity, 预注册: meta },
  null,
  2,
)
window.addEventListener('resize', plot)
select('E')
