/* ============================================================
   IPC DEBUGGER — APPLICATION LOGIC
   ============================================================ */
'use strict';

// ─── State ────────────────────────────────────────────────────
const state = {
  processes: [],
  channels: [],
  events: [],
  running: false,
  paused: false,
  simInterval: null,
  simTick: 0,
  zoom: 1,
  activeFilter: 'all',
  selectedIpcType: 'pipe',
  stats: {
    pipeBytes: 0, msgqMsgs: 0,
    shMemReads: 0, shMemWrites: 0,
    issues: 0,
  },
  throughputHistory: { pipe: [], msgq: [], shmem: [] },
  MAX_HISTORY: 60,
};

const PROC_COLORS = [
  '#6c63ff','#00d9ff','#ff6b9d','#ff9f43','#00e5a0',
  '#c763ff','#ffdd59','#4ecdc4','#f7797d','#54a0ff',
];

let procIdCounter = 1;
let chanIdCounter = 1;

// ─── DOM refs ─────────────────────────────────────────────────
const $ = (s, ctx = document) => ctx.querySelector(s);
const $$ = (s, ctx = document) => [...ctx.querySelectorAll(s)];

// ─── Clock ────────────────────────────────────────────────────
function updateClock() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  $('#clock').textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}
setInterval(updateClock, 1000);
updateClock();

// ─── Toast ────────────────────────────────────────────────────
function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = msg;
  $('#toast-container').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 300); }, 2800);
}

// ─── Log ──────────────────────────────────────────────────────
function addLog(msg, level = 'info', tag = 'sys', channelType = null) {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const ts = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

  const entry = { ts, msg, level, tag, channelType };
  state.events.push(entry);

  renderLogEntry(entry);
  updateHeaderCounters();
}

function renderLogEntry(entry) {
  if (state.activeFilter !== 'all') {
    const map = { info: 'info', warn: 'warn', error: 'error' };
    if (entry.level !== map[state.activeFilter] && !(state.activeFilter === 'warn' && entry.level === 'warn')) {
      if (state.activeFilter === 'info' && entry.level !== 'info') return;
      if (state.activeFilter === 'warn' && entry.level !== 'warn') return;
      if (state.activeFilter === 'error' && entry.level !== 'error') return;
    }
  }

  const container = $('#log-entries');
  const el = document.createElement('div');
  el.className = `log-entry log-${entry.level}`;
  el.dataset.level = entry.level;

  const tagClass = entry.channelType ? `tag-${entry.channelType}` : 'tag-sys';

  el.innerHTML = `
    <span class="log-time">${entry.ts}</span>
    <span class="log-tag ${tagClass}">${entry.tag.toUpperCase()}</span>
    <span class="log-msg">${entry.msg}</span>
  `;
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;

  // update warn counter
  if (entry.level === 'warn' || entry.level === 'error') {
    state.stats.issues++;
  }
}

function rebuildLog() {
  const container = $('#log-entries');
  container.innerHTML = '';
  state.events.forEach(e => {
    const skip = state.activeFilter !== 'all' && e.level !== state.activeFilter;
    if (!skip) renderLogEntry(e);
  });
}

// ─── Header Counters ──────────────────────────────────────────
function updateHeaderCounters() {
  $('#hdr-proc-count').textContent = state.processes.length;
  $('#hdr-evt-count').textContent = state.events.length;
  const warns = state.events.filter(e => e.level === 'warn' || e.level === 'error').length;
  $('#hdr-warn-count').textContent = warns;
  const dot = $('#hdr-warn-dot');
  if (warns > 0) dot.classList.add('dot-pulse'); else dot.classList.remove('dot-pulse');
}

// ─── Process Manager ──────────────────────────────────────────
function addProcess(name, state_) {
  const color = PROC_COLORS[state.processes.length % PROC_COLORS.length];
  const proc = {
    id: `P${procIdCounter++}`,
    name,
    color,
    state: state_ || 'running',
    blockedBy: null,
    bytesIn: 0, bytesOut: 0,
  };
  state.processes.push(proc);
  renderProcessList();
  updateSelectBoxes();
  updateMetrics();
  drawTopology();
  addLog(`Process "${name}" (${proc.id}) started`, 'info', 'sys');
  toast(`Process ${name} added`, 'ok');
  return proc;
}

function removeProcess(id) {
  const proc = state.processes.find(p => p.id === id);
  if (!proc) return;
  // remove linked channels
  state.channels = state.channels.filter(c => {
    if (c.writerId === id || c.readerId === id) {
      removeChannelSim(c.id);
      return false;
    }
    return true;
  });
  state.processes = state.processes.filter(p => p.id !== id);
  renderProcessList();
  renderChannelList();
  updateSelectBoxes();
  updateMetrics();
  drawTopology();
  addLog(`Process "${proc.name}" (${proc.id}) terminated`, 'warn', 'sys');
  toast(`Process ${proc.name} removed`, 'warn');
}

function renderProcessList() {
  const list = $('#process-list');
  list.innerHTML = '';
  if (state.processes.length === 0) {
    list.innerHTML = '<div class="empty-state">No processes. Click Add.</div>';
    return;
  }
  state.processes.forEach(proc => {
    const el = document.createElement('div');
    el.className = 'process-item';
    el.innerHTML = `
      <div class="proc-color" style="background:${proc.color}"></div>
      <div class="proc-info">
        <div class="proc-name">${proc.name}</div>
        <div class="proc-id">${proc.id}</div>
      </div>
      <span class="proc-state state-${proc.state}">${proc.state}</span>
      <span class="proc-del" data-id="${proc.id}" title="Remove">✕</span>
    `;
    list.appendChild(el);
  });
}

// ─── Channel Creator ──────────────────────────────────────────
function createChannel(opts) {
  const { name, type, writerId, readerId, config } = opts;
  if (!name || !writerId || !readerId) { toast('Please fill all fields', 'warn'); return; }
  if (writerId === readerId) { toast('Writer and Reader must be different', 'warn'); return; }

  const ch = {
    id: `CH${chanIdCounter++}`,
    name, type, writerId, readerId, config,
    status: 'idle',
    bytesTransferred: 0,
    messagesTotal: 0,
    currentLoad: 0,    // 0-100
    errors: 0,
  };
  state.channels.push(ch);
  renderChannelList();
  addChannelSim(ch);
  updateMetrics();
  drawTopology();

  const writer = state.processes.find(p => p.id === writerId);
  const reader = state.processes.find(p => p.id === readerId);
  addLog(`Channel "${name}" (${ch.id}) created: ${writer?.name} → ${reader?.name} [${type}]`, 'info', ch.id, type);
  toast(`Channel "${name}" created`, 'ok');
  return ch;
}

function renderChannelList() {
  const list = $('#channel-list');
  if (state.channels.length === 0) {
    list.innerHTML = '<div class="empty-state">No channels yet. Create one above.</div>';
    return;
  }
  list.innerHTML = '';
  state.channels.forEach(ch => {
    const writer = state.processes.find(p => p.id === ch.writerId);
    const reader = state.processes.find(p => p.id === ch.readerId);
    const icons = { pipe: '🔀', msgqueue: '💬', shmem: '🗃️' };
    const statusClass = ch.status === 'active' ? 'ch-active' : ch.status === 'error' ? 'ch-err' : 'ch-idle';
    const el = document.createElement('div');
    el.className = 'channel-item';
    el.innerHTML = `
      <div class="ch-icon ch-${ch.type === 'msgqueue' ? 'msgq' : ch.type}">
        ${icons[ch.type] || '🔗'}
      </div>
      <div class="ch-info">
        <div class="ch-name">${ch.name}</div>
        <div class="ch-meta">${writer?.name || '?'} → ${reader?.name || '?'} · ${ch.type}</div>
      </div>
      <div class="ch-status ${statusClass}"></div>
    `;
    list.appendChild(el);
  });
}

// ─── Select boxes ─────────────────────────────────────────────
function updateSelectBoxes() {
  $$('#ch-writer, #ch-reader').forEach(sel => {
    const val = sel.value;
    sel.innerHTML = '<option value="">Select process…</option>' +
      state.processes.map(p => `<option value="${p.id}" ${p.id === val ? 'selected' : ''}>${p.name} (${p.id})</option>`).join('');
  });
}

// ─── Metrics ──────────────────────────────────────────────────
function updateMetrics() {
  const pipes = state.channels.filter(c => c.type === 'pipe').length;
  const msgqs = state.channels.filter(c => c.type === 'msgqueue').length;
  const shms  = state.channels.filter(c => c.type === 'shmem').length;

  $('#m-pipes').textContent = pipes;
  $('#m-msgq').textContent  = msgqs;
  $('#m-shmem').textContent = shms;

  $('#m-pipe-bytes').textContent = fmtBytes(state.stats.pipeBytes);
  $('#m-msgq-msgs').textContent  = state.stats.msgqMsgs;
  $('#m-shmem-reads').textContent  = state.stats.shMemReads;
  $('#m-shmem-writes').textContent = state.stats.shMemWrites;

  const issues = state.events.filter(e => e.level === 'warn' || e.level === 'error').length;
  $('#m-issues').textContent = issues;
  $('#m-issue-types').textContent = issues === 0 ? 'All clear' : `${issues} issue(s) detected`;
}

function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}

// ─── Topology Canvas ──────────────────────────────────────────
function drawTopology() {
  const canvas = $('#topology-canvas');
  const empty  = $('#topology-empty');
  if (!canvas) return;

  const ctx = canvas.getContext('2d');
  const W = canvas.offsetWidth || 600;
  const H = 260;
  canvas.width = W;
  canvas.height = H;
  ctx.clearRect(0, 0, W, H);

  if (state.processes.length === 0) {
    canvas.style.display = 'none';
    empty.style.display = 'block';
    return;
  }
  canvas.style.display = 'block';
  empty.style.display = 'none';

  // lay out processes in a circle
  const cx = W / 2, cy = H / 2;
  const r = Math.min(cx, cy) * 0.72;
  const positions = {};
  state.processes.forEach((proc, i) => {
    const angle = (2 * Math.PI * i / state.processes.length) - Math.PI / 2;
    positions[proc.id] = {
      x: cx + r * Math.cos(angle),
      y: cy + r * Math.sin(angle),
    };
  });

  // draw channels (edges)
  const typeColors = { pipe: '#6c63ff', msgqueue: '#00d9ff', shmem: '#ff6b9d' };
  state.channels.forEach(ch => {
    const from = positions[ch.writerId];
    const to   = positions[ch.readerId];
    if (!from || !to) return;

    const color = typeColors[ch.type] || '#8892b0';
    ctx.save();
    ctx.strokeStyle = color + (ch.status === 'active' ? 'cc' : '55');
    ctx.lineWidth = ch.status === 'active' ? 2.5 : 1.5;
    ctx.setLineDash(ch.type === 'shmem' ? [6, 4] : ch.type === 'msgqueue' ? [2, 3] : []);

    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();

    // arrowhead
    if (ch.type !== 'shmem') {
      const dx = to.x - from.x, dy = to.y - from.y;
      const len = Math.sqrt(dx * dx + dy * dy);
      const ux = dx / len, uy = dy / len;
      const ax = to.x - ux * 20, ay = to.y - uy * 20;
      ctx.beginPath();
      ctx.moveTo(ax + uy * 5, ay - ux * 5);
      ctx.lineTo(to.x - ux * 14, to.y - uy * 14);
      ctx.lineTo(ax - uy * 5, ay + ux * 5);
      ctx.fillStyle = color + 'cc';
      ctx.fill();
    }

    // channel label
    const mx = (from.x + to.x) / 2, my = (from.y + to.y) / 2;
    ctx.font = '10px Inter, sans-serif';
    ctx.fillStyle = color + 'cc';
    ctx.textAlign = 'center';
    ctx.fillText(ch.name, mx, my - 6);

    // load indicator on active channels
    if (ch.status === 'active' && ch.currentLoad > 0) {
      const loadColor = ch.currentLoad > 80 ? '#ff4d6a' : ch.currentLoad > 50 ? '#ff9f43' : '#00e5a0';
      ctx.fillStyle = loadColor;
      ctx.font = '9px JetBrains Mono, monospace';
      ctx.fillText(`${ch.currentLoad}%`, mx, my + 8);
    }

    ctx.restore();
  });

  // draw process nodes
  state.processes.forEach(proc => {
    const pos = positions[proc.id];
    if (!pos) return;
    ctx.save();

    // glow for running
    if (proc.state === 'running') {
      ctx.shadowColor = proc.color;
      ctx.shadowBlur = 12;
    }

    // node circle
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, 22, 0, 2 * Math.PI);
    ctx.fillStyle = proc.color + '20';
    ctx.fill();
    ctx.strokeStyle = proc.color;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.shadowBlur = 0;

    // label
    ctx.font = 'bold 10px Inter, sans-serif';
    ctx.fillStyle = '#e8eaf6';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(proc.id, pos.x, pos.y - 5);
    ctx.font = '9px Inter, sans-serif';
    ctx.fillStyle = '#8892b0';
    ctx.fillText(proc.name.substring(0, 7), pos.x, pos.y + 6);

    // state dot
    const dotColor = { running: '#00e5a0', blocked: '#ff4d6a', waiting: '#ffd32a' }[proc.state] || '#8892b0';
    ctx.beginPath();
    ctx.arc(pos.x + 16, pos.y - 16, 5, 0, 2 * Math.PI);
    ctx.fillStyle = dotColor;
    ctx.fill();

    ctx.restore();
  });
}

// ─── Throughput Canvas ────────────────────────────────────────
function drawThroughput() {
  const canvas = $('#throughput-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.offsetWidth || 600;
  const H = 160;
  canvas.width = W;
  canvas.height = H;
  ctx.clearRect(0, 0, W, H);

  const pad = { l: 40, r: 20, t: 15, b: 30 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;

  // Grid
  ctx.strokeStyle = '#252d4a';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + ph * (i / 4);
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(W - pad.r, y);
    ctx.stroke();
  }

  // Y axis label
  const hist = state.throughputHistory;
  const allVals = [...hist.pipe, ...hist.msgq, ...hist.shmem];
  const maxVal = Math.max(1, ...allVals);

  ctx.font = '9px JetBrains Mono, monospace';
  ctx.fillStyle = '#4a5580';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + ph * (1 - i / 4);
    ctx.fillText(fmtBytes(maxVal * i / 4), pad.l - 4, y + 3);
  }

  // X labels (time)
  ctx.textAlign = 'center';
  ctx.fillStyle = '#4a5580';
  const n = hist.pipe.length;
  if (n > 1) {
    [0, Math.floor(n / 2), n - 1].forEach(idx => {
      const x = pad.l + pw * (idx / (state.MAX_HISTORY - 1));
      ctx.fillText(`${idx}s`, x, H - pad.b + 14);
    });
  }

  // Draw lines
  const series = [
    { data: hist.pipe,  color: '#6c63ff' },
    { data: hist.msgq,  color: '#00d9ff' },
    { data: hist.shmem, color: '#ff6b9d' },
  ];
  series.forEach(({ data, color }) => {
    if (data.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';

    // gradient fill
    const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ph);
    grad.addColorStop(0, color + '40');
    grad.addColorStop(1, color + '00');

    ctx.beginPath();
    data.forEach((v, i) => {
      const x = pad.l + pw * (i / (state.MAX_HISTORY - 1));
      const y = pad.t + ph * (1 - v / maxVal);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Fill area
    ctx.lineTo(pad.l + pw * ((data.length - 1) / (state.MAX_HISTORY - 1)), pad.t + ph);
    ctx.lineTo(pad.l, pad.t + ph);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.restore();
  });
}

// ─── Channel Sim Rows ─────────────────────────────────────────
function addChannelSim(ch) {
  const container = $('#channel-sims');
  const empty = container.querySelector('.empty-state');
  if (empty) empty.remove();

  const row = document.createElement('div');
  row.className = 'channel-sim-row';
  row.id = `csim-${ch.id}`;

  const fillClass = ch.type === 'pipe' ? 'fill-pipe' : ch.type === 'msgqueue' ? 'fill-msgq' : 'fill-shmem';
  const writer = state.processes.find(p => p.id === ch.writerId);
  const reader = state.processes.find(p => p.id === ch.readerId);

  row.innerHTML = `
    <div class="csim-label">
      <div class="csim-name">${ch.name}</div>
      <div class="csim-type">${writer?.name || '?'} → ${reader?.name || '?'} (${ch.type})</div>
    </div>
    <div class="csim-track">
      <div class="csim-fill ${fillClass}" id="csim-fill-${ch.id}" style="width:0%">
        <span id="csim-pct-${ch.id}"></span>
      </div>
    </div>
    <div class="csim-stats">
      <div class="csim-bps" id="csim-bps-${ch.id}">0 B/s</div>
      <div class="csim-total" id="csim-total-${ch.id}">0 B total</div>
    </div>
    <div class="csim-actions">
      <button class="btn btn-sm btn-ghost" onclick="sendPacket('${ch.id}')" title="Send packet">▶</button>
      <button class="btn btn-sm btn-ghost" id="csim-toggle-${ch.id}" onclick="toggleChannelSim('${ch.id}')" title="Toggle">⏸</button>
    </div>
  `;
  container.appendChild(row);
}

function removeChannelSim(chId) {
  const el = $(`#csim-${chId}`);
  if (el) el.remove();
  if ($('#channel-sims').children.length === 0) {
    $('#channel-sims').innerHTML = '<div class="empty-state">Create channels first to simulate activity.</div>';
  }
}

function sendPacket(chId) {
  const ch = state.channels.find(c => c.id === chId);
  if (!ch) return;
  const bytes = Math.floor(Math.random() * 2048) + 64;
  processTransfer(ch, bytes);
}

function toggleChannelSim(chId) {
  const ch = state.channels.find(c => c.id === chId);
  if (!ch) return;
  ch._paused = !ch._paused;
  const btn = $(`#csim-toggle-${chId}`);
  if (btn) btn.textContent = ch._paused ? '▶' : '⏸';
}

function processTransfer(ch, bytes) {
  const writer = state.processes.find(p => p.id === ch.writerId);
  const reader = state.processes.find(p => p.id === ch.readerId);

  ch.bytesTransferred += bytes;
  ch.status = 'active';

  if (ch.type === 'pipe') {
    state.stats.pipeBytes += bytes;
    writer && (writer.bytesOut += bytes);
    reader && (reader.bytesIn += bytes);
    const h = state.throughputHistory.pipe;
    if (h.length) h[h.length - 1] += bytes; else h.push(bytes);
    if (bytes > (ch.config.bufferSize || 4096)) {
      ch.errors++;
      ch.status = 'error';
      addLog(`Buffer overflow on "${ch.name}"! ${fmtBytes(bytes)} > ${fmtBytes(ch.config.bufferSize || 4096)}`, 'error', ch.id, 'pipe');
    } else {
      addLog(`Pipe "${ch.name}": ${fmtBytes(bytes)} transferred`, 'info', ch.id, 'pipe');
    }
  } else if (ch.type === 'msgqueue') {
    state.stats.msgqMsgs++;
    ch.messagesTotal++;
    const h = state.throughputHistory.msgq;
    if (h.length) h[h.length - 1] += bytes; else h.push(bytes);
    if (ch.messagesTotal > (ch.config.maxMessages || 16)) {
      ch.errors++;
      ch.status = 'error';
      addLog(`Message queue "${ch.name}" FULL. Message dropped.`, 'warn', ch.id, 'msgqueue');
    } else {
      addLog(`Queue "${ch.name}": msg #${ch.messagesTotal} sent (${fmtBytes(bytes)})`, 'info', ch.id, 'msgqueue');
    }
  } else if (ch.type === 'shmem') {
    const isWrite = Math.random() > 0.5;
    if (isWrite) { state.stats.shMemWrites++; } else { state.stats.shMemReads++; }
    const h = state.throughputHistory.shmem;
    if (h.length) h[h.length - 1] += bytes; else h.push(bytes);
    if (ch.config.mutex === 'none' && Math.random() < 0.2) {
      ch.errors++;
      addLog(`Race condition risk on "${ch.name}" (no mutex)!`, 'warn', ch.id, 'shmem');
    } else {
      addLog(`SHM "${ch.name}": ${isWrite ? 'WRITE' : 'READ'} ${fmtBytes(bytes)}`, 'info', ch.id, 'shmem');
    }
  }

  updateChannelSimUI(ch);
  updateMetrics();
  addEventTableRow(ch, bytes);
}

function updateChannelSimUI(ch) {
  const fill = $(`#csim-fill-${ch.id}`);
  const pct  = $(`#csim-pct-${ch.id}`);
  const bps  = $(`#csim-bps-${ch.id}`);
  const tot  = $(`#csim-total-${ch.id}`);
  if (!fill) return;

  const maxCap = ch.type === 'pipe'     ? (ch.config.bufferSize || 4096)
               : ch.type === 'msgqueue' ? (ch.config.maxMessages || 16) * 512
               : (ch.config.memSizeKB || 64) * 1024;

  ch.currentLoad = Math.min(100, Math.round((ch.bytesTransferred % maxCap) / maxCap * 100));
  fill.style.width = `${ch.currentLoad}%`;
  if (ch.currentLoad > 80) {
    fill.style.background = 'linear-gradient(90deg, #a0251e, #ff4d6a)';
  }
  if (pct) pct.textContent = `${ch.currentLoad}%`;
  if (bps) bps.textContent = `${fmtBytes(Math.floor(Math.random() * 8192 + 256))}/s`;
  if (tot) tot.textContent = fmtBytes(ch.bytesTransferred);
}

// ─── Event Table ──────────────────────────────────────────────
function addEventTableRow(ch, bytes) {
  const tbody = $('#event-tbody');
  const emptyRow = tbody.querySelector('.empty-td');
  if (emptyRow) emptyRow.parentElement.remove();

  const writer = state.processes.find(p => p.id === ch.writerId);
  const reader = state.processes.find(p => p.id === ch.readerId);
  const typeBadge = ch.type === 'pipe' ? 'pipe' : ch.type === 'msgqueue' ? 'msgq' : 'shmem';
  const statusBadge = ch.errors > 0 ? 'err' : 'ok';
  const statusText  = ch.errors > 0 ? 'ERROR' : 'OK';

  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td>${state.simTick * 100 + Math.floor(Math.random() * 100)}</td>
    <td>${writer?.name || '?'}</td>
    <td>${ch.name}</td>
    <td><span class="badge badge-${typeBadge}">${ch.type}</span></td>
    <td>${reader?.name || '?'}</td>
    <td>${fmtBytes(bytes)}</td>
    <td><span class="badge badge-${statusBadge}">${statusText}</span></td>
  `;
  tbody.insertBefore(tr, tbody.firstChild);

  // keep max 100 rows
  while (tbody.children.length > 100) tbody.removeChild(tbody.lastChild);
}

// ─── Timeline Canvas ──────────────────────────────────────────
const timelineEvents = [];
let timelineZoom = 1;

function recordTimelineEvent(proc, action, tick) {
  timelineEvents.push({ proc, action, tick });
}

function drawTimeline() {
  const canvas = $('#timeline-canvas');
  const empty  = $('#timeline-empty');
  if (!canvas) return;

  if (timelineEvents.length === 0) {
    canvas.style.display = 'none';
    empty.style.display = 'block';
    return;
  }
  canvas.style.display = 'block';
  empty.style.display = 'none';

  const ctx = canvas.getContext('2d');
  const procs = [...new Set(timelineEvents.map(e => e.proc))];
  const ROW_H = 36;
  const W = Math.max(canvas.parentElement.offsetWidth || 600, state.simTick * 8 * timelineZoom + 200);
  const H = procs.length * ROW_H + 60;
  canvas.width = W;
  canvas.height = H;
  ctx.clearRect(0, 0, W, H);

  const padL = 100, padR = 20, padT = 20;
  const maxTick = Math.max(state.simTick, 10);
  const trackW = W - padL - padR;

  // Draw rows
  procs.forEach((pId, ri) => {
    const proc = state.processes.find(p => p.id === pId);
    const y = padT + ri * ROW_H;

    ctx.fillStyle = '#161b30';
    ctx.fillRect(padL, y + 4, trackW, ROW_H - 8);

    ctx.font = '11px Inter, sans-serif';
    ctx.fillStyle = proc?.color || '#8892b0';
    ctx.textAlign = 'right';
    ctx.fillText(proc?.name || pId, padL - 8, y + ROW_H / 2 + 4);

    // Gridlines
    ctx.strokeStyle = '#252d4a';
    ctx.lineWidth = .5;
    for (let t = 0; t <= maxTick; t += Math.max(1, Math.floor(maxTick / 10))) {
      const x = padL + trackW * (t / maxTick);
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, H - 30); ctx.stroke();

      if (ri === 0) {
        ctx.font = '9px JetBrains Mono, monospace';
        ctx.fillStyle = '#4a5580';
        ctx.textAlign = 'center';
        ctx.fillText(`${t}`, x, H - 12);
      }
    }

    // Events
    timelineEvents.filter(e => e.proc === pId).forEach(evt => {
      const x = padL + trackW * (evt.tick / maxTick);
      const colorMap = { transfer: proc?.color, block: '#ff4d6a', unblock: '#00e5a0', idle: '#4a5580' };
      ctx.fillStyle = colorMap[evt.action] || '#6c63ff';
      ctx.fillRect(x - 4, y + 6, 8, ROW_H - 12);
    });
  });

  // X-axis label
  ctx.font = '10px Inter, sans-serif';
  ctx.fillStyle = '#4a5580';
  ctx.textAlign = 'center';
  ctx.fillText('Simulation Ticks →', padL + trackW / 2, H - 2);
}

// ─── Simulation Engine ────────────────────────────────────────
function runSimTick() {
  state.simTick++;

  // Push to throughput history
  state.throughputHistory.pipe.push(0);
  state.throughputHistory.msgq.push(0);
  state.throughputHistory.shmem.push(0);
  if (state.throughputHistory.pipe.length > state.MAX_HISTORY) {
    state.throughputHistory.pipe.shift();
    state.throughputHistory.msgq.shift();
    state.throughputHistory.shmem.shift();
  }

  // Process each channel
  state.channels.forEach(ch => {
    if (ch._paused) return;
    const chance = 0.4 + Math.random() * 0.4;
    if (Math.random() < chance) {
      let bytes;
      if (ch.type === 'pipe')     bytes = Math.floor(Math.random() * 3000) + 128;
      else if (ch.type === 'msgqueue') bytes = Math.floor(Math.random() * 512) + 32;
      else                         bytes = Math.floor(Math.random() * 8192) + 256;
      processTransfer(ch, bytes);
    } else {
      ch.status = 'idle';
    }

    // randomly update channel sim
    updateChannelSimUI(ch);
  });

  // Update process states randomly
  state.processes.forEach(proc => {
    if (Math.random() < 0.05) {
      proc.state = proc.state === 'running' ? 'waiting' : 'running';
      renderProcessList();
    }
    recordTimelineEvent(proc.id, 'transfer', state.simTick);
  });

  drawTopology();
  drawThroughput();
  drawTimeline();
  updateMetrics();
  renderChannelList();
}

function startSimulation() {
  if (state.channels.length === 0) { toast('Create at least one channel first', 'warn'); return; }
  state.running = true;
  state.paused  = false;

  $('#btn-sim-run').disabled   = true;
  $('#btn-sim-pause').disabled = false;
  $('#btn-sim-step').disabled  = false;
  $('#btn-sim-stop').disabled  = false;

  const speed = parseInt($('#sim-speed').value);
  const interval = Math.max(200, 1000 / speed);

  state.simInterval = setInterval(() => {
    if (!state.paused) runSimTick();
  }, interval);

  addLog('Simulation started', 'info', 'sys');
  toast('Simulation running', 'ok');
}

function pauseSimulation() {
  state.paused = !state.paused;
  $('#btn-sim-pause').textContent = state.paused ? '▶ Resume' : '⏸ Pause';
  addLog(`Simulation ${state.paused ? 'paused' : 'resumed'}`, 'info', 'sys');
}

function stopSimulation() {
  state.running = false;
  state.paused  = false;
  clearInterval(state.simInterval);
  state.simInterval = null;

  $('#btn-sim-run').disabled   = false;
  $('#btn-sim-pause').disabled = true;
  $('#btn-sim-step').disabled  = true;
  $('#btn-sim-stop').disabled  = true;
  $('#btn-sim-pause').textContent = '⏸ Pause';

  state.channels.forEach(c => { c.status = 'idle'; });
  renderChannelList();
  drawTopology();
  addLog('Simulation stopped', 'info', 'sys');
  toast('Simulation stopped', 'info');
}

// ─── Scenario Injectors ───────────────────────────────────────
function injectDeadlock() {
  if (state.processes.length < 2) { toast('Need at least 2 processes', 'warn'); return; }
  const [p1, p2] = state.processes;
  p1.state = 'blocked'; p1.blockedBy = p2.id;
  p2.state = 'blocked'; p2.blockedBy = p1.id;
  renderProcessList();
  drawDeadlockGraph(true);
  addLog(`💀 DEADLOCK: ${p1.name} ⟷ ${p2.name} circular wait`, 'error', 'sys');
  toast('Deadlock injected!', 'error');
  drawTopology();
  runDiagnostics();
}

function injectRaceCondition() {
  const shmCh = state.channels.find(c => c.type === 'shmem' && c.config.mutex === 'none');
  if (!shmCh) {
    toast('Create a shared memory channel with "None" mutex first', 'warn');
    return;
  }
  shmCh.errors++;
  shmCh.status = 'error';
  addLog(`⚡ RACE CONDITION on "${shmCh.name}": concurrent write without lock!`, 'error', shmCh.id, 'shmem');
  toast('Race condition injected!', 'error');
  runDiagnostics();
}

function injectBufferOverflow() {
  const pipeCh = state.channels.find(c => c.type === 'pipe');
  if (!pipeCh) { toast('Create a pipe channel first', 'warn'); return; }
  const overflowBytes = (pipeCh.config.bufferSize || 4096) * 1.5;
  pipeCh.errors++;
  pipeCh.status = 'error';
  addLog(`🌊 BUFFER OVERFLOW on "${pipeCh.name}": ${fmtBytes(overflowBytes)} > buffer limit`, 'error', pipeCh.id, 'pipe');
  toast('Buffer overflow injected!', 'error');
  runDiagnostics();
}

function injectStarvation() {
  if (state.processes.length === 0) { toast('Add processes first', 'warn'); return; }
  const victim = state.processes[state.processes.length - 1];
  victim.state = 'waiting';
  renderProcessList();
  addLog(`🚫 STARVATION: Process "${victim.name}" has been waiting for >5s with no CPU time`, 'warn', 'sys');
  toast('Starvation scenario injected!', 'warn');
  runDiagnostics();
}

// ─── Deadlock Graph ───────────────────────────────────────────
function drawDeadlockGraph(hasDeadlock) {
  const canvas = $('#deadlock-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.offsetWidth || 300;
  const H = 220;
  canvas.width = W;
  canvas.height = H;
  ctx.clearRect(0, 0, W, H);

  const label = $('#deadlock-status');

  const procs = state.processes.slice(0, 6);
  if (procs.length === 0) {
    label.textContent = 'No processes loaded';
    label.className = 'deadlock-label';
    return;
  }

  const cx = W / 2, cy = H / 2, r = Math.min(cx, cy) * 0.65;
  const positions = procs.map((_, i) => {
    const angle = (2 * Math.PI * i / procs.length) - Math.PI / 2;
    return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
  });

  procs.forEach((proc, i) => {
    const from = positions[i];

    // Draw edges for blocked processes
    if (proc.state === 'blocked' && proc.blockedBy) {
      const toIdx = procs.findIndex(p => p.id === proc.blockedBy);
      if (toIdx >= 0) {
        const to = positions[toIdx];
        ctx.save();
        ctx.strokeStyle = '#ff4d6a';
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
        ctx.restore();
      }
    }
  });

  procs.forEach((proc, i) => {
    const pos = positions[i];
    const isDeadlocked = proc.state === 'blocked';
    ctx.save();
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, 20, 0, 2 * Math.PI);
    ctx.fillStyle = isDeadlocked ? 'rgba(255,77,106,.25)' : 'rgba(0,229,160,.1)';
    ctx.fill();
    ctx.strokeStyle = isDeadlocked ? '#ff4d6a' : '#00e5a0';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.font = 'bold 10px Inter, sans-serif';
    ctx.fillStyle = '#e8eaf6';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(proc.id, pos.x, pos.y);
    ctx.restore();
  });

  if (hasDeadlock) {
    label.textContent = '⚠ Deadlock detected in dependency graph!';
    label.className = 'deadlock-label dl-warn';
  } else {
    label.textContent = '✓ No deadlock detected';
    label.className = 'deadlock-label dl-ok';
  }
}

// ─── Diagnostics ──────────────────────────────────────────────
function runDiagnostics() {
  const issues = [];

  // Check deadlocks
  const deadlocked = state.processes.filter(p => p.state === 'blocked' && p.blockedBy);
  if (deadlocked.length >= 2) {
    const cycle = deadlocked.map(p => p.name).join(' ↔ ');
    issues.push({
      sev: 'critical',
      icon: '💀',
      title: 'Circular Deadlock Detected',
      desc: `Circular wait found: ${cycle}. Processes are permanently blocked waiting for each other to release resources.`,
      meta: `Processes: ${deadlocked.map(p => p.id).join(', ')} | Tick: ${state.simTick}`,
    });
  }

  // Check race conditions
  const unsafeShm = state.channels.filter(c => c.type === 'shmem' && c.config.mutex === 'none' && c.errors > 0);
  unsafeShm.forEach(ch => {
    issues.push({
      sev: 'critical',
      icon: '⚡',
      title: `Race Condition on "${ch.name}"`,
      desc: `Shared memory segment accessed without mutex protection. Multiple processes writing simultaneously causing data corruption risk.`,
      meta: `Channel: ${ch.id} | Errors: ${ch.errors}`,
    });
  });

  // Check buffer overflows
  const overflowed = state.channels.filter(c => c.type === 'pipe' && c.errors > 0);
  overflowed.forEach(ch => {
    issues.push({
      sev: 'critical',
      icon: '🌊',
      title: `Buffer Overflow on "${ch.name}"`,
      desc: `Pipe buffer exceeded its configured size of ${fmtBytes(ch.config.bufferSize || 4096)}. Data may be lost or corrupted.`,
      meta: `Channel: ${ch.id} | Buffer: ${fmtBytes(ch.config.bufferSize)}`,
    });
  });

  // Check queue full
  const fullQueues = state.channels.filter(c => c.type === 'msgqueue' && c.messagesTotal > (c.config.maxMessages || 16));
  fullQueues.forEach(ch => {
    issues.push({
      sev: 'warning',
      icon: '📫',
      title: `Message Queue "${ch.name}" Overflow`,
      desc: `Queue exceeded its capacity of ${ch.config.maxMessages} messages. Backpressure or message dropping may occur.`,
      meta: `Channel: ${ch.id} | Messages: ${ch.messagesTotal}`,
    });
  });

  // Check starvation
  const starving = state.processes.filter(p => p.state === 'waiting');
  starving.forEach(proc => {
    issues.push({
      sev: 'warning',
      icon: '🚫',
      title: `Process Starvation: "${proc.name}"`,
      desc: `Process ${proc.id} appears to be waiting indefinitely for resources. Check scheduler priority settings.`,
      meta: `Process: ${proc.id} | State: ${proc.state}`,
    });
  });

  // Info: unprotected pipe
  const noPipe = state.channels.filter(c => c.type === 'pipe' && state.channels.filter(c2 => c2.writerId === c.writerId && c2.type === 'pipe').length > 1);
  if (noPipe.length > 0) {
    issues.push({
      sev: 'info',
      icon: 'ℹ️',
      title: 'Multiple Pipes from Same Writer',
      desc: 'A process is writing to multiple pipes simultaneously. Ensure proper synchronization to avoid interleaved writes.',
      meta: `Affected: ${[...new Set(noPipe.map(c => c.writerId))].join(', ')}`,
    });
  }

  // Render issues
  const list = $('#issues-list');
  if (issues.length === 0) {
    list.innerHTML = '<div class="empty-state">✓ No issues found — all channels appear healthy.</div>';
  } else {
    list.innerHTML = issues.map(iss => `
      <div class="issue-item sev-${iss.sev}">
        <div class="issue-icon">${iss.icon}</div>
        <div class="issue-body">
          <div class="issue-title">${iss.title}</div>
          <div class="issue-desc">${iss.desc}</div>
          <div class="issue-meta">${iss.meta}</div>
        </div>
      </div>
    `).join('');
  }

  // Deadlock graph
  drawDeadlockGraph(deadlocked.length >= 2);

  // Sync health
  const totalChannels = Math.max(state.channels.length, 1);
  const pipeHealth   = Math.max(0, 100 - overflowed.length / totalChannels * 100);
  const queueHealth  = Math.max(0, 100 - fullQueues.length / totalChannels * 100);
  const shmHealth    = Math.max(0, 100 - unsafeShm.length / totalChannels * 100);
  const lockHealth   = Math.max(0, 100 - deadlocked.length / Math.max(state.processes.length, 1) * 100);

  animateBar('hb-pipe',  pipeHealth);  $('#hv-pipe').textContent  = `${Math.round(pipeHealth)}%`;
  animateBar('hb-queue', queueHealth); $('#hv-queue').textContent = `${Math.round(queueHealth)}%`;
  animateBar('hb-shm',   shmHealth);   $('#hv-shm').textContent   = `${Math.round(shmHealth)}%`;
  animateBar('hb-lock',  lockHealth);  $('#hv-lock').textContent  = `${Math.round(lockHealth)}%`;

  // Recommendations
  const recs = [];
  if (deadlocked.length >= 2) recs.push('Implement resource ordering (Coffman conditions prevention) to break circular waits.');
  if (unsafeShm.length > 0)   recs.push('Use semaphore or spinlock protection on all shared memory segments.');
  if (overflowed.length > 0)  recs.push('Increase pipe buffer size or implement backpressure signaling between processes.');
  if (fullQueues.length > 0)  recs.push('Consider increasing queue capacity or adding message priority to prevent loss.');
  if (starving.length > 0)    recs.push('Review scheduling policy — consider aging or priority boosting for starving processes.');
  if (recs.length === 0)      recs.push('All IPC channels are healthy. Consider stress-testing with higher message rates.');

  $('#recommendations').innerHTML = recs.map(r => `
    <div class="rec-item">
      <span class="rec-bullet">→</span>
      <span class="rec-text">${r}</span>
    </div>
  `).join('');

  toast(`Diagnostics complete — ${issues.length} issue(s) found`, issues.length > 0 ? 'warn' : 'ok');
  addLog(`Diagnostics run: ${issues.length} issue(s) detected`, issues.length > 0 ? 'warn' : 'info', 'sys');
}

function animateBar(id, pct) {
  const el = document.getElementById(id);
  if (el) el.style.width = `${pct}%`;
}

// ─── Process Modal ────────────────────────────────────────────
function openAddProcessModal() {
  const body = $('#modal-body');
  body.innerHTML = `
    <label>Process Name</label>
    <input type="text" id="modal-proc-name" class="input" placeholder="e.g. Producer" style="width:100%"/>
    <label style="margin-top:8px">Initial State</label>
    <select id="modal-proc-state" class="input select" style="width:100%">
      <option value="running">Running</option>
      <option value="waiting">Waiting</option>
    </select>
  `;
  $('#modal-title').textContent = 'Add Process';
  $('#modal-overlay').classList.add('open');
  setTimeout(() => $('#modal-proc-name').focus(), 100);

  $('#modal-confirm').onclick = () => {
    const name = $('#modal-proc-name').value.trim();
    const pState = $('#modal-proc-state').value;
    if (!name) { toast('Enter a process name', 'warn'); return; }
    addProcess(name, pState);
    $('#modal-overlay').classList.remove('open');
  };
}

// ─── Clear & Export ───────────────────────────────────────────
function clearAll() {
  state.events = [];
  $('#log-entries').innerHTML = '';
  const tbody = $('#event-tbody');
  tbody.innerHTML = '<tr><td colspan="7" class="empty-td">No events yet.</td></tr>';
  timelineEvents.length = 0;
  drawTimeline();
  toast('Logs cleared', 'info');
}

function exportLogs() {
  const blob = new Blob([JSON.stringify({ events: state.events, channels: state.channels.map(c => ({...c})), processes: state.processes }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: `ipc-debug-${Date.now()}.json` });
  a.click();
  URL.revokeObjectURL(url);
  toast('Logs exported', 'ok');
}

// ─── Log filter ───────────────────────────────────────────────
$$('.log-filter').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('.log-filter').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.activeFilter = btn.dataset.filter;
    rebuildLog();
  });
});

// ─── View Tab switching ───────────────────────────────────────
$$('.view-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    $$('.view-tab').forEach(t => t.classList.remove('active'));
    $$('.view-panel').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    $(`#view-${tab.dataset.view}`).classList.add('active');

    // Re-render canvases when switching tabs
    setTimeout(() => {
      drawTopology();
      drawThroughput();
      drawTimeline();
      drawDeadlockGraph(state.processes.some(p => p.state === 'blocked' && p.blockedBy));
    }, 50);
  });
});

// ─── IPC Type tabs ────────────────────────────────────────────
$$('#ipc-type-tabs .tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('#ipc-type-tabs .tab-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.selectedIpcType = btn.dataset.type;
    $('#pipe-options').style.display  = state.selectedIpcType === 'pipe'     ? 'flex' : 'none';
    $('#msgq-options').style.display  = state.selectedIpcType === 'msgqueue' ? 'flex' : 'none';
    $('#shmem-options').style.display = state.selectedIpcType === 'shmem'    ? 'flex' : 'none';
  });
});

// ─── Simulation speed ─────────────────────────────────────────
$('#sim-speed').addEventListener('input', function () {
  $('#sim-speed-val').textContent = `${this.value}x`;
  if (state.running && !state.paused) {
    clearInterval(state.simInterval);
    const interval = Math.max(200, 1000 / parseInt(this.value));
    state.simInterval = setInterval(() => { if (!state.paused) runSimTick(); }, interval);
  }
});

// ─── Timeline zoom ────────────────────────────────────────────
$('#btn-zoom-in').addEventListener('click', () => { timelineZoom = Math.min(4, timelineZoom + 0.5); $('#zoom-label').textContent = `${timelineZoom}x`; drawTimeline(); });
$('#btn-zoom-out').addEventListener('click', () => { timelineZoom = Math.max(0.5, timelineZoom - 0.5); $('#zoom-label').textContent = `${timelineZoom}x`; drawTimeline(); });

// ─── Timeline Search ──────────────────────────────────────────
$('#timeline-search').addEventListener('input', function () {
  const q = this.value.toLowerCase();
  $$('#event-tbody tr').forEach(tr => {
    tr.style.display = tr.textContent.toLowerCase().includes(q) ? '' : 'none';
  });
});

// ─── Wire up buttons ──────────────────────────────────────────
$('#btn-add-process').addEventListener('click', openAddProcessModal);
$('#modal-close').addEventListener('click', () => $('#modal-overlay').classList.remove('open'));
$('#modal-cancel').addEventListener('click', () => $('#modal-overlay').classList.remove('open'));
$('#modal-overlay').addEventListener('click', e => { if (e.target === $('#modal-overlay')) $('#modal-overlay').classList.remove('open'); });

$('#btn-create-channel').addEventListener('click', () => {
  const type = state.selectedIpcType;
  createChannel({
    name:     $('#ch-name').value.trim() || `ch_${chanIdCounter}`,
    type,
    writerId: $('#ch-writer').value,
    readerId: $('#ch-reader').value,
    config: type === 'pipe'
      ? { bufferSize: parseInt($('#pipe-buf').value) || 4096 }
      : type === 'msgqueue'
        ? { maxMessages: parseInt($('#msgq-maxmsg').value) || 16, priorityLevels: parseInt($('#msgq-priority').value) || 3 }
        : { memSizeKB: parseInt($('#shmem-size').value) || 64, mutex: $('#shmem-mutex').value },
  });
  $('#ch-name').value = '';
});

$('#btn-sim-run').addEventListener('click', startSimulation);
$('#btn-sim-pause').addEventListener('click', pauseSimulation);
$('#btn-sim-step').addEventListener('click', () => { const was = state.paused; state.paused = false; runSimTick(); state.paused = was; });
$('#btn-sim-stop').addEventListener('click', stopSimulation);

$('#btn-inject-deadlock').addEventListener('click',    injectDeadlock);
$('#btn-inject-race').addEventListener('click',        injectRaceCondition);
$('#btn-inject-overflow').addEventListener('click',    injectBufferOverflow);
$('#btn-inject-starvation').addEventListener('click',  injectStarvation);

$('#btn-run-diag').addEventListener('click', runDiagnostics);
$('#btn-clear-log').addEventListener('click', clearAll);
$('#btn-export').addEventListener('click', exportLogs);

// Delegate process delete
$('#process-list').addEventListener('click', e => {
  const del = e.target.closest('.proc-del');
  if (del) removeProcess(del.dataset.id);
});

// ─── Window resize ────────────────────────────────────────────
window.addEventListener('resize', () => {
  drawTopology();
  drawThroughput();
  drawTimeline();
  drawDeadlockGraph(state.processes.some(p => p.state === 'blocked' && p.blockedBy));
});

// ─── Initial demo setup ───────────────────────────────────────
function initDemo() {
  addLog('IPC Debugger initialized', 'info', 'sys');
  addLog('Welcome! Add processes and create IPC channels to begin', 'info', 'sys');

  // Pre-seed two processes
  addProcess('Producer', 'running');
  addProcess('Consumer', 'running');
  addProcess('Coordinator', 'waiting');

  // Pre-seed a pipe channel
  setTimeout(() => {
    createChannel({
      name: 'data_pipe',
      type: 'pipe',
      writerId: state.processes[0].id,
      readerId: state.processes[1].id,
      config: { bufferSize: 4096 },
    });

    createChannel({
      name: 'ctrl_queue',
      type: 'msgqueue',
      writerId: state.processes[2].id,
      readerId: state.processes[0].id,
      config: { maxMessages: 16, priorityLevels: 3 },
    });

    drawTopology();
    drawThroughput();
    drawDeadlockGraph(false);
    updateHeaderCounters();
  }, 150);
}

initDemo();
