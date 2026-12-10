/* HackRF Monitor - 前端 */
'use strict';

// =====================================================================
// 工具
// =====================================================================
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = ['#3fb6ff', '#ff7b54', '#3ccf8e', '#c77dff', '#ffd166', '#ef476f', '#06d6a0', '#8ecae6', '#f4a261', '#b5e48c'];

function fmt(v, d = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  if (typeof v !== 'number') return String(v);
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtHz(hz) {
  if (hz === null || hz === undefined) return '-';
  const a = Math.abs(hz);
  if (a >= 1e9) return fmt(hz / 1e9, 3).replace(/\.?0+$/, '') + ' GHz';
  if (a >= 1e6) return fmt(hz / 1e6, 3).replace(/\.?0+$/, '') + ' MHz';
  if (a >= 1e3) return fmt(hz / 1e3, 2).replace(/\.?0+$/, '') + ' kHz';
  return fmt(hz, 0) + ' Hz';
}
function fmtBytes(b) {
  if (b === null || b === undefined) return '-';
  if (b >= 1e9) return fmt(b / 1e9, 2) + ' GB';
  if (b >= 1e6) return fmt(b / 1e6, 2) + ' MB';
  if (b >= 1e3) return fmt(b / 1e3, 1) + ' kB';
  return b + ' B';
}
function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtDur(s) {
  if (s === null || s === undefined) return '-';
  if (s < 1) return fmt(s * 1000, 0) + ' ms';
  if (s < 60) return fmt(s, 2) + ' s';
  return `${Math.floor(s / 60)}m ${fmt(s % 60, 1)}s`;
}
function toast(msg, cls = '') {
  const d = document.createElement('div');
  d.className = cls;
  d.textContent = msg;
  $('#toast').appendChild(d);
  setTimeout(() => d.remove(), cls === 'err' ? 8000 : 4000);
}
async function api(path, opts = {}) {
  const o = { ...opts };
  if (o.body && typeof o.body !== 'string' && !(o.body instanceof FormData)) {
    o.body = JSON.stringify(o.body);
    o.headers = { 'Content-Type': 'application/json' };
  }
  const r = await fetch(path, o);
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) {
    let msg = (data && data.error) || data;
    if (typeof msg === 'string') { try { msg = JSON.parse(msg).error || msg; } catch (e) { /* plain */ } }
    throw new Error(msg || r.statusText);
  }
  return data;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem('hrfmon.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('hrfmon.' + k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
};
function fftSize(rbw) {
  let n = Math.floor(20000000 / rbw);
  if (n < 4 || n > 8180) return null;
  while ((n + 4) % 8) n++;
  return n;
}
function adjRange(a, b) {
  a = +a; b = +b;
  if (!(b > a)) return null;
  const steps = 1 + Math.floor((b - a - 1) / 20);
  return [a, a + steps * 20, steps];
}
function table(el, cols, rows, opts = {}) {
  // cols: [{k, t, num, f(row), cls(row)}]
  if (!rows || !rows.length) { el.innerHTML = `<tr><td class="empty">${opts.empty || '無資料'}</td></tr>`; return; }
  let h = '<thead><tr>' + cols.map((c) => `<th class="${c.num ? 'num' : ''}">${c.t}</th>`).join('') + '</tr></thead><tbody>';
  rows.forEach((r, i) => {
    h += `<tr data-i="${i}" class="${opts.rowCls ? opts.rowCls(r) : ''}">` + cols.map((c) => {
      const v = c.f ? c.f(r) : r[c.k];
      const cls = (c.num ? 'num ' : '') + (c.cls ? c.cls(r) : '');
      return `<td class="${cls}">${v === undefined || v === null ? '-' : v}</td>`;
    }).join('') + '</tr>';
  });
  el.innerHTML = h + '</tbody>';
}
function chips(el, items, selected, { multi = true, onChange } = {}) {
  // items: [{v, t}]
  el.innerHTML = items.map((it) => `<span class="chip ${selected.includes(it.v) ? 'on' : ''}" data-v="${esc(it.v)}">${esc(it.t ?? it.v)}</span>`).join('');
  $$('.chip', el).forEach((c) => c.addEventListener('click', () => {
    if (!multi) $$('.chip', el).forEach((x) => x !== c && x.classList.remove('on'));
    c.classList.toggle('on');
    if (onChange) onChange();
  }));
}
const chipVals = (el) => $$('.chip.on', el).map((c) => c.dataset.v);

// Chart.js 主題
if (window.Chart) {
  Chart.defaults.color = '#8796ab';
  Chart.defaults.borderColor = '#2a3648';
  Chart.defaults.font.size = 11;
  Chart.defaults.animation = false;
  Chart.defaults.maintainAspectRatio = false;
  Chart.defaults.plugins.legend.labels.boxWidth = 12;
}
function makeChart(canvas, cfg) {
  if (canvas._chart) canvas._chart.destroy();
  canvas._chart = new Chart(canvas, cfg);
  return canvas._chart;
}

// =====================================================================
// 全域狀態 & WebSocket
// =====================================================================
const S = {
  wisdom: [],
  jobs: { device: null, cpu: null },
  lastStats: null,
  prevStatsByJob: {},
  rateWin: {},
  rateHist: [],
  sysHist: [],
  device: null,
  info: null,
};
const bus = {};
function on(type, fn) { (bus[type] = bus[type] || []).push(fn); }
function emit(type, msg) { (bus[type] || []).forEach((f) => { try { f(msg); } catch (e) { console.error(e); } }); }

let ws;
function connectWS() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => setPill('#wsPill', 'ok', 'WS 連線');
  ws.onclose = () => { setPill('#wsPill', 'err', 'WS 斷線'); setTimeout(connectWS, 2000); };
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') { emit('frame', parseFrame(ev.data)); return; }
    const m = JSON.parse(ev.data);
    emit(m.type, m);
  };
}
function parseFrame(buf) {
  const dv = new DataView(buf);
  const n = dv.getUint32(4, true);
  return { n, idx: Number(dv.getBigUint64(8, true)), ts: dv.getFloat64(16, true), f0: dv.getFloat64(24, true),
    f1: dv.getFloat64(32, true), data: new Float32Array(buf, 40, n) };
}
function setPill(sel, cls, text, title) {
  const p = $(sel);
  p.className = 'pill ' + cls;
  $('.t', p).textContent = text;
  p.title = title || text;
}

// =====================================================================
// Header：任務 / 系統 / 裝置
// =====================================================================
function updateJobUI() {
  const d = S.jobs.device;
  if (d && d.status === 'running') {
    const pr = d.progress || {};
    const pct = pr.total ? ` ${Math.round(100 * pr.done / pr.total)}%` : '';
    setPill('#jobPill', 'run', `${d.title}${pct} ${pr.text ? '· ' + pr.text : ''}`);
    $('#stopBtn').style.display = '';
  } else {
    setPill('#jobPill', '', '裝置任務：閒置');
    $('#stopBtn').style.display = 'none';
  }
  const c = S.jobs.cpu;
  if (c && c.status === 'running') {
    const pr = c.progress || {};
    $('#cpuJobPill').style.display = '';
    $('#stopCpuBtn').style.display = '';
    setPill('#cpuJobPill', 'run', `${c.title} ${pr.total ? pr.done + '/' + pr.total : ''} ${pr.text || ''}`);
  } else {
    $('#cpuJobPill').style.display = 'none';
    $('#stopCpuBtn').style.display = 'none';
  }
}
on('hello', (m) => {
  S.jobs.device = m.status.jobs.device;
  S.jobs.cpu = m.status.jobs.cpu;
  updateJobUI();
  renderJobHist(m.status.history);
});
on('job', (m) => {
  const j = m.job;
  S.jobs[j.slot] = j;
  updateJobUI();
  if (j.status !== 'running') {
    if (j.status === 'error') toast(`${j.title} 失敗：${j.error}`, 'err');
    else if (j.status === 'done') toast(`${j.title} 完成` + (j.error ? `（${j.error}）` : ''), j.error ? 'err' : 'ok');
    else if (j.status === 'cancelled') toast(`${j.title} 已停止` + (j.error ? `：${j.error}` : ''), j.error ? 'err' : '');
    api('/api/status').then((s) => renderJobHist(s.history)).catch(() => {});
  }
});
$('#stopBtn').onclick = () => api('/api/jobs/stop', { method: 'POST', body: { slot: 'device' } });
$('#stopCpuBtn').onclick = () => api('/api/jobs/stop', { method: 'POST', body: { slot: 'cpu' } });

on('sys', (m) => {
  $('#sysCpu').textContent = fmt(m.cpu, 0) + '%';
  $('#sysTemp').textContent = m.temp ? fmt(m.temp, 1) + '°C' : '-';
  $('#sysMem').textContent = m.mem !== undefined ? fmt(m.mem, 0) + '%' : '-';
  $('#sysLoad').textContent = fmt(m.load, 2);
  S.sysHist.push({ t: Date.now(), cpu: m.cpu, temp: m.temp });
  if (S.sysHist.length > 180) S.sysHist.shift();
  if (m.device) { S.device = m.device; updateDevicePill(); }
  if (isPage('dash')) drawSysChart();
});
function updateDevicePill() {
  const d = S.device;
  if (!d) return;
  const others = (d.holders || []).filter((h) => !h.ours);
  const ours = (d.holders || []).filter((h) => h.ours);
  if (!d.present) setPill('#devPill', 'err', 'HackRF 未連接');
  else if (others.length) setPill('#devPill', 'warn', `HackRF 被其他程式佔用 (PID ${others.map((h) => h.pid).join(',')})`, others.map((h) => h.cmd).join('\n'));
  else if (ours.length) setPill('#devPill', 'run', 'HackRF 監控系統使用中');
  else setPill('#devPill', 'ok', `HackRF 可用${d.speed ? ' · USB ' + d.speed + 'M' : ''}`);
  const bb = $('#busyBanner');
  if (others.length) {
    bb.innerHTML = `<div class="panel mb" style="border-color:var(--warn)"><b style="color:var(--warn)">⚠ HackRF 目前被其他程式佔用</b>
      <div class="hint">本系統的 sweep / IQ / 測試需要獨佔裝置，佔用期間執行將會失敗 (Resource busy)。請先停止下列程式：</div>
      ${others.map((h) => `<div class="holder">PID ${h.pid}: ${esc(h.cmd)}</div>`).join('')}</div>`;
  } else bb.innerHTML = '';
}

// =====================================================================
// 導覽
// =====================================================================
function isPage(p) { return $('#page-' + p).classList.contains('active'); }
function showPage(p) {
  if (!$('#page-' + p)) p = 'dash';
  $$('.page').forEach((x) => x.classList.toggle('active', x.id === 'page-' + p));
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === p));
  if (location.hash !== '#' + p) history.replaceState(null, '', '#' + p);
  emit('page', p);
}
$$('#nav button').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.page)));

// =====================================================================
// 總覽
// =====================================================================
async function loadInfo(refresh) {
  try {
    const info = await api('/api/info' + (refresh ? '?refresh=1' : ''));
    S.info = info;
    S.device = { present: info.usb.length > 0, holders: info.holders, speed: info.usb[0] && info.usb[0].speed };
    updateDevicePill();
    renderInfo();
  } catch (e) { toast('查詢裝置失敗：' + e.message, 'err'); }
}
function kv(el, pairs) {
  el.innerHTML = pairs.filter((p) => p[1] !== undefined && p[1] !== null && p[1] !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('') || '<dd class="muted">無資料</dd>';
}
function renderInfo() {
  const i = S.info;
  if (!i) return;
  const h = i.hackrf || {};
  const b = (h.boards || [])[0] || {};
  const u = i.usb[0] || {};
  const st = h.ok ? '<span class="good">正常</span>' : (h.busy ? '<span class="bad">裝置忙碌 (無法讀取韌體資訊)</span>' : `<span class="bad">${esc(h.error || h.stderr || '讀取失敗')}</span>`);
  kv($('#devInfo'), [
    ['狀態', st + (i.hackrf_note ? `<div class="hint">${esc(i.hackrf_note)}</div>` : '')],
    ['產品', esc(u.product || '-')], ['製造商', esc(u.manufacturer)],
    ['序號', esc(b['Serial number'] || u.serial)], ['Board ID', esc(b['Board ID Number'])],
    ['硬體版本', esc(b['Hardware Revision'])], ['MCU Part ID', esc(b['Part ID Number'])],
    ['USB', u.vid ? `${u.vid}:${u.pid} · ${u.speed} Mbps · bus ${u.busnum} dev ${u.devnum}` : '未偵測到'],
    ['Opera Cake', esc(b['Opera Cake found, address'])], ['CPLD checksum', esc(b['CPLD checksum'])],
  ]);
  const notes = (b.notes || []).join('<br>');
  kv($('#verInfo'), [
    ['韌體版本', esc(b['Firmware Version'] || '-')], ['USB API', esc(b['USB API'])],
    ['hackrf tools', esc(h.tools_version)], ['libhackrf', esc(h.lib_version)],
    ['USB 裝置版本 (bcd)', esc(u.version)], ['FFTW', esc((i.fftw_version || '').replace('fftw-wisdom tool for ', ''))],
    ['hrfmon_sweep', i.tools && i.tools.hrfmon_sweep ? '<span class="good">已建置</span>' : '<span class="bad">未建置 (請執行 make)</span>'],
    ['hrfmon_fft', i.tools && i.tools.hrfmon_fft ? '<span class="good">已建置</span>' : '<span class="bad">未建置</span>'],
    ['備註', notes],
  ]);
  const s = i.system || {};
  kv($('#hostInfo'), [['機型', esc(s.model)], ['OS', esc(s.os)], ['Kernel', esc(s.kernel)], ['架構', esc(s.machine)],
    ['CPU 核心', s.cpus], ['Python', esc(s.python)], ['主機名稱', esc(s.hostname)], ['查詢時間', fmtTime(h.time)]]);
  $('#rawInfo').textContent = h.raw || '';
}
$('#refreshInfo').onclick = () => loadInfo(true);

function renderJobHist(hist) {
  table($('#jobHist'), [
    { t: '任務', f: (r) => esc(r.title) },
    { t: '狀態', f: (r) => `<span class="${r.status === 'done' ? 'good' : r.status === 'error' ? 'bad' : ''}">${r.status}</span>` },
    { t: '開始', f: (r) => fmtTime(r.started).slice(11) },
    { t: '耗時', num: true, f: (r) => fmtDur(r.ended - r.started) },
    { t: '結果', f: (r) => r.result_id ? (r.kind === 'iq' ? `<a href="#iq" data-iq="${r.result_id}">檢視</a>` : `<a href="#history" data-rid="${r.result_id}">檢視</a>`) : esc(r.error || '') },
  ], hist || [], { empty: '尚無任務' });
  $$('#jobHist a[data-rid]').forEach((a) => a.addEventListener('click', () => setTimeout(() => openResult(a.dataset.rid), 50)));
  $$('#jobHist a[data-iq]').forEach((a) => a.addEventListener('click', () => setTimeout(() => { showPage('iq'); showIq(a.dataset.iq); }, 50)));
}

// 速度 (來自 sweep 統計)
function statsDerived(m) {
  const st = m.stats;
  const prev = S.prevStatsByJob[m.job];
  let cpu = null;
  if (prev && st.elapsed > prev.elapsed) {
    cpu = 100 * ((st.cpu_user_s + st.cpu_sys_s) - (prev.cpu_user_s + prev.cpu_sys_s)) / (st.elapsed - prev.elapsed);
  }
  S.prevStatsByJob[m.job] = st;
  // 即時速度：以至少 2 秒 (或 3 個 sweep 週期) 的視窗計算，避免 sweep 比統計間隔慢時在 0 與 2x 之間跳動
  const win = (S.rateWin[m.job] = S.rateWin[m.job] || []);
  win.push({ e: st.elapsed, s: st.sweeps });
  const span = Math.max(2, 3 * (st.sweep_ms_last || 0) / 1000);
  while (win.length > 2 && st.elapsed - win[1].e >= span) win.shift();
  const inst = win.length > 1 && st.elapsed > win[0].e ? (st.sweeps - win[0].s) / (st.elapsed - win[0].e) : st.rate;
  const fftLoad = st.elapsed > 0 ? 100 * st.fft_total_s / st.elapsed : null;
  return { ...st, inst_rate: inst, cpu, fftLoad };
}
function speedTiles(el, d, span) {
  el.innerHTML = [
    ['平均 sweep 速度', fmt(d.rate, 2), 'sweeps/s', true],
    ['即時 sweep 速度', fmt(d.inst_rate, 2), 'sweeps/s'],
    ['掃描速度', span ? fmt(d.rate * span / 1000, 2) : '-', 'GHz/s'],
    ['累計 sweeps', fmt(d.sweeps, 0), ''],
    ['USB 傳輸', fmt(d.usb_MBps, 2), 'MB/s'],
    ['每次 sweep', fmt(d.sweep_ms_last, 1), 'ms'],
    ['FFT 平均', fmt(d.fft_avg_us, 2), 'µs'],
    ['FFT 佔用', fmt(d.fftLoad, 1), '%'],
    ['行程 CPU', fmt(d.cpu, 0), '%'],
    ['已執行', fmt(d.elapsed, 1), 's'],
  ].map(([l, v, u, big]) => `<div class="tile ${big ? 'big' : ''}"><div class="l">${l}</div><div class="v">${v}<small>${u}</small></div></div>`).join('');
}
let currentSpan = 0;
on('sweep_init', (m) => {
  currentSpan = (m.init.ranges || []).reduce((a, r) => a + (r[1] - r[0]), 0);
  S.lastInit = m.init;
});
on('sweep_stats', (m) => {
  const d = statsDerived(m);
  S.lastStats = d;
  S.rateHist.push({ t: Date.now(), rate: d.inst_rate, avg: d.rate, usb: d.usb_MBps });
  if (S.rateHist.length > 240) S.rateHist.shift();
  speedTiles($('#speedTiles'), d, currentSpan);
  $('#speedSrc').textContent = `來源：${m.tag === 'live' ? '即時 Sweep' : m.tag === 'test' ? '效能測試' + (m.series ? ' · ' + m.series + ' @ ' + m.x : '') : '任務串' + (m.task ? ' · ' + m.task : '')}`;
  if (isPage('dash')) drawRateCharts();
  if (m.tag === 'live' || isPage('sweep')) speedTiles($('#liveTiles'), d, currentSpan);
});
function lineCfg(datasets, yTitle, extra = {}) {
  return {
    type: 'line',
    data: { datasets },
    options: {
      parsing: false, normalized: true,
      scales: { x: { type: 'linear', ticks: { callback: (v) => new Date(v).toLocaleTimeString('zh-TW', { hour12: false }) , maxTicksLimit: 6 } },
        y: { title: { display: !!yTitle, text: yTitle }, beginAtZero: true }, ...(extra.scales || {}) },
      elements: { point: { radius: 0 }, line: { borderWidth: 1.5 } },
      plugins: { legend: { position: 'top', align: 'end' } },
    },
  };
}
function drawRateCharts() {
  const c1 = $('#chRate');
  const ds1 = [{ label: '即時 sweeps/s', data: S.rateHist.map((p) => ({ x: p.t, y: p.rate })), borderColor: COLORS[0] },
    { label: '平均 sweeps/s', data: S.rateHist.map((p) => ({ x: p.t, y: p.avg })), borderColor: COLORS[1] }];
  if (!c1._chart) makeChart(c1, lineCfg(ds1, 'sweeps/s'));
  else { c1._chart.data.datasets[0].data = ds1[0].data; c1._chart.data.datasets[1].data = ds1[1].data; c1._chart.update('none'); }
  const c2 = $('#chUsb');
  const d2 = S.rateHist.map((p) => ({ x: p.t, y: p.usb }));
  if (!c2._chart) makeChart(c2, lineCfg([{ label: 'USB MB/s', data: d2, borderColor: COLORS[2] }], 'MB/s'));
  else { c2._chart.data.datasets[0].data = d2; c2._chart.update('none'); }
}
function drawSysChart() {
  const c = $('#chSys');
  const a = S.sysHist.map((p) => ({ x: p.t, y: p.cpu }));
  const b = S.sysHist.map((p) => ({ x: p.t, y: p.temp }));
  if (!c._chart) {
    const cfg = lineCfg([{ label: 'CPU %', data: a, borderColor: COLORS[0], yAxisID: 'y' },
      { label: '溫度 °C', data: b, borderColor: COLORS[1], yAxisID: 'y1' }], 'CPU %');
    cfg.options.scales.y.max = 100;
    cfg.options.scales.y1 = { position: 'right', title: { display: true, text: '°C' }, grid: { drawOnChartArea: false } };
    makeChart(c, cfg);
  } else { c._chart.data.datasets[0].data = a; c._chart.data.datasets[1].data = b; c._chart.update('none'); }
}
on('page', (p) => { if (p === 'dash') { drawRateCharts(); drawSysChart(); } });

// =====================================================================
// 共用：Sweep 設定表單
// =====================================================================
const RBW_PRESETS = [5000000, 2000000, 1000000, 500000, 200000, 100000, 50000, 20000, 10000, 5000, 2445];
function wisdomOptions(sel, withNone = true) {
  return (withNone ? '<option value="">(不使用 wisdom)</option>' : '') +
    S.wisdom.map((w) => `<option value="${esc(w.name)}" ${w.name === sel ? 'selected' : ''}>${esc(w.name)}${w.meta && w.meta.level ? ' · ' + w.meta.level : ''}</option>`).join('');
}
function refreshWisdomSelects() {
  $$('select.wisdomSel').forEach((s) => { const v = s.value; s.innerHTML = wisdomOptions(v, s.dataset.none !== '0'); s.value = v; });
}
function buildSweepForm(el, opts = {}) {
  const hide = new Set(opts.hide || []);
  const f = (k, html, cls = '') => (hide.has(k) ? '' : `<div class="${cls}" data-f="${k}">${html}</div>`);
  el.innerHTML = `<div class="form">
    ${f('start', '<label class="field"><span>起始頻率 (MHz)</span><input type="number" data-k="start" value="2400" min="0" max="7230"></label>')}
    ${f('stop', '<label class="field"><span>結束頻率 (MHz)</span><input type="number" data-k="stop" value="2500" min="1" max="7250"></label>')}
    ${f('extra', '<label class="field"><span>額外頻段 (選填，如 5700:5900, 900:930)</span><input type="text" data-k="extra" placeholder=""></label>', 'full')}
    ${f('rbw', `<label class="field"><span>RBW 頻率解析度 (Hz)</span><select data-k="rbw">${RBW_PRESETS.map((r) => `<option value="${r}" ${r === 100000 ? 'selected' : ''}>${fmtHz(r)}</option>`).join('')}<option value="custom">自訂…</option></select></label>`)}
    ${f('rbwc', '<label class="field"><span>自訂 RBW (Hz)</span><input type="number" data-k="rbw_custom" min="2445" max="5000000" placeholder="2445 ~ 5000000"></label>')}
    ${f('lna', `<label class="field"><span>LNA 增益 (dB)</span><select data-k="lna">${[0, 8, 16, 24, 32, 40].map((g) => `<option ${g === 16 ? 'selected' : ''}>${g}</option>`).join('')}</select></label>`)}
    ${f('vga', `<label class="field"><span>VGA 增益 (dB)</span><select data-k="vga">${Array.from({ length: 32 }, (_, i) => i * 2).map((g) => `<option ${g === 20 ? 'selected' : ''}>${g}</option>`).join('')}</select></label>`)}
    ${f('amp', '<label class="chk"><input type="checkbox" data-k="amp">RF Amp (+14 dB)</label>')}
    ${f('antenna', '<label class="chk"><input type="checkbox" data-k="antenna">天線供電</label>')}
    ${f('engine', `<label class="field"><span>FFT 引擎</span><select data-k="engine"><option value="fftw">FFTW</option><option value="builtin">內建 FFT (不使用 FFTW)</option><option value="none">不做 FFT (純接收)</option></select></label>`)}
    ${f('plan', `<label class="field"><span>FFTW plan 等級</span><select data-k="plan"><option>estimate</option><option selected>measure</option><option>patient</option><option>exhaustive</option></select></label>`)}
    ${f('wisdom', `<label class="field"><span>FFTW wisdom</span><select data-k="wisdom" class="wisdomSel">${wisdomOptions('')}</select></label>`, 'full')}
    ${f('sweeps', '<label class="field"><span>Sweep 次數 (0 = 不限)</span><input type="number" data-k="sweeps" value="0" min="0"></label>')}
    ${f('duration', '<label class="field"><span>執行時間 秒 (0 = 不限)</span><input type="number" data-k="duration" value="0" min="0" step="0.5"></label>')}
    ${f('max_points', '<label class="field"><span>顯示點數上限</span><input type="number" data-k="max_points" value="2048" min="64" max="16384"></label>')}
    ${f('fps', '<label class="field"><span>畫面更新率上限 (fps)</span><input type="number" data-k="fps" value="10" min="1" max="60"></label>')}
    ${f('save', '<label class="chk"><input type="checkbox" data-k="save">另存檔案 (hackrf_sweep -B 格式)</label>', 'full')}
    <div class="full calc" data-calc></div>
    <div class="full hint warn" data-warn></div>
  </div>`;
  const q = (k) => $(`[data-k="${k}"]`, el);
  const upd = () => {
    const c = api_get();
    const calc = $('[data-calc]', el);
    const warn = $('[data-warn]', el);
    const rbwc = $('[data-f="rbwc"]', el);
    if (rbwc) rbwc.style.display = q('rbw') && q('rbw').value === 'custom' ? '' : 'none';
    const eng = q('engine') ? q('engine').value : 'fftw';
    ['plan', 'wisdom'].forEach((k) => { const x = $(`[data-f="${k}"]`, el); if (x) x.style.display = eng === 'fftw' ? '' : 'none'; });
    const n = fftSize(c.rbw);
    let msg = '';
    let w = '';
    if (!n) w = 'RBW 需介於 2445 ~ 5,000,000 Hz';
    let span = 0;
    for (const r of c.ranges || []) {
      const a = adjRange(r[0], r[1]);
      if (!a) { w = '頻率範圍錯誤'; break; }
      if (+r[1] > 7250) w = '結束頻率不可超過 7250 MHz';
      span += a[1] - a[0];
    }
    if (n && c.ranges) {
      const ar = c.ranges.map((r) => adjRange(r[0], r[1])).filter(Boolean);
      msg = `FFT N=${n} · 實際 bin ${fmtHz(20e6 / n)} · ${ar.map((a) => `${a[0]}-${a[1]} MHz (${a[2]} 步${a[1] !== +c.ranges.find((r) => +r[0] === a[0])[1] ? '，對齊 20 MHz' : ''})`).join(', ')} · 每 sweep ${fmt(span / 20 * n, 0)} bins`;
    }
    if (eng === 'fftw' && n >= 2004 && c.plan !== 'estimate' && !c.wisdom) w += (w ? '；' : '') + `N=${n} 且未指定 wisdom：${c.plan} plan 建立可能需數十秒`;
    if (calc) calc.textContent = msg;
    if (warn) warn.textContent = w;
    if (opts.onChange) opts.onChange(c);
  };
  function api_get() {
    const c = {};
    if (q('start')) {
      c.ranges = [[+q('start').value, +q('stop').value]];
      const ex = q('extra') ? q('extra').value.trim() : '';
      if (ex) ex.split(/[,;\s]+/).forEach((s) => { const m = s.match(/^(\d+)\s*[:-]\s*(\d+)$/); if (m) c.ranges.push([+m[1], +m[2]]); });
      c.ranges.sort((a, b) => a[0] - b[0]);
    }
    if (q('rbw')) c.rbw = q('rbw').value === 'custom' ? +(q('rbw_custom').value || 0) : +q('rbw').value;
    for (const k of ['lna', 'vga', 'sweeps', 'duration', 'max_points', 'fps']) if (q(k)) c[k] = +q(k).value;
    for (const k of ['amp', 'antenna', 'save']) if (q(k)) c[k] = q(k).checked;
    for (const k of ['engine', 'plan', 'wisdom']) if (q(k)) c[k] = q(k).value;
    return c;
  }
  function set(c) {
    if (!c) return;
    if (c.ranges && q('start')) {
      q('start').value = c.ranges[0][0]; q('stop').value = c.ranges[0][1];
      if (q('extra')) q('extra').value = c.ranges.slice(1).map((r) => `${r[0]}:${r[1]}`).join(', ');
    }
    if (c.rbw !== undefined && q('rbw')) {
      if (RBW_PRESETS.includes(+c.rbw)) q('rbw').value = c.rbw;
      else { q('rbw').value = 'custom'; q('rbw_custom').value = c.rbw; }
    }
    for (const k of ['lna', 'vga', 'sweeps', 'duration', 'max_points', 'fps', 'engine', 'plan']) if (q(k) && c[k] !== undefined) q(k).value = c[k];
    if (q('wisdom') && c.wisdom !== undefined) {
      if (c.wisdom && !$$('option', q('wisdom')).some((o) => o.value === c.wisdom)) q('wisdom').insertAdjacentHTML('beforeend', `<option value="${esc(c.wisdom)}">${esc(c.wisdom)} (不存在)</option>`);
      q('wisdom').value = c.wisdom;
    }
    for (const k of ['amp', 'antenna', 'save']) if (q(k) && c[k] !== undefined) q(k).checked = !!c[k];
    upd();
  }
  el.addEventListener('input', upd);
  el.addEventListener('change', upd);
  if (opts.defaults) set(opts.defaults);
  upd();
  return { get: api_get, set, update: upd, el };
}
function buildIqForm(el, defaults) {
  const bws = [1.75, 2.5, 3.5, 5, 5.5, 6, 7, 8, 9, 10, 12, 14, 15, 20, 24, 28];
  el.innerHTML = `
    <label class="field"><span>中心頻率 (MHz)</span><input type="number" data-k="freq_mhz" value="2440" step="0.001"></label>
    <label class="field"><span>取樣率 (Msps)</span><select data-k="sample_rate_msps">${[2, 4, 5, 8, 10, 12.5, 16, 20].map((r) => `<option ${r === 10 ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
    <label class="field"><span>擷取時間 (秒)</span><input type="number" data-k="duration" value="1" min="0.01" step="0.1"></label>
    <label class="field"><span>基頻濾波器 (MHz)</span><select data-k="bb_bw_mhz"><option value="">自動</option>${bws.map((b) => `<option>${b}</option>`).join('')}</select></label>
    <label class="field"><span>LNA 增益 (dB)</span><select data-k="lna">${[0, 8, 16, 24, 32, 40].map((g) => `<option ${g === 16 ? 'selected' : ''}>${g}</option>`).join('')}</select></label>
    <label class="field"><span>VGA 增益 (dB)</span><select data-k="vga">${Array.from({ length: 32 }, (_, i) => i * 2).map((g) => `<option ${g === 20 ? 'selected' : ''}>${g}</option>`).join('')}</select></label>
    <label class="chk"><input type="checkbox" data-k="amp">RF Amp</label>
    <label class="chk"><input type="checkbox" data-k="antenna">天線供電</label>
    <div class="full calc" data-calc></div>`;
  if (!el.classList.contains('form')) el.classList.add('form');
  const q = (k) => $(`[data-k="${k}"]`, el);
  const get = () => ({
    freq_mhz: +q('freq_mhz').value, sample_rate_msps: +q('sample_rate_msps').value, duration: +q('duration').value,
    bb_bw_mhz: q('bb_bw_mhz').value ? +q('bb_bw_mhz').value : null, lna: +q('lna').value, vga: +q('vga').value,
    amp: q('amp').checked, antenna: q('antenna').checked,
  });
  const upd = () => { const c = get(); $('[data-calc]', el).textContent = `${fmt(c.sample_rate_msps * c.duration * 1e6, 0)} 樣本 · ${fmtBytes(2 * c.sample_rate_msps * c.duration * 1e6)} · 預期 ${fmt(2 * c.sample_rate_msps, 1)} MB/s`; };
  const set = (c) => {
    if (!c) return;
    for (const k of ['freq_mhz', 'sample_rate_msps', 'duration', 'lna', 'vga']) if (c[k] !== undefined && c[k] !== null) q(k).value = c[k];
    q('bb_bw_mhz').value = c.bb_bw_mhz || '';
    q('amp').checked = !!c.amp; q('antenna').checked = !!c.antenna;
    upd();
  };
  el.addEventListener('input', upd);
  el.addEventListener('change', upd);
  set(defaults);
  upd();
  return { get, set };
}

// =====================================================================
// 頻譜 / 瀑布圖
// =====================================================================
function makeLut() {
  const stops = [[0, 0, 0, 0], [0.15, 0, 0, 80], [0.35, 0, 90, 200], [0.55, 0, 200, 200], [0.7, 120, 230, 40], [0.85, 255, 200, 0], [0.95, 255, 60, 0], [1, 255, 255, 255]];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const a = stops[k], b = stops[k + 1];
    const u = (t - a[0]) / (b[0] - a[0]);
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * u;
  }
  return lut;
}
class Spectrum {
  constructor(spec, wf, info) {
    this.spec = spec; this.wf = wf; this.info = info;
    this.lut = makeLut();
    this.paused = false;
    this.mouseX = null;
    this.lo = -100; this.hi = -20;
    this.reset();
    spec.addEventListener('mousemove', (e) => { const r = spec.getBoundingClientRect(); this.mouseX = e.clientX - r.left; this.dirty = true; });
    spec.addEventListener('mouseleave', () => { this.mouseX = null; this.dirty = true; });
    const loop = () => { if (this.dirty && isPage('sweep')) this.draw(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }
  reset() {
    this.cur = null; this.max = null; this.avg = null; this.n = 0; this.frames = 0;
    this.off = null; this.dirty = true;
  }
  push(fr) {
    if (this.paused) return;
    if (!this.cur || fr.n !== this.n || fr.f0 !== this.f0 || fr.f1 !== this.f1) {
      this.n = fr.n; this.f0 = fr.f0; this.f1 = fr.f1;
      // 對齊 20 MHz 後結束頻率可能略超過 7250 MHz；最後一步調諧仍 ≤ 7250 MHz，該段有資料，照常顯示
      this.fEnd = fr.f1;
      this.nv = fr.n;
      this.cur = new Float32Array(fr.n); this.max = new Float32Array(fr.n).fill(-200); this.avg = null;
      this.off = document.createElement('canvas'); this.off.width = fr.n; this.off.height = 240;
      this.offCtx = this.off.getContext('2d');
      this.offCtx.fillStyle = '#000'; this.offCtx.fillRect(0, 0, fr.n, 240);
      this.rowImg = this.offCtx.createImageData(fr.n, 1);
    }
    this.cur.set(fr.data);
    if (!this.avg) this.avg = Float32Array.from(fr.data);
    for (let i = 0; i < fr.n; i++) {
      const v = fr.data[i];
      if (v > this.max[i]) this.max[i] = v;
      this.avg[i] = Number.isFinite(this.avg[i]) ? this.avg[i] * 0.85 + v * 0.15 : v;
    }
    this.frames++;
    this.idx = fr.idx;
    this.updateRange(false);
    // 瀑布圖新增一列
    const ctx = this.offCtx;
    ctx.drawImage(this.off, 0, 0, this.n, 239, 0, 1, this.n, 239);
    const px = this.rowImg.data;
    const span = this.hi - this.lo || 1;
    for (let i = 0; i < this.n; i++) {
      let t = (fr.data[i] - this.lo) / span;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const k = Math.round(t * 255) * 3;
      px[i * 4] = this.lut[k]; px[i * 4 + 1] = this.lut[k + 1]; px[i * 4 + 2] = this.lut[k + 2]; px[i * 4 + 3] = 255;
    }
    ctx.putImageData(this.rowImg, 0, 0);
    this.dirty = true;
  }
  // dB 範圍：自動模式下，上限涵蓋所有顯示中的曲線 (即時 / max hold / 平均)
  updateRange(instant) {
    if (!$('#spAuto').checked) { this.lo = +$('#spMin').value; this.hi = +$('#spMax').value; return; }
    if (!this.cur) return;
    const s = Array.from(this.cur.subarray(0, this.nv)).filter(Number.isFinite).sort((a, b) => a - b);
    if (!s.length) return;
    let top = s[s.length - 1];
    const scan = (arr) => { for (let i = 0; i < this.nv; i++) if (Number.isFinite(arr[i]) && arr[i] > top) top = arr[i]; };
    if ($('#spShowMax').checked) scan(this.max);
    if ($('#spShowAvg').checked && this.avg) scan(this.avg);
    const lo = Math.floor(s[Math.floor(s.length * 0.05)] / 5) * 5 - 10;
    const hi = Math.ceil(top / 5) * 5 + 5;
    if (instant || this.frames < 3) { this.lo = lo; this.hi = hi; }
    else {
      // 超出範圍時立即擴大，範圍過大時才緩慢縮小，確保曲線不被裁切
      this.hi = hi > this.hi ? hi : this.hi * 0.95 + hi * 0.05;
      this.lo = lo < this.lo ? lo : this.lo * 0.95 + lo * 0.05;
    }
    $('#spMin').value = Math.round(this.lo);
    $('#spMax').value = Math.round(this.hi);
  }
  fit(c) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return dpr;
  }
  draw() {
    this.dirty = false;
    const c = this.spec, dpr = this.fit(c), g = c.getContext('2d');
    const W = c.width, H = c.height, L = 46 * dpr, B = 22 * dpr, T = 8 * dpr, R = 8 * dpr;
    g.fillStyle = '#070a0f'; g.fillRect(0, 0, W, H);
    g.font = `${11 * dpr}px ui-monospace, monospace`;
    const pw = W - L - R, ph = H - T - B;
    const lo = this.lo, hi = this.hi;
    const yOf = (v) => T + ph * (1 - (v - lo) / (hi - lo));
    // y grid
    g.strokeStyle = '#1d2735'; g.fillStyle = '#8796ab'; g.lineWidth = 1;
    const ystep = (hi - lo) > 80 ? 20 : 10;
    for (let v = Math.ceil(lo / ystep) * ystep; v <= hi; v += ystep) {
      const y = yOf(v); g.beginPath(); g.moveTo(L, y); g.lineTo(W - R, y); g.stroke();
      g.fillText(v.toFixed(0), 4 * dpr, y + 4 * dpr);
    }
    if (!this.cur) {
      g.fillStyle = '#8796ab'; g.fillText('等待資料…', L + 10 * dpr, T + 20 * dpr);
      this.drawWf(L, R);
      return;
    }
    // x grid
    const f0 = this.f0 / 1e6, f1 = this.fEnd / 1e6, fs = f1 - f0;
    const raw = fs / 8, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const xstep = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
    for (let f = Math.ceil(f0 / xstep) * xstep; f <= f1; f += xstep) {
      const x = L + pw * (f - f0) / fs;
      g.beginPath(); g.moveTo(x, T); g.lineTo(x, T + ph); g.stroke();
      g.fillText(+f.toFixed(3) + '', x - 14 * dpr, H - 6 * dpr);
    }
    const n = this.nv;
    const plot = (arr, color, lw) => {
      g.strokeStyle = color; g.lineWidth = lw * dpr; g.beginPath();
      let pen = false;
      for (let i = 0; i < n; i++) {
        const v = arr[i];
        if (!Number.isFinite(v) || v < -190) { pen = false; continue; } // 無資料 → 斷線
        const x = L + pw * (i + 0.5) / n;
        const y = yOf(v);
        if (!pen) { g.moveTo(x, y); pen = true; } else g.lineTo(x, y);
      }
      g.stroke();
    };
    g.save(); g.beginPath(); g.rect(L, T, pw, ph); g.clip();
    if ($('#spShowMax').checked) plot(this.max, 'rgba(255,123,84,.75)', 1);
    if ($('#spShowAvg').checked && this.avg) plot(this.avg, '#3ccf8e', 1.2);
    if ($('#spShowCur').checked) plot(this.cur, '#3fb6ff', 1.2);
    g.restore();
    // 游標
    let infoTxt = `#${this.idx} · ${fmt(f0, 1)}–${fmt(f1, 1)} MHz · ${n} 點`;
    if (this.mouseX !== null) {
      const mx = this.mouseX * dpr;
      if (mx >= L && mx <= W - R) {
        const i = Math.min(n - 1, Math.max(0, Math.floor((mx - L) / pw * n)));
        const f = f0 + fs * (i + 0.5) / n;
        g.strokeStyle = 'rgba(255,255,255,.4)'; g.beginPath(); g.moveTo(mx, T); g.lineTo(mx, T + ph); g.stroke();
        infoTxt = `${fmt(f, 3)} MHz · ${fmt(this.cur[i], 1)} dB (max ${fmt(this.max[i], 1)})`;
      }
    }
    this.info.textContent = infoTxt;
    this.drawWf(L / dpr, R / dpr);
    // 峰值
    if (this.frames % 3 === 0 || !this._peaks) this._peaks = this.peaks(5);
    $('#peakList').textContent = this._peaks.map((p) => `${fmt(p.f, 3)} MHz (${fmt(p.v, 1)} dB)`).join('  ·  ') || '-';
  }
  drawWf(Lcss, Rcss) {
    const c = this.wf, dpr = this.fit(c), g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height);
    if (!this.off) return;
    g.imageSmoothingEnabled = false;
    g.drawImage(this.off, 0, 0, this.nv, this.off.height, Lcss * dpr, 0, c.width - (Lcss + Rcss) * dpr, c.height);
  }
  peaks(k) {
    if (!this.cur) return [];
    const a = this.cur, n = this.nv, out = [];
    const minSep = Math.max(2, Math.floor(n / 50));
    const idx = Array.from({ length: n }, (_, i) => i).filter((i) => (i === 0 || a[i] >= a[i - 1]) && (i === n - 1 || a[i] >= a[i + 1]));
    idx.sort((x, y) => a[y] - a[x]);
    for (const i of idx) {
      if (!Number.isFinite(a[i])) continue;
      if (out.every((p) => Math.abs(p.i - i) > minSep)) out.push({ i, v: a[i], f: (this.f0 + (this.fEnd - this.f0) * (i + 0.5) / n) / 1e6 });
      if (out.length >= k) break;
    }
    return out;
  }
}
const spectrum = new Spectrum($('#specCanvas'), $('#wfCanvas'), $('#specInfo'));
on('frame', (fr) => spectrum.push(fr));
on('page', (p) => { if (p === 'sweep') spectrum.dirty = true; });
$('#spReset').onclick = () => spectrum.reset();
$('#spPause').onclick = (e) => { spectrum.paused = !spectrum.paused; e.target.textContent = spectrum.paused ? '繼續畫面' : '暫停畫面'; };
$$('#spShowCur,#spShowMax,#spShowAvg,#spAuto,#spMin,#spMax').forEach((x) => x.addEventListener('change', () => { spectrum.updateRange(true); spectrum.dirty = true; }));
window.addEventListener('resize', () => { spectrum.dirty = true; });

// =====================================================================
// 即時 Sweep 頁
// =====================================================================
const liveForm = buildSweepForm($('#liveForm'), { defaults: store.get('liveCfg', null), onChange: (c) => store.set('liveCfg', c) });
$('#liveStart').onclick = async () => {
  try {
    const c = liveForm.get();
    await api('/api/sweep/start', { method: 'POST', body: c });
    spectrum.reset();
    $('#liveSummary').innerHTML = '<div class="empty">執行中…</div>';
  } catch (e) { toast(e.message, 'err'); }
};
$('#liveStop').onclick = () => api('/api/jobs/stop', { method: 'POST', body: { slot: 'device' } });
on('sweep_error', (m) => toast('Sweep 錯誤：' + (m.ev.msg || ''), 'err'));
on('sweep_summary', (m) => {
  const x = m.metrics;
  $('#liveSummary').innerHTML = metricsKv(x) + (m.save_path ? `<div class="hint mt">已儲存：${esc(m.save_path)}</div>` : '');
  loadSweepFiles();
});
function metricsKv(x) {
  const pairs = [
    ['結果', x.ok ? '<span class="good">成功</span>' : `<span class="bad">${esc(x.error || x.reason || '失敗')}</span>`],
    ['引擎', `${esc(x.engine)}${x.engine === 'fftw' ? ' / ' + esc(x.plan) : ''} (${esc(x.fft_impl || '')})`],
    ['Wisdom', x.engine === 'fftw' ? `${esc(x.wisdom || '無')} · ${x.wisdom_hit ? '<span class="good">命中</span>' : '未命中'}` : '-'],
    ['RBW / FFT N', `${fmtHz(x.rbw)} → N=${x.fft_size} (bin ${fmtHz(x.bin_width)})`],
    ['頻寬', `${x.span_mhz} MHz · ${(x.ranges || []).map((r) => r.join('-')).join(', ')}`],
    ['Sweeps', `${fmt(x.sweeps, 0)} 次 / ${fmt(x.elapsed_s, 2)} s`],
    ['Sweep 速度', `<b>${fmt(x.rate, 3)}</b> sweeps/s · ${fmt(x.sweep_ms, 2)} ms/sweep <span class="muted">(單次 min ${fmt(x.sweep_ms_min, 1)} / max ${fmt(x.sweep_ms_max, 1)}，受 USB 批次傳輸影響)</span>`],
    ['掃描速度', `${fmt(x.scan_mhz_s, 1)} MHz/s · ${fmt((x.bins_per_s || 0) / 1e6, 2)} M bins/s`],
    ['USB', `${fmt(x.usb_MBps, 2)} MB/s`],
    ['FFT', `${fmt(x.fft_avg_us, 2)} µs/次 · 佔 ${fmt(x.fft_load_pct, 1)}% 時間 · callback ${fmt(x.cb_load_pct, 1)}%`],
    ['CPU', `${fmt(x.cpu_pct, 1)} %`],
    ['啟動耗時', `plan ${fmt(x.plan_ms, 1)} ms · 開啟裝置 ${fmt(x.open_ms, 1)} ms · 到開始串流 ${fmt(x.setup_ms, 1)} ms`],
    ['總耗時', fmtDur(x.wall_s)],
  ];
  return `<dl class="kv">${pairs.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
}
async function loadSweepFiles() {
  const rows = await api('/api/sweepfiles').catch(() => []);
  table($('#sweepFiles'), [
    { t: '檔名', f: (r) => `<span class="mono">${esc(r.name)}</span>` },
    { t: '大小', num: true, f: (r) => fmtBytes(r.bytes) },
    { t: '時間', f: (r) => fmtTime(r.mtime) },
    { t: '', f: (r) => `<a class="btn sm" href="/api/sweepfiles/${encodeURIComponent(r.name)}">下載</a> <button class="btn sm danger" data-del="${esc(r.name)}">刪除</button>` },
  ], rows, { empty: '尚無檔案' });
  $$('#sweepFiles [data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('刪除 ' + b.dataset.del + '？')) return;
    await api('/api/sweepfiles/' + encodeURIComponent(b.dataset.del), { method: 'DELETE' });
    loadSweepFiles();
  }));
}
$('#sweepFilesRefresh').onclick = loadSweepFiles;

// =====================================================================
// IQ 頁
// =====================================================================
const iqForm = buildIqForm($('#iqForm'), store.get('iqCfg', null));
$('#iqForm').addEventListener('change', () => store.set('iqCfg', iqForm.get()));
let iqRates = [];
$('#iqStart').onclick = async () => {
  try {
    iqRates = [];
    await api('/api/iq/capture', { method: 'POST', body: iqForm.get() });
    $('#iqLive').textContent = '擷取中…';
    $('#iqProg').style.width = '0';
  } catch (e) { toast(e.message, 'err'); }
};
$('#iqStop').onclick = () => api('/api/jobs/stop', { method: 'POST', body: { slot: 'device' } });
on('iq_progress', (m) => {
  iqRates.push(m);
  const c = iqForm.get();
  const total = c.sample_rate_msps * c.duration * 2;
  const got = iqRates.reduce((a, r) => a + r.MB, 0);
  $('#iqProg').style.width = Math.min(100, 100 * got / total) + '%';
  $('#iqLive').textContent = `${fmt(m.MBps, 1)} MB/s · 平均功率 ${fmt(m.power_dbfs, 1)} dBFS` + (m.overruns !== undefined ? ` · overruns ${m.overruns}` : '');
});
on('iq_done', (m) => {
  $('#iqProg').style.width = '100%';
  $('#iqLive').textContent = m.ok ? '完成' : '失敗';
  loadIqList();
  showIq(m.id);
});
async function showIq(id) {
  let d;
  try { d = await api('/api/iq/' + id); } catch (e) { toast(e.message, 'err'); return; }
  const a = d.analysis || {};
  $('#iqTitle').textContent = `${d.id} · ${fmtHz(d.freq_hz)} @ ${fmt(d.sample_rate / 1e6, 2)} Msps`;
  $('#iqTiles').innerHTML = [
    ['樣本數', fmt(d.samples, 0), ''], ['檔案大小', fmtBytes(d.bytes), ''],
    ['傳輸時間', fmt(d.transfer_s, 3), 's'],
    ['平均速度', fmt(d.avg_MBps, 2), 'MB/s', true], ['預期速度', fmt(d.expected_MBps, 1), 'MB/s'],
    ['Overruns', d.overruns, ''], ['平均功率', fmt(a.power_dbfs, 1), 'dBFS'],
    ['峰值頻率', fmt(a.peak_freq_mhz, 4), 'MHz'], ['峰值', fmt(a.peak_db, 1), 'dB'],
    ['DC (I/Q)', `${fmt(a.dc_i, 3)}/${fmt(a.dc_q, 3)}`, ''], ['IQ 增益差', fmt(a.iq_gain_imbalance_db, 2), 'dB'],
    ['削波', fmt(a.clip_pct, 3), '%'],
  ].map(([l, v, u, big]) => `<div class="tile ${big ? 'big' : ''}"><div class="l">${l}</div><div class="v">${v}<small>${u}</small></div></div>`).join('') +
    (d.ok ? '' : `<div class="tile" style="grid-column:1/-1"><div class="l bad">錯誤</div><pre class="raw">${esc((d.log || []).slice(-6).join('\n'))}</pre></div>`);
  if (!a.psd_db) return;
  makeChart($('#chIqPsd'), {
    type: 'line',
    data: { datasets: [{ label: 'PSD (dB)', data: a.psd_freq_mhz.map((f, i) => ({ x: f, y: a.psd_db[i] })), borderColor: COLORS[0] }] },
    options: { parsing: false, elements: { point: { radius: 0 }, line: { borderWidth: 1 } }, plugins: { legend: { display: false } },
      scales: { x: { type: 'linear', title: { display: true, text: 'MHz' } }, y: { title: { display: true, text: 'dB' } } } },
  });
  makeChart($('#chIqTime'), {
    type: 'line',
    data: { datasets: [{ label: 'I', data: a.time_i.map((v, i) => ({ x: i, y: v })), borderColor: COLORS[0] },
      { label: 'Q', data: a.time_q.map((v, i) => ({ x: i, y: v })), borderColor: COLORS[1] }] },
    options: { parsing: false, elements: { point: { radius: 0 }, line: { borderWidth: 1 } },
      scales: { x: { type: 'linear', title: { display: true, text: '樣本' } }, y: { min: -1, max: 1 } } },
  });
  makeChart($('#chIqConst'), {
    type: 'scatter',
    data: { datasets: [{ label: 'IQ', data: a.const_i.map((v, i) => ({ x: v, y: a.const_q[i] })), backgroundColor: 'rgba(63,182,255,.35)', pointRadius: 1.2 }] },
    options: { parsing: false, plugins: { legend: { display: false } }, scales: { x: { min: -1, max: 1, title: { display: true, text: 'I' } }, y: { min: -1, max: 1, title: { display: true, text: 'Q' } } } },
  });
  const rates = d.rates || [];
  makeChart($('#chIqRate'), {
    type: 'bar',
    data: { labels: rates.map((_, i) => i + 1 + 's'), datasets: [{ label: 'MB/s', data: rates.map((r) => r.MBps), backgroundColor: COLORS[2] },
      { label: '預期', type: 'line', data: rates.map(() => d.expected_MBps), borderColor: COLORS[1], borderDash: [4, 4], pointRadius: 0 }] },
    options: { scales: { y: { beginAtZero: true } } },
  });
}
async function loadIqList() {
  const rows = await api('/api/iq').catch(() => []);
  table($('#iqList'), [
    { t: 'ID', f: (r) => `<a href="javascript:void 0" data-show="${r.id}" class="mono">${esc(r.id)}</a>` },
    { t: '頻率', f: (r) => fmtHz(r.freq_hz) }, { t: '取樣率', f: (r) => fmt(r.sample_rate / 1e6, 2) + ' Msps' },
    { t: '樣本', num: true, f: (r) => fmt(r.samples, 0) }, { t: 'MB/s', num: true, f: (r) => fmt(r.avg_MBps, 2) },
    { t: 'Overruns', num: true, k: 'overruns' }, { t: '時間', f: (r) => fmtTime(r.time) },
    { t: '', f: (r) => `<a class="btn sm" href="/api/iq/${r.id}/download">下載 .iq</a> <button class="btn sm danger" data-del="${r.id}">刪除</button>` },
  ], rows, { empty: '尚無擷取' });
  $$('#iqList [data-show]').forEach((a) => a.addEventListener('click', () => showIq(a.dataset.show)));
  $$('#iqList [data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('刪除此擷取？')) return;
    await api('/api/iq/' + b.dataset.del, { method: 'DELETE' });
    loadIqList();
  }));
}
$('#iqRefresh').onclick = loadIqList;

// =====================================================================
// FFTW / Wisdom 頁
// =====================================================================
const WZ_RBWS = [2000000, 1000000, 500000, 200000, 100000, 50000, 20000, 10000, 5000, 2445];
chips($('#wzRbwChips'), WZ_RBWS.map((r) => ({ v: String(r), t: fmtHz(r) })), store.get('wzRbws', ['1000000', '200000', '100000', '10000']).map(String), { onChange: wzCalc });
function wzRbws() {
  const a = chipVals($('#wzRbwChips')).map(Number);
  $('#wzRbwCustom').value.split(/[,\s]+/).filter(Boolean).forEach((x) => a.push(+x));
  return a;
}
function wzCalc() {
  const r = wzRbws();
  store.set('wzRbws', chipVals($('#wzRbwChips')));
  const sizes = [...new Set(r.map(fftSize).filter(Boolean))].sort((a, b) => a - b);
  const bad = r.filter((x) => !fftSize(x));
  $('#wzCalc').textContent = `FFT 大小：${sizes.join(', ') || '-'}` + (bad.length ? `  (無效 RBW：${bad.join(',')})` : '');
  const lv = $('#wzLevel').value;
  const big = sizes.filter((n) => n >= 2004).length;
  $('#wzWarn').textContent = lv === 'exhaustive' ? '⚠ exhaustive 等級對大尺寸可能需要數分鐘到數十分鐘。' : lv === 'patient' && big ? '⚠ patient 等級對 N≥2004 可能需要數分鐘。' : lv === 'measure' && big ? '提示：measure 等級對 N≥2004 在 Pi 上約需數十秒。' : '';
}
$('#wzRbwCustom').addEventListener('input', wzCalc);
$('#wzLevel').addEventListener('change', wzCalc);
wzCalc();
let wzPlans = [];
$('#wzBuild').onclick = async () => {
  try {
    wzPlans = [];
    renderWzPlans();
    const body = { level: $('#wzLevel').value, rbws: wzRbws(), name: $('#wzName').value.trim() || undefined,
      base: $('#wzBase').value || undefined, timelimit: $('#wzTl').value || undefined };
    const r = await api('/api/wisdom/build', { method: 'POST', body });
    toast('開始建立 ' + r.name);
  } catch (e) { toast(e.message, 'err'); }
};
$('#wzStop').onclick = () => api('/api/jobs/stop', { method: 'POST', body: { slot: 'cpu' } });
on('wisdom_progress', (m) => {
  const ev = m.ev;
  if (ev.type === 'plan') { wzPlans.push(ev); $('#wzProg').style.width = (100 * ev.index / ev.total) + '%'; renderWzPlans(); }
  if (ev.type === 'start') $('#wzProg').style.width = '2%';
  if (ev.type === 'done') { $('#wzProg').style.width = '100%'; loadWisdom(); }
});
function renderWzPlans() {
  table($('#wzPlans'), [{ t: 'FFT N', num: true, k: 'n' }, { t: 'plan 時間', num: true, f: (r) => fmt(r.ms, 1) + ' ms' },
    { t: '已有 wisdom', f: (r) => (r.had_wisdom ? '是' : '否') }], wzPlans, { empty: '尚未建立' });
}
renderWzPlans();
async function loadWisdom() {
  S.wisdom = await api('/api/wisdom').catch(() => []);
  table($('#wzList'), [
    { t: '檔名', f: (r) => `<span class="mono">${esc(r.name)}</span>` },
    { t: '等級', f: (r) => esc((r.meta && r.meta.level) || (r.meta && r.meta.imported ? '匯入' : '-')) },
    { t: 'FFT 大小', f: (r) => esc(((r.meta && r.meta.sizes) || []).join(', ')) },
    { t: '條目', num: true, k: 'entries' }, { t: '大小', num: true, f: (r) => fmtBytes(r.bytes) },
    { t: '建立耗時', num: true, f: (r) => (r.meta && r.meta.build_s ? fmtDur(r.meta.build_s) : '-') },
    { t: '時間', f: (r) => fmtTime(r.mtime) },
    { t: '', f: (r) => `<a class="btn sm" href="/api/wisdom/${encodeURIComponent(r.name)}/download">匯出</a> <button class="btn sm" data-view="${esc(r.name)}">檢視</button> <button class="btn sm danger" data-del="${esc(r.name)}">刪除</button>` },
  ], S.wisdom, { empty: '尚無 wisdom 檔' });
  $$('#wzList [data-view]').forEach((b) => b.addEventListener('click', async () => {
    $('#wzView').textContent = await api(`/api/wisdom/${encodeURIComponent(b.dataset.view)}/content`);
    $('#wzViewBox').open = true;
  }));
  $$('#wzList [data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('刪除 ' + b.dataset.del + '？')) return;
    await api('/api/wisdom/' + encodeURIComponent(b.dataset.del), { method: 'DELETE' });
    loadWisdom();
  }));
  $('#wzBase').innerHTML = '<option value="">(不合併)</option>' + S.wisdom.map((w) => `<option>${esc(w.name)}</option>`).join('');
  $('#bnWisdom').innerHTML = wisdomOptions($('#bnWisdom').value, false);
  refreshWisdomSelects();
  emit('wisdom_list', S.wisdom);
}
$('#wzRefresh').onclick = loadWisdom;
$('#wzUpload').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const fd = new FormData();
  fd.append('file', f);
  try { await api('/api/wisdom/upload', { method: 'POST', body: fd }); toast('已匯入 ' + f.name, 'ok'); loadWisdom(); } catch (err) { toast(err.message, 'err'); }
  e.target.value = '';
});

// FFT 基準
const BN_VARIANTS = [
  { v: 'builtin', t: '內建 FFT (無 FFTW)', o: { engine: 'builtin' } },
  { v: 'fftw_estimate', t: 'FFTW estimate', o: { engine: 'fftw', plan: 'estimate' } },
  { v: 'fftw_measure', t: 'FFTW measure', o: { engine: 'fftw', plan: 'measure' } },
  { v: 'fftw_patient', t: 'FFTW patient', o: { engine: 'fftw', plan: 'patient' } },
  { v: 'fftw_wis_measure', t: 'FFTW measure + wisdom', o: { engine: 'fftw', plan: 'measure', wis: true } },
  { v: 'fftw_wis_patient', t: 'FFTW patient + wisdom', o: { engine: 'fftw', plan: 'patient', wis: true } },
];
chips($('#bnVariants'), BN_VARIANTS, ['builtin', 'fftw_estimate']);
chips($('#bnRbwChips'), WZ_RBWS.map((r) => ({ v: String(r), t: fmtHz(r) })), ['1000000', '200000', '100000', '20000', '10000', '2445']);
let benchRows = [];
$('#bnRun').onclick = async () => {
  const sel = chipVals($('#bnVariants'));
  const wis = $('#bnWisdom').value;
  const variants = BN_VARIANTS.filter((v) => sel.includes(v.v)).map((v) => {
    const o = { engine: v.o.engine, plan: v.o.plan, label: v.t };
    if (v.o.wis) { if (!wis) return null; o.wisdom = wis; o.label = `${v.t} (${wis})`; }
    return o;
  });
  if (variants.includes(null)) { toast('請先選擇 wisdom 檔', 'err'); return; }
  benchRows = [];
  try {
    await api('/api/fft/bench', { method: 'POST', body: { variants, rbws: chipVals($('#bnRbwChips')).map(Number).sort((a, b) => b - a), iters: +$('#bnIters').value } });
  } catch (e) { toast(e.message, 'err'); }
};
on('bench_point', (m) => { benchRows.push(m.row); renderBench(benchRows, $('#chBench'), $('#bnTable'), $('#bnMetric').value); });
$('#bnMetric').addEventListener('change', () => renderBench(benchRows, $('#chBench'), $('#bnTable'), $('#bnMetric').value));
function renderBench(rows, canvas, tbl, metric) {
  const series = [...new Set(rows.map((r) => r.series))];
  makeChart(canvas, {
    type: 'line',
    data: { datasets: series.map((s, i) => ({ label: s, borderColor: COLORS[i % COLORS.length], backgroundColor: COLORS[i % COLORS.length],
      data: rows.filter((r) => r.series === s).map((r) => ({ x: r.n, y: r[metric] })).sort((a, b) => a.x - b.x) })) },
    options: { parsing: false, scales: { x: { type: 'logarithmic', title: { display: true, text: 'FFT 大小 N' } },
      y: { type: 'logarithmic', title: { display: true, text: metric } } }, elements: { point: { radius: 3 } } },
  });
  if (tbl) {
    table(tbl, [{ t: '項目', k: 'series' }, { t: 'RBW', f: (r) => fmtHz(r.rbw) }, { t: 'N', num: true, k: 'n' }, { t: '實作', k: 'impl' },
      { t: 'plan (ms)', num: true, f: (r) => fmt(r.plan_ms, 2) }, { t: 'wisdom 命中', f: (r) => (r.wisdom_hit ? '是' : '-') },
      { t: '平均 (µs)', num: true, f: (r) => fmt(r.avg_us, 2) }, { t: '最佳 (µs)', num: true, f: (r) => fmt(r.best_us, 2) },
      { t: '每點 ns', num: true, f: (r) => fmt(r.avg_us * 1000 / r.n, 2) }, { t: '迭代', num: true, k: 'iters' }], rows);
  }
}

// =====================================================================
// 效能測試頁
// =====================================================================
const TEST_DESC = {
  rbw_nofftw: '<b>① 不使用 FFTW</b>：在相同頻段下，改變 RBW (FFT 大小)，量測內建 FFT 與「不做 FFT (純接收)」的 sweep 速度。可勾選 FFTW estimate 作為對照組。',
  rbw_fftw: '<b>② 使用 FFTW</b>：改變 RBW，比較不同 plan 等級與是否使用 wisdom 的 sweep 速度與 plan 建立時間。每個系列 = plan 等級 × wisdom。',
  bandwidth: '<b>③ 固定 RBW</b>：改變掃描頻寬 (起始頻率固定)，量測 sweep 速度與掃描速度 (MHz/s) 的變化。',
};
const TEST_METRICS = [
  ['rate', 'Sweep 速度 (sweeps/s)'], ['sweep_ms', '每次 sweep 時間 (ms)'], ['scan_mhz_s', '掃描速度 (MHz/s)'],
  ['bins_per_s', '輸出 bins/s'], ['fft_avg_us', 'FFT 平均時間 (µs)'], ['fft_load_pct', 'FFT 佔用 (%)'],
  ['cpu_pct', '行程 CPU (%)'], ['usb_MBps', 'USB 傳輸 (MB/s)'], ['plan_ms', 'plan 建立 (ms)'], ['setup_ms', '啟動到串流 (ms)'], ['wall_s', '單次總耗時 (s)'],
];
$('#testMetric').innerHTML = TEST_METRICS.map(([k, t]) => `<option value="${k}">${t}</option>`).join('');
let testKind = store.get('testKind', 'rbw_nofftw');
let testCur = null; // {spec, points}
let testForm = null;
function renderTestForm() {
  $$('#testTabs button').forEach((b) => b.classList.toggle('active', b.dataset.t === testKind));
  $('#testDesc').innerHTML = TEST_DESC[testKind];
  const saved = store.get('test.' + testKind, {});
  const el = $('#testForm');
  const isBw = testKind === 'bandwidth';
  el.innerHTML = `
    <fieldset><legend>${isBw ? '頻段' : '頻段 (固定)'}</legend><div class="form">
      ${isBw ? `<label class="field"><span>起始頻率 (MHz)</span><input type="number" data-t="start_mhz" value="${saved.start_mhz ?? 100}"></label>
        <label class="field"><span>RBW (固定)</span><select data-t="rbw">${RBW_PRESETS.map((r) => `<option value="${r}" ${r === (saved.rbw || 100000) ? 'selected' : ''}>${fmtHz(r)}</option>`).join('')}</select></label>`
    : `<label class="field"><span>起始 (MHz)</span><input type="number" data-t="start" value="${saved.start ?? 2400}"></label>
        <label class="field"><span>結束 (MHz)</span><input type="number" data-t="stop" value="${saved.stop ?? 2500}"></label>`}
    </div></fieldset>
    <fieldset class="mt"><legend>${isBw ? '測試頻寬 (MHz)' : '測試 RBW'}</legend>
      <div class="chips" id="tX"></div>
      <label class="field mt"><span>自訂 (逗號分隔)</span><input type="text" data-t="x_custom" value="${esc(saved.x_custom || '')}"></label>
      <div class="calc mt" id="tXCalc"></div></fieldset>
    <fieldset class="mt"><legend>比較系列</legend><div id="tSeries"></div></fieldset>
    <fieldset class="mt"><legend>每個測試點</legend><div class="form">
      <label class="field"><span>Sweep 次數</span><input type="number" data-t="sweeps" value="${saved.sweeps ?? 20}" min="0"></label>
      <label class="field"><span>或時間上限 (秒)</span><input type="number" data-t="duration" value="${saved.duration ?? 5}" min="0" step="0.5"></label>
      <label class="field"><span>重複次數</span><input type="number" data-t="repeats" value="${saved.repeats ?? 1}" min="1"></label>
      <label class="field"><span>點間暫停 (秒)</span><input type="number" data-t="pause" value="${saved.pause ?? 0.3}" min="0" step="0.1"></label>
      <div class="full hint">次數與時間同時設定時，先達到者結束。時間僅計算串流期間 (不含 plan / 開啟裝置)。</div>
    </div></fieldset>
    <fieldset class="mt"><legend>接收設定</legend><div class="form">
      <label class="field"><span>LNA</span><select data-t="lna">${[0, 8, 16, 24, 32, 40].map((g) => `<option ${g === (saved.lna ?? 16) ? 'selected' : ''}>${g}</option>`).join('')}</select></label>
      <label class="field"><span>VGA</span><select data-t="vga">${Array.from({ length: 32 }, (_, i) => i * 2).map((g) => `<option ${g === (saved.vga ?? 20) ? 'selected' : ''}>${g}</option>`).join('')}</select></label>
      <label class="chk"><input type="checkbox" data-t="amp" ${saved.amp ? 'checked' : ''}>RF Amp</label>
      <label class="chk"><input type="checkbox" data-t="antenna" ${saved.antenna ? 'checked' : ''}>天線供電</label>
      <label class="chk full"><input type="checkbox" data-t="live" ${saved.live ? 'checked' : ''}>測試時即時顯示頻譜 (會增加 CPU，影響量測)</label>
    </div></fieldset>`;
  const xItems = isBw ? [20, 40, 60, 100, 200, 500, 1000, 2000, 4000, 6000].map((x) => ({ v: String(x), t: x + ' MHz' }))
    : RBW_PRESETS.map((r) => ({ v: String(r), t: fmtHz(r) }));
  const xDef = isBw ? ['20', '100', '500', '1000', '2000', '6000'] : ['1000000', '500000', '200000', '100000', '50000', '20000', '10000', '5000'];
  chips($('#tX'), xItems, (saved.x || xDef).map(String), { onChange: testCalc });
  const ser = $('#tSeries');
  if (testKind === 'rbw_nofftw') {
    ser.innerHTML = '<div class="chips" id="tEng"></div>';
    chips($('#tEng'), [{ v: 'builtin', t: '內建 FFT' }, { v: 'none', t: '不做 FFT (純接收)' }, { v: 'fftw_est', t: 'FFTW estimate 對照' }], saved.eng || ['builtin', 'none'], { onChange: testCalc });
  } else if (testKind === 'rbw_fftw') {
    ser.innerHTML = `<div class="field"><span>plan 等級</span><div class="chips" id="tPlan"></div></div>
      <div class="field mt"><span>wisdom (可多選；「無」= 每次執行時現場 plan)</span><div class="chips" id="tWis"></div></div>
      <div class="hint mt" id="tSerCount"></div>`;
    chips($('#tPlan'), ['estimate', 'measure', 'patient', 'exhaustive'].map((v) => ({ v })), saved.plans || ['estimate', 'measure'], { onChange: testCalc });
    const wisItems = [{ v: '', t: '無 wisdom' }, ...S.wisdom.map((w) => ({ v: w.name, t: w.name }))];
    chips($('#tWis'), wisItems, saved.wis || [''], { onChange: testCalc });
  } else {
    ser.innerHTML = `<div class="chips" id="tEng"></div>
      <div class="form mt"><label class="field"><span>FFTW plan (FFTW 系列)</span><select data-t="plan">${['estimate', 'measure', 'patient', 'exhaustive'].map((p) => `<option ${p === (saved.plan || 'estimate') ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
      <label class="field"><span>wisdom (FFTW+wisdom 系列)</span><select data-t="wisdom" class="wisdomSel" data-none="0">${wisdomOptions(saved.wisdom || '', false)}</select></label></div>`;
    chips($('#tEng'), [{ v: 'fftw', t: 'FFTW' }, { v: 'fftw_wis', t: 'FFTW + wisdom' }, { v: 'builtin', t: '內建 FFT' }, { v: 'none', t: '不做 FFT' }], saved.eng || ['fftw'], { onChange: testCalc });
  }
  el.oninput = testCalc;
  el.onchange = testCalc;
  testCalc();
}
function readTestForm() {
  const el = $('#testForm');
  const v = {};
  $$('[data-t]', el).forEach((i) => { v[i.dataset.t] = i.type === 'checkbox' ? i.checked : i.value; });
  v.x = chipVals($('#tX'));
  if ($('#tEng')) v.eng = chipVals($('#tEng'));
  if ($('#tPlan')) v.plans = chipVals($('#tPlan'));
  if ($('#tWis')) v.wis = chipVals($('#tWis'));
  return v;
}
function buildTestSpec(v) {
  const xs = [...v.x.map(Number), ...String(v.x_custom || '').split(/[,\s]+/).filter(Boolean).map(Number)];
  const uniq = [...new Set(xs)].filter((x) => x > 0);
  const isBw = testKind === 'bandwidth';
  uniq.sort((a, b) => (isBw ? a - b : b - a));
  const base = { lna: +v.lna, vga: +v.vga, amp: v.amp, antenna: v.antenna, sweeps: +v.sweeps, duration: +v.duration };
  let series = [];
  if (testKind === 'rbw_nofftw') {
    base.ranges = [[+v.start, +v.stop]];
    const m = { builtin: ['內建 FFT', { engine: 'builtin' }], none: ['不做 FFT', { engine: 'none' }], fftw_est: ['FFTW estimate (對照)', { engine: 'fftw', plan: 'estimate', wisdom: '' }] };
    series = (v.eng || []).map((e) => ({ label: m[e][0], overrides: m[e][1] }));
  } else if (testKind === 'rbw_fftw') {
    base.ranges = [[+v.start, +v.stop]];
    for (const p of v.plans || []) for (const w of v.wis || []) series.push({ label: `fftw/${p}${w ? ' + ' + w : ''}`, overrides: { engine: 'fftw', plan: p, wisdom: w } });
  } else {
    base.rbw = +v.rbw;
    const m = { fftw: [`FFTW ${v.plan}`, { engine: 'fftw', plan: v.plan, wisdom: '' }], fftw_wis: [`FFTW ${v.plan} + ${v.wisdom}`, { engine: 'fftw', plan: v.plan, wisdom: v.wisdom }],
      builtin: ['內建 FFT', { engine: 'builtin' }], none: ['不做 FFT', { engine: 'none' }] };
    series = (v.eng || []).filter((e) => e !== 'fftw_wis' || v.wisdom).map((e) => ({ label: m[e][0], overrides: m[e][1] }));
  }
  return { kind: testKind, x_param: isBw ? 'span' : 'rbw', x_values: uniq, series, base, repeats: +v.repeats || 1,
    pause: +v.pause, live: v.live, start_mhz: isBw ? +v.start_mhz : undefined };
}
function testCalc() {
  const v = readTestForm();
  store.set('test.' + testKind, v);
  const spec = buildTestSpec(v);
  let txt = '';
  if (spec.x_param === 'rbw') txt = spec.x_values.map((r) => `${fmtHz(r)}→N=${fftSize(r) || '✗'}`).join(' · ');
  else txt = spec.x_values.map((s) => { const a = adjRange(spec.start_mhz, spec.start_mhz + s); return a ? `${a[0]}-${a[1]}${spec.start_mhz + s > 7250 ? '✗' : ''}` : '✗'; }).join(' · ') + ` MHz · N=${fftSize(spec.base.rbw)}`;
  const total = spec.series.length * spec.x_values.length * spec.repeats;
  const per = spec.base.duration > 0 ? spec.base.duration : null;
  $('#tXCalc').textContent = txt + `  ｜ 共 ${total} 次執行` + (per ? `，約 ${fmtDur(total * (per + 1))} 以上` : '');
}
$$('#testTabs button').forEach((b) => b.addEventListener('click', () => { testKind = b.dataset.t; store.set('testKind', testKind); renderTestForm(); }));
on('wisdom_list', () => { if (testKind !== 'rbw_nofftw') renderTestForm(); });
$('#testRun').onclick = async () => {
  const spec = buildTestSpec(readTestForm());
  if (!spec.series.length) { toast('請至少選擇一個比較系列', 'err'); return; }
  if (!spec.x_values.length) { toast('請至少選擇一個測試點', 'err'); return; }
  try {
    const r = await api('/api/tests/run', { method: 'POST', body: spec });
    testCur = { spec, points: [], jobId: r.job.id, title: r.job.title };
    $('#testCsv').style.display = 'none';
    renderTestResult(testCur, testEls());
  } catch (e) { toast(e.message, 'err'); }
};
$('#testStop').onclick = () => api('/api/jobs/stop', { method: 'POST', body: { slot: 'device' } });
function testEls() { return { canvas: $('#chTest'), agg: $('#testAgg'), pts: $('#testPoints'), metric: $('#testMetric'), xscale: $('#testXScale'), title: $('#testResTitle') }; }
on('test_point', (m) => {
  if (!testCur || testCur.jobId !== m.job) return;
  testCur.points.push(m.point);
  renderTestResult(testCur, testEls());
});
on('job', (m) => {
  const j = m.job;
  if (j.kind === 'test' && j.status === 'running') {
    const p = j.progress;
    $('#testProg').style.width = p.total ? (100 * p.done / p.total) + '%' : '0';
    $('#testProgText').textContent = `${p.done}/${p.total} ${p.text || ''}`;
  }
  if (j.kind === 'test' && j.status !== 'running' && testCur && testCur.jobId === j.id) {
    $('#testProg').style.width = '100%';
    $('#testProgText').textContent = j.status + (j.error ? '：' + j.error : '');
    if (j.result_id) {
      $('#testCsv').href = `/api/results/${j.result_id}/csv`;
      $('#testCsv').style.display = '';
      api('/api/results/' + j.result_id).then((d) => { testCur = { spec: d.config, points: d.points, title: d.title, id: d.id }; renderTestResult(testCur, testEls()); });
    }
  }
});
$('#testMetric').addEventListener('change', () => testCur && renderTestResult(testCur, testEls()));
$('#testXScale').addEventListener('change', () => testCur && renderTestResult(testCur, testEls()));

function aggregate(points) {
  const g = new Map();
  for (const p of points) {
    const k = p.series + '\u0000' + p.x;
    if (!g.has(k)) g.set(k, { series: p.series, x: p.x, ms: [] });
    g.get(k).ms.push(p.m);
  }
  const keys = TEST_METRICS.map((m) => m[0]).concat(['sweeps', 'elapsed_s', 'cb_load_pct']);
  return [...g.values()].map((e) => {
    const ok = e.ms.filter((m) => m.ok);
    const row = { series: e.series, x: e.x, runs: e.ms.length, ok_runs: ok.length };
    for (const k of keys) {
      const vals = ok.map((m) => m[k]).filter((v) => v !== null && v !== undefined);
      if (vals.length) {
        const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
        row[k] = mean;
        if (vals.length > 1) row[k + '_std'] = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
      }
    }
    const ref = ok[0] || e.ms[0] || {};
    for (const k of ['fft_size', 'bin_width', 'span_mhz', 'wisdom_hit', 'fft_impl', 'engine', 'plan', 'total_bins']) row[k] = ref[k];
    if (!ok.length) row.error = ref.error;
    return row;
  });
}
function renderTestResult(cur, els, opts = {}) {
  const spec = cur.spec || {};
  const xp = spec.x_param || 'rbw';
  const metric = els.metric.value;
  const mlabel = (TEST_METRICS.find((m) => m[0] === metric) || [0, metric])[1];
  if (els.title) els.title.textContent = cur.title || '測試結果';
  const agg = opts.agg || aggregate(cur.points || []);
  const series = [...new Set(agg.map((r) => r.series))];
  const xLabel = xp === 'rbw' ? 'RBW (Hz)' : '頻寬 (MHz)';
  makeChart(els.canvas, {
    type: 'line',
    data: { datasets: series.map((s, i) => ({ label: s, borderColor: COLORS[i % COLORS.length], backgroundColor: COLORS[i % COLORS.length],
      data: agg.filter((r) => r.series === s && r[metric] !== undefined).map((r) => ({ x: +r.x, y: r[metric], std: r[metric + '_std'] })).sort((a, b) => a.x - b.x) })) },
    options: {
      parsing: false, elements: { point: { radius: 4 }, line: { borderWidth: 2 } },
      scales: { x: { type: els.xscale.value === 'log' ? 'logarithmic' : 'linear', reverse: xp === 'rbw', title: { display: true, text: xLabel },
        ticks: { callback: (v) => (xp === 'rbw' ? fmtHz(v) : v) } }, y: { beginAtZero: true, title: { display: true, text: mlabel } } },
      plugins: { tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 3)}${c.raw.std ? ' ± ' + fmt(c.raw.std, 3) : ''}` } } },
    },
  });
  table(els.agg, [
    { t: '系列', k: 'series' },
    { t: xp === 'rbw' ? 'RBW' : '頻寬', f: (r) => (xp === 'rbw' ? fmtHz(+r.x) : r.x + ' MHz') },
    { t: 'N', num: true, k: 'fft_size' }, { t: '實作', f: (r) => esc(r.fft_impl || r.engine || '') },
    { t: 'sweeps/s', num: true, f: (r) => fmt(r.rate, 2) + (r.rate_std ? `<span class="muted"> ±${fmt(r.rate_std, 2)}</span>` : '') },
    { t: 'ms/sweep', num: true, f: (r) => fmt(r.sweep_ms, 1) },
    { t: 'MHz/s', num: true, f: (r) => fmt(r.scan_mhz_s, 0) },
    { t: 'FFT µs', num: true, f: (r) => fmt(r.fft_avg_us, 2) },
    { t: 'FFT %', num: true, f: (r) => fmt(r.fft_load_pct, 1) },
    { t: 'CPU %', num: true, f: (r) => fmt(r.cpu_pct, 0) },
    { t: 'USB MB/s', num: true, f: (r) => fmt(r.usb_MBps, 1) },
    { t: 'plan ms', num: true, f: (r) => fmt(r.plan_ms, 1) },
    { t: 'wisdom', f: (r) => (r.engine === 'fftw' ? (r.wisdom_hit ? '<span class="good">命中</span>' : '未命中') : '-') },
    { t: '啟動 ms', num: true, f: (r) => fmt(r.setup_ms, 0) },
    { t: '成功', num: true, f: (r) => `${r.ok_runs}/${r.runs}`, cls: (r) => (r.ok_runs < r.runs ? 'bad' : '') },
    { t: '錯誤', f: (r) => esc(r.error || '') },
  ], agg, { empty: '尚無資料' });
  if (els.pts) {
    table(els.pts, [
      { t: '#', num: true, f: (r) => (cur.points.indexOf(r) + 1) }, { t: '系列', k: 'series' },
      { t: xp === 'rbw' ? 'RBW' : '頻寬', f: (r) => (xp === 'rbw' ? fmtHz(+r.x) : r.x + ' MHz') }, { t: '次', num: true, f: (r) => r.repeat + 1 },
      { t: '狀態', f: (r) => (r.m.ok ? '<span class="good">OK</span>' : `<span class="bad">${esc(r.m.error || r.m.reason || '失敗')}</span>`) },
      { t: 'sweeps', num: true, f: (r) => fmt(r.m.sweeps, 0) }, { t: '時間 s', num: true, f: (r) => fmt(r.m.elapsed_s, 2) },
      { t: 'sweeps/s', num: true, f: (r) => fmt(r.m.rate, 3) }, { t: 'FFT µs', num: true, f: (r) => fmt(r.m.fft_avg_us, 2) },
      { t: 'CPU %', num: true, f: (r) => fmt(r.m.cpu_pct, 0) }, { t: 'plan ms', num: true, f: (r) => fmt(r.m.plan_ms, 1) },
      { t: '總耗時', num: true, f: (r) => fmtDur(r.m.wall_s) },
    ], cur.points || [], { empty: '尚無資料' });
  }
}

// =====================================================================
// 任務串頁
// =====================================================================
let chainTasks = [];
let chainRun = null; // {jobId, records}
function addTask(t) {
  const task = { type: t.type, name: t.name || '', repeat: t.repeat || 1, cfg: t.cfg || {}, collapsed: !!t.collapsed };
  chainTasks.push(task);
  renderTasks();
}
function syncTasks() {
  chainTasks.forEach((t) => {
    if (!t._el) return;
    t.name = $('[data-n="name"]', t._el).value;
    t.repeat = +$('[data-n="repeat"]', t._el).value || 1;
    if (t._form) t.cfg = t._form.get();
    else if (t.type === 'delay') t.cfg = { seconds: +$('[data-n="seconds"]', t._el).value };
  });
}
function renderTasks() {
  syncTasks();
  const box = $('#chTasks');
  box.innerHTML = '';
  if (!chainTasks.length) { box.innerHTML = '<div class="empty">尚無任務，請由左側新增 Sweep / IQ / 延遲</div>'; return; }
  chainTasks.forEach((t, i) => {
    const d = document.createElement('div');
    d.className = 'task' + (t.collapsed ? ' collapsed' : '');
    const badge = { sweep: 'Sweep', iq: 'IQ', delay: '延遲' }[t.type];
    d.innerHTML = `<div class="th"><span class="mono muted">${i + 1}</span><span class="badge ${t.type}">${badge}</span>
      <input type="text" data-n="name" value="${esc(t.name)}" placeholder="任務名稱" style="max-width:220px">
      <span class="hint">重複</span><input type="number" data-n="repeat" value="${t.repeat}" min="1" style="width:64px">
      <span class="hint" data-sum></span><span class="sp" style="flex:1"></span>
      <button class="btn sm" data-a="toggle">${t.collapsed ? '展開' : '收合'}</button><button class="btn sm" data-a="up">↑</button><button class="btn sm" data-a="down">↓</button>
      <button class="btn sm" data-a="dup">複製</button><button class="btn sm danger" data-a="del">✕</button></div><div class="tb"></div>`;
    const tb = $('.tb', d);
    t._form = null;
    if (t.type === 'sweep') {
      if (!t.cfg.sweeps && !t.cfg.duration) t.cfg.sweeps = 10;
      t._form = buildSweepForm(tb, { hide: ['max_points', 'fps'], defaults: t.cfg, onChange: () => sumTask(t, d) });
    } else if (t.type === 'iq') {
      const f = document.createElement('div');
      tb.appendChild(f);
      t._form = buildIqForm(f, t.cfg);
      f.addEventListener('change', () => sumTask(t, d));
    } else {
      tb.innerHTML = `<label class="field" style="max-width:200px"><span>延遲秒數</span><input type="number" data-n="seconds" value="${t.cfg.seconds ?? 1}" min="0" step="0.1"></label>`;
    }
    t._el = d;
    $$('[data-a]', d).forEach((b) => b.addEventListener('click', () => {
      syncTasks();
      const a = b.dataset.a;
      if (a === 'del') chainTasks.splice(i, 1);
      if (a === 'up' && i > 0) [chainTasks[i - 1], chainTasks[i]] = [chainTasks[i], chainTasks[i - 1]];
      if (a === 'down' && i < chainTasks.length - 1) [chainTasks[i + 1], chainTasks[i]] = [chainTasks[i], chainTasks[i + 1]];
      if (a === 'dup') chainTasks.splice(i + 1, 0, JSON.parse(JSON.stringify({ type: t.type, name: t.name + ' (複製)', repeat: t.repeat, cfg: t.cfg })));
      if (a === 'toggle') t.collapsed = !t.collapsed;
      renderTasks();
    }));
    box.appendChild(d);
    sumTask(t, d);
  });
}
function sumTask(t, d) {
  const el = $('[data-sum]', d);
  if (!el || !t._form) return;
  const c = t._form.get();
  if (t.type === 'sweep') el.textContent = `${(c.ranges || []).map((r) => r.join('-')).join(',')} MHz · RBW ${fmtHz(c.rbw)} · ${c.engine}${c.engine === 'fftw' ? '/' + c.plan : ''} · ${c.sweeps ? c.sweeps + ' 次' : ''}${c.duration ? ' ' + c.duration + ' s' : ''}`;
  else el.textContent = `${c.freq_mhz} MHz @ ${c.sample_rate_msps} Msps · ${c.duration} s`;
}
function chainObj() {
  syncTasks();
  return { name: $('#chName').value.trim() || 'chain', loops: +$('#chLoops').value || 1, live: $('#chLive').checked,
    stop_on_error: $('#chStopErr').checked, tasks: chainTasks.map((t) => ({ type: t.type, name: t.name, repeat: t.repeat, cfg: t.cfg })) };
}
function loadChainObj(c) {
  $('#chName').value = c.name || 'chain';
  $('#chLoops').value = c.loops || 1;
  $('#chLive').checked = c.live !== false;
  $('#chStopErr').checked = !!c.stop_on_error;
  chainTasks = [];
  (c.tasks || []).forEach((t) => chainTasks.push({ ...t, collapsed: true }));
  renderTasks();
}
$('#chAddSweep').onclick = () => addTask({ type: 'sweep', name: `Sweep ${chainTasks.length + 1}`, cfg: { ...(liveForm.get()), sweeps: 10, duration: 0 } });
$('#chAddIq').onclick = () => addTask({ type: 'iq', name: `IQ ${chainTasks.length + 1}`, cfg: iqForm.get() });
$('#chAddDelay').onclick = () => addTask({ type: 'delay', name: '延遲', cfg: { seconds: 1 } });
async function loadChains() {
  const list = await api('/api/chains').catch(() => []);
  S.chains = list;
  $('#chSaved').innerHTML = list.length ? list.map((c) => `<option value="${esc(c.name)}">${esc(c.name)} (${(c.tasks || []).length} 任務)</option>`).join('') : '<option value="">(無)</option>';
}
$('#chSave').onclick = async () => {
  try { const r = await api('/api/chains', { method: 'POST', body: chainObj() }); toast('已儲存 ' + r.name, 'ok'); loadChains(); } catch (e) { toast(e.message, 'err'); }
};
$('#chLoad').onclick = () => { const c = (S.chains || []).find((x) => x.name === $('#chSaved').value); if (c) loadChainObj(c); };
$('#chDel').onclick = async () => {
  const n = $('#chSaved').value;
  if (!n || !confirm('刪除任務串 ' + n + '？')) return;
  await api('/api/chains/' + encodeURIComponent(n), { method: 'DELETE' });
  loadChains();
};
$('#chExport').onclick = () => {
  const blob = new Blob([JSON.stringify(chainObj(), null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (chainObj().name || 'chain') + '.json';
  a.click();
};
$('#chImport').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try { loadChainObj(JSON.parse(await f.text())); toast('已匯入', 'ok'); } catch (err) { toast('匯入失敗：' + err.message, 'err'); }
  e.target.value = '';
});
$('#chRun').onclick = async () => {
  const c = chainObj();
  store.set('chainDraft', c);
  try {
    const r = await api('/api/chains/run', { method: 'POST', body: c });
    chainRun = { jobId: r.job.id, records: [], chain: c };
    $('#chCsv').style.display = 'none';
    renderChainResult({ records: [], config: c }, chainEls());
  } catch (e) { toast(e.message, 'err'); }
};
$('#chStop').onclick = () => api('/api/jobs/stop', { method: 'POST', body: { slot: 'device' } });
function chainEls() { return { tiles: $('#chTiles'), gantt: $('#chGantt'), perTask: $('#chPerTask'), records: $('#chRecords') }; }
on('chain_task_start', (m) => {
  if (!chainRun || chainRun.jobId !== m.job) return;
  chainTasks.forEach((t, i) => t._el && t._el.classList.toggle('running', i === m.task_index));
});
on('chain_task_done', (m) => {
  if (!chainRun || chainRun.jobId !== m.job) return;
  chainRun.records.push(m.record);
  renderChainResult({ records: chainRun.records, config: chainRun.chain }, chainEls());
});
on('job', (m) => {
  const j = m.job;
  if (j.kind !== 'chain') return;
  const p = j.progress;
  $('#chProg').style.width = p.total ? (100 * p.done / p.total) + '%' : '0';
  $('#chProgText').textContent = j.status === 'running' ? `${p.done}/${p.total} ${p.text || ''}` : j.status + (j.error ? '：' + j.error : '');
  if (j.status !== 'running') {
    chainTasks.forEach((t) => t._el && t._el.classList.remove('running'));
    if (j.result_id && chainRun && chainRun.jobId === j.id) {
      $('#chCsv').href = `/api/results/${j.result_id}/csv`;
      $('#chCsv').style.display = '';
      api('/api/results/' + j.result_id).then((d) => renderChainResult(d, chainEls()));
    }
  }
});
function chainSummaryJS(records, tasks) {
  // 執行中時的即時摘要 (與後端 chain_summary 對應)
  const total = records.length ? Math.max(...records.map((r) => r.t_end)) : 0;
  const active = records.reduce((a, r) => a + (r.active_s || 0), 0);
  const sw = records.filter((r) => r.type === 'sweep');
  const sweeps = sw.reduce((a, r) => a + ((r.metrics || {}).sweeps || 0), 0);
  const swAct = sw.reduce((a, r) => a + (r.active_s || 0), 0);
  const mhz = sw.reduce((a, r) => a + ((r.metrics || {}).sweeps || 0) * ((r.metrics || {}).span_mhz || 0), 0);
  const per = (tasks || []).map((t, i) => {
    const rs = records.filter((r) => r.task_index === i);
    if (!rs.length) return null;
    const ok = rs.filter((r) => r.ok).map((r) => r.metrics || {});
    const avg = (f) => (ok.length ? ok.reduce((a, m) => a + (f(m) || 0), 0) / ok.length : null);
    return { task_index: i, name: rs[0].name, type: t.type, runs: rs.length, ok_runs: ok.length,
      wall_s_total: rs.reduce((a, r) => a + r.wall_s, 0), wall_s_avg: rs.reduce((a, r) => a + r.wall_s, 0) / rs.length,
      active_s_total: rs.reduce((a, r) => a + (r.active_s || 0), 0),
      rate_avg: t.type === 'sweep' ? avg((m) => m.rate) : null, sweeps_total: t.type === 'sweep' ? ok.reduce((a, m) => a + (m.sweeps || 0), 0) : null,
      scan_mhz_s_avg: t.type === 'sweep' ? avg((m) => m.scan_mhz_s) : null, setup_ms_avg: t.type === 'sweep' ? avg((m) => m.setup_ms) : null,
      plan_ms_avg: t.type === 'sweep' ? avg((m) => m.plan_ms) : null, MBps_avg: t.type === 'iq' ? avg((m) => m.avg_MBps) : null,
      span_mhz: ok[0] && ok[0].span_mhz, rbw: ok[0] && ok[0].rbw, engine: ok[0] && ok[0].engine };
  }).filter(Boolean);
  return { total_s: total, tasks_run: records.length, tasks_ok: records.filter((r) => r.ok).length, active_s: active, overhead_s: total - active,
    efficiency_pct: total ? 100 * active / total : 0, sweeps_total: sweeps, sweep_active_s: swAct, overall_sweep_rate: total ? sweeps / total : 0,
    active_sweep_rate: swAct ? sweeps / swAct : 0, scanned_mhz_total: mhz, overall_scan_mhz_s: total ? mhz / total : 0, per_task: per };
}
function renderChainResult(d, els) {
  const records = d.records || [];
  const tasks = (d.config && d.config.tasks) || [];
  const s = d.summary || chainSummaryJS(records, tasks);
  els.tiles.innerHTML = [
    ['總耗時', fmtDur(s.total_s), '', true], ['任務數', `${s.tasks_ok}/${s.tasks_run}`, '成功'],
    ['串流時間', fmtDur(s.active_s), ''], ['切換/啟動開銷', fmtDur(s.overhead_s), ''], ['時間效率', fmt(s.efficiency_pct, 1), '%'],
    ['總 sweeps', fmt(s.sweeps_total, 0), ''], ['整體 sweep 速度', fmt(s.overall_sweep_rate, 2), 'sweeps/s', true],
    ['串流中 sweep 速度', fmt(s.active_sweep_rate, 2), 'sweeps/s'], ['總掃描量', fmt(s.scanned_mhz_total / 1000, 2), 'GHz'],
    ['整體掃描速度', fmt(s.overall_scan_mhz_s, 1), 'MHz/s'],
  ].map(([l, v, u, big]) => `<div class="tile ${big ? 'big' : ''}"><div class="l">${l}</div><div class="v">${v}<small>${u}</small></div></div>`).join('');
  // Gantt
  const total = Math.max(s.total_s || 0, ...records.map((r) => r.t_end), 0.001);
  els.gantt.innerHTML = records.length ? records.map((r) => {
    const l = 100 * r.t_start / total, w = 100 * r.wall_s / total;
    const act = r.wall_s > 0 ? Math.min(100, 100 * (r.active_s || 0) / r.wall_s) : 0;
    const tip = `${r.name}\n開始 ${fmt(r.t_start, 2)} s，耗時 ${fmt(r.wall_s, 2)} s，串流 ${fmt(r.active_s, 2)} s` + (r.metrics && r.metrics.rate ? `\n${fmt(r.metrics.rate, 2)} sweeps/s` : '') + (r.error ? '\n' + r.error : '');
    return `<div class="gr"><div class="gl">${esc(r.name)}${r.loop ? ' · L' + (r.loop + 1) : ''}</div><div class="gt"><div class="gb ${r.type} ${r.ok ? '' : 'fail'}" style="left:${l}%;width:${w}%" title="${esc(tip)}"><div class="act" style="width:${act}%"></div></div></div></div>`;
  }).join('') + `<div class="gr"><div></div><div class="hint mono" style="display:flex;justify-content:space-between"><span>0 s</span><span>${fmt(total, 2)} s</span></div></div>` : '<div class="empty">尚無資料</div>';
  table(els.perTask, [
    { t: '#', num: true, f: (r) => r.task_index + 1 }, { t: '任務', f: (r) => esc(r.name) }, { t: '類型', k: 'type' },
    { t: '次數', num: true, f: (r) => `${r.ok_runs}/${r.runs}` },
    { t: '總耗時', num: true, f: (r) => fmtDur(r.wall_s_total) }, { t: '平均耗時', num: true, f: (r) => fmtDur(r.wall_s_avg) },
    { t: '串流時間', num: true, f: (r) => fmtDur(r.active_s_total) },
    { t: '佔總時間', num: true, f: (r) => fmt(100 * r.wall_s_total / (s.total_s || 1), 1) + '%' },
    { t: 'sweeps/s', num: true, f: (r) => fmt(r.rate_avg, 2) }, { t: 'sweeps', num: true, f: (r) => fmt(r.sweeps_total, 0) },
    { t: 'MHz/s', num: true, f: (r) => fmt(r.scan_mhz_s_avg, 0) }, { t: '啟動 ms', num: true, f: (r) => fmt(r.setup_ms_avg, 0) },
    { t: 'plan ms', num: true, f: (r) => fmt(r.plan_ms_avg, 1) }, { t: 'IQ MB/s', num: true, f: (r) => fmt(r.MBps_avg, 2) },
    { t: '設定', f: (r) => (r.type === 'sweep' ? `${r.span_mhz} MHz · ${fmtHz(r.rbw)} · ${r.engine}` : '') },
  ], s.per_task || []);
  table(els.records, [
    { t: '#', num: true, f: (r) => r.seq + 1 }, { t: '迴圈', num: true, f: (r) => r.loop + 1 }, { t: '任務', f: (r) => esc(r.name) },
    { t: '狀態', f: (r) => (r.ok ? '<span class="good">OK</span>' : `<span class="bad">${esc(r.error || '失敗')}</span>`) },
    { t: '開始 s', num: true, f: (r) => fmt(r.t_start, 2) }, { t: '耗時 s', num: true, f: (r) => fmt(r.wall_s, 2) },
    { t: '串流 s', num: true, f: (r) => fmt(r.active_s, 2) },
    { t: '速度', num: true, f: (r) => (r.type === 'sweep' ? fmt((r.metrics || {}).rate, 2) + ' sw/s' : r.type === 'iq' ? fmt((r.metrics || {}).avg_MBps, 2) + ' MB/s' : '-') },
    { t: 'sweeps', num: true, f: (r) => fmt((r.metrics || {}).sweeps, 0) },
    { t: '開銷 s', num: true, f: (r) => fmt(r.wall_s - (r.active_s || 0), 2) },
  ], records);
}

// =====================================================================
// 歷史紀錄
// =====================================================================
const KIND_NAME = { rbw_nofftw: 'RBW 無 FFTW', rbw_fftw: 'RBW FFTW', bandwidth: '頻寬', custom: '自訂測試', chain: '任務串', sweep: 'Sweep', fft_bench: 'FFT 基準', wisdom: 'Wisdom' };
async function loadHistory() {
  const kind = $('#hiKind').value;
  const rows = await api('/api/results' + (kind ? '?kind=' + kind : '')).catch(() => []);
  table($('#hiList'), [
    { t: '', f: (r) => (['rbw_nofftw', 'rbw_fftw', 'bandwidth', 'custom'].includes(r.kind) ? `<input type="checkbox" data-cmp="${r.id}">` : '') },
    { t: '類型', f: (r) => KIND_NAME[r.kind] || r.kind }, { t: '標題', f: (r) => `<a href="javascript:void 0" data-open="${r.id}">${esc(r.title)}</a>` },
    { t: '時間', f: (r) => fmtTime(r.created) }, { t: '筆數', num: true, k: 'n' },
  ], rows, { empty: '尚無紀錄' });
  $$('#hiList [data-open]').forEach((a) => a.addEventListener('click', () => openResult(a.dataset.open)));
}
async function openResult(id) {
  showPage('history');
  let d;
  try { d = await api('/api/results/' + id); } catch (e) { toast(e.message, 'err'); return; }
  const v = $('#hiView');
  v.classList.remove('empty');
  const head = `<div class="row mb"><h3 style="margin:0">${esc(d.title)}</h3><span class="sp"></span><span class="hint">${fmtTime(d.created)}</span>
    <a class="btn sm" href="/api/results/${d.id}/csv">CSV</a><a class="btn sm" href="/api/results/${d.id}" download="${d.id}.json">JSON</a>
    <button class="btn sm" id="hiRerun">重新套用設定</button><button class="btn sm danger" id="hiDel">刪除</button></div>`;
  if (d.points) {
    v.innerHTML = head + `<div class="row mb"><select class="hm" style="width:auto">${TEST_METRICS.map(([k, t]) => `<option value="${k}">${t}</option>`).join('')}</select>
      <select class="hx" style="width:auto"><option value="log">X 對數</option><option value="linear">X 線性</option></select></div>
      <div class="chartbox lg"><canvas></canvas></div><h3 class="mt">彙總</h3><div class="tblwrap"><table class="ha"></table></div>
      <h3 class="mt">明細</h3><div class="tblwrap" style="max-height:300px"><table class="hp"></table></div>
      <details class="mt"><summary>測試設定</summary><pre class="raw">${esc(JSON.stringify(d.config, null, 1))}</pre></details>`;
    const els = { canvas: $('canvas', v), agg: $('.ha', v), pts: $('.hp', v), metric: $('.hm', v), xscale: $('.hx', v) };
    const cur = { spec: d.config, points: d.points, title: d.title };
    renderTestResult(cur, els);
    els.metric.onchange = els.xscale.onchange = () => renderTestResult(cur, els);
  } else if (d.records) {
    v.innerHTML = head + `<div class="tiles ct"></div><h3 class="mt">時間軸</h3><div class="gantt cg"></div><h3 class="mt">各任務分析</h3><div class="tblwrap"><table class="cp"></table></div>
      <h3 class="mt">執行明細</h3><div class="tblwrap" style="max-height:300px"><table class="cr"></table></div>`;
    renderChainResult(d, { tiles: $('.ct', v), gantt: $('.cg', v), perTask: $('.cp', v), records: $('.cr', v) });
  } else if (d.rows) {
    v.innerHTML = head + `<div class="row mb"><select class="bm" style="width:auto"><option value="avg_us">平均 µs</option><option value="best_us">最佳 µs</option><option value="plan_ms">plan ms</option></select></div>
      <div class="chartbox lg"><canvas></canvas></div><div class="tblwrap mt"><table class="bt"></table></div>`;
    const draw = () => renderBench(d.rows, $('canvas', v), $('.bt', v), $('.bm', v).value);
    $('.bm', v).onchange = draw;
    draw();
  } else if (d.metrics) {
    v.innerHTML = head + metricsKv(d.metrics) + `<details class="mt"><summary>設定</summary><pre class="raw">${esc(JSON.stringify(d.config, null, 1))}</pre></details>`;
  } else {
    v.innerHTML = head + `<pre class="raw">${esc(JSON.stringify(d.meta || d, null, 1))}</pre>`;
  }
  $('#hiDel').onclick = async () => { if (!confirm('刪除此紀錄？')) return; await api('/api/results/' + d.id, { method: 'DELETE' }); v.innerHTML = ''; v.classList.add('empty'); loadHistory(); };
  $('#hiRerun').onclick = () => {
    if (d.points && d.config) {
      testKind = d.config.kind in TEST_DESC ? d.config.kind : 'rbw_nofftw';
      store.set('testKind', testKind);
      renderTestForm();
      showPage('tests');
      toast('已切換到對應測試頁 (系列設定請確認)');
    } else if (d.records && d.config) { loadChainObj(d.config); showPage('chain'); } else if (d.kind === 'sweep') { liveForm.set(d.config); showPage('sweep'); } else toast('此類紀錄無法重新套用');
  };
}
$('#hiRefresh').onclick = loadHistory;
$('#hiKind').onchange = loadHistory;
$('#hiCompare').onclick = async () => {
  const ids = $$('#hiList [data-cmp]:checked').map((c) => c.dataset.cmp);
  if (ids.length < 1) { toast('請勾選至少一個測試紀錄', 'err'); return; }
  const ds = await Promise.all(ids.map((i) => api('/api/results/' + i)));
  const xps = new Set(ds.map((d) => (d.config || {}).x_param || 'rbw'));
  if (xps.size > 1) { toast('RBW 測試與頻寬測試無法放在同一張圖比較', 'err'); return; }
  const points = [];
  ds.forEach((d) => d.points.forEach((p) => points.push({ ...p, series: `${d.title} [${d.id.slice(-10)}] · ${p.series}` })));
  const v = $('#hiView');
  v.classList.remove('empty');
  v.innerHTML = `<div class="row mb"><h3 style="margin:0">比較 ${ds.length} 筆測試</h3><span class="sp"></span>
    <select class="hm" style="width:auto">${TEST_METRICS.map(([k, t]) => `<option value="${k}">${t}</option>`).join('')}</select>
    <select class="hx" style="width:auto"><option value="log">X 對數</option><option value="linear">X 線性</option></select></div>
    <div class="chartbox lg"><canvas></canvas></div><div class="tblwrap mt"><table class="ha"></table></div>`;
  const els = { canvas: $('canvas', v), agg: $('.ha', v), metric: $('.hm', v), xscale: $('.hx', v) };
  const cur = { spec: { x_param: [...xps][0] }, points, title: '比較' };
  renderTestResult(cur, els);
  els.metric.onchange = els.xscale.onchange = () => renderTestResult(cur, els);
};
on('page', (p) => { if (p === 'history') loadHistory(); if (p === 'iq') loadIqList(); if (p === 'sweep') loadSweepFiles(); if (p === 'chain') loadChains(); if (p === 'fftw') loadWisdom(); });
on('job', (m) => { if (m.job.status !== 'running' && isPage('history')) loadHistory(); });

// =====================================================================
// 啟動
// =====================================================================
(async function init() {
  connectWS();
  await loadWisdom();
  renderTestForm();
  const draft = store.get('chainDraft', null);
  if (draft) loadChainObj(draft); else renderTasks();
  loadInfo(true);
  showPage((location.hash || '#dash').slice(1));
  speedTiles($('#speedTiles'), {}, 0);
  speedTiles($('#liveTiles'), {}, 0);
  try {
    const st = await api('/api/status');
    if (st.last_stats) { $('#speedSrc').textContent = '上次執行'; speedTiles($('#speedTiles'), st.last_stats, 0); }
  } catch (e) { /* ignore */ }
})();
