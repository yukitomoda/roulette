'use strict';

// ── Constants ────────────────────────────────────────────────
const STORAGE_KEY = 'roulette_config';
const INITIAL_OMEGA = 0.19;        // rad/frame at ~60fps
const FRICTION = 0.976;             // per-frame deceleration for skill mode
const STOP_FRAMES = 180;            // random mode deceleration duration (frames)
const EXTRA_ROTATIONS = 4;          // random mode: minimum full rotations after stop press
const OMEGA_EPSILON = 0.0004;       // skill mode: stop when omega falls below this
const MIN_ITEMS = 2;
const TAU = Math.PI * 2;

// ── Color helpers ────────────────────────────────────────────
function hslToHex(h, s, l) {
  s /= 100; l /= 100;
  const a = s * Math.min(l, 1 - l);
  const ch = n => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1)))
      .toString(16).padStart(2, '0');
  };
  return `#${ch(0)}${ch(8)}${ch(4)}`;
}

function autoColor(index) {
  return hslToHex((index * 47) % 360, 68, 56);
}

function contrastColor(hex) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.54 ? '#1a1a1a' : '#ffffff';
}

// ── Default state ────────────────────────────────────────────
const DEFAULT_LABELS = ['アイテム1', 'アイテム2', 'アイテム3', 'アイテム4',
  'アイテム5', 'アイテム6', 'アイテム7', 'アイテム8'];

function makeDefaults() {
  return DEFAULT_LABELS.map((label, i) => ({ label, color: autoColor(i), weight: 1 }));
}

// ── App state ────────────────────────────────────────────────
let appState = { mode: 'skill', items: makeDefaults() };

let anim = {
  phase: 'idle',   // 'idle' | 'spinning' | 'stopping' | 'stopped'
  angle: 0,
  omega: 0,
  // random mode stopping params:
  startAngle: 0,
  totalDelta: 0,
  stopFrame: 0,
  winnerIndex: -1,
  rafId: null,
};

// ── LocalStorage ─────────────────────────────────────────────
function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1, mode: appState.mode, items: appState.items,
    }));
  } catch (_) {}
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (p.version !== 1 || !Array.isArray(p.items) || p.items.length < MIN_ITEMS) return null;
    return {
      mode: p.mode === 'random' ? 'random' : 'skill',
      items: p.items.map(it => ({
        label: String(it.label ?? ''),
        color: /^#[0-9a-fA-F]{6}$/.test(it.color) ? it.color : '#aaaaaa',
        weight: 1,
      })),
    };
  } catch (_) { return null; }
}

// ── URL hash serialization ───────────────────────────────────
function stateToHash(state) {
  const items = state.items
    .map(it => `${encodeURIComponent(it.label)}:${encodeURIComponent(it.color)}`)
    .join(',');
  return `#v1;mode=${state.mode};items=${items}`;
}

function hashToState(hash) {
  if (!hash || !hash.startsWith('#v1;')) return null;
  const kvs = {};
  hash.slice(1).split(';').forEach(seg => {
    const eq = seg.indexOf('=');
    if (eq !== -1) kvs[seg.slice(0, eq)] = seg.slice(eq + 1);
  });
  const items = (kvs.items || '').split(',').map(pair => {
    const ci = pair.indexOf(':');
    if (ci === -1) return null;
    const label = decodeURIComponent(pair.slice(0, ci));
    const color = decodeURIComponent(pair.slice(ci + 1));
    return /^#[0-9a-fA-F]{6}$/.test(color) && label ? { label, color, weight: 1 } : null;
  }).filter(Boolean);
  if (items.length < MIN_ITEMS) return null;
  return { mode: kvs.mode === 'random' ? 'random' : 'skill', items };
}

function syncURL() {
  history.replaceState(null, '', stateToHash(appState));
}

// ── Initialization ───────────────────────────────────────────
function initAppState() {
  const fromHash = hashToState(window.location.hash);
  if (fromHash) { appState = fromHash; return; }
  const fromStorage = loadState();
  if (fromStorage) { appState = fromStorage; }
}

// ── Canvas setup ─────────────────────────────────────────────
let canvas, ctx, DRAW_SIZE;

function initCanvas() {
  canvas = document.getElementById('wheel');
  ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  DRAW_SIZE = 500;
  canvas.width = DRAW_SIZE * dpr;
  canvas.height = DRAW_SIZE * dpr;
  ctx.scale(dpr, dpr);
}

// ── Wheel drawing ────────────────────────────────────────────
function drawWheel(angle) {
  const cx = DRAW_SIZE / 2;
  const cy = DRAW_SIZE / 2;
  const radius = DRAW_SIZE / 2 - 5;
  const items = appState.items;
  const n = items.length;
  const segAngle = TAU / n;

  ctx.clearRect(0, 0, DRAW_SIZE, DRAW_SIZE);

  for (let i = 0; i < n; i++) {
    const it = items[i];
    const sa = angle + i * segAngle;
    const ea = angle + (i + 1) * segAngle;
    const ma = sa + segAngle / 2;

    // Filled segment
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, radius, sa, ea);
    ctx.closePath();
    ctx.fillStyle = it.color;
    ctx.fill();

    // Divider line
    ctx.strokeStyle = 'rgba(0,0,0,0.35)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Label
    const lr = radius * 0.63;
    const lx = cx + Math.cos(ma) * lr;
    const ly = cy + Math.sin(ma) * lr;
    const maxLabelW = 2 * lr * Math.sin(segAngle / 2) * 0.75;
    const rawSize = Math.max(9, Math.min(15, 15 - Math.max(0, it.label.length - 5) * 0.85));

    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(ma + (Math.cos(ma) < -0.01 ? Math.PI : 0));
    ctx.font = `bold ${rawSize}px sans-serif`;
    ctx.fillStyle = contrastColor(it.color);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    let label = it.label;
    while (label.length > 1 && ctx.measureText(label).width > maxLabelW) {
      label = label.slice(0, -1);
    }
    if (label !== it.label) label = label.slice(0, -1) + '…';
    ctx.fillText(label, 0, 0);
    ctx.restore();
  }

  // Outer ring
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, TAU);
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 3;
  ctx.stroke();

  // Center cap
  ctx.beginPath();
  ctx.arc(cx, cy, 13, 0, TAU);
  ctx.fillStyle = '#0f0f1a';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.45)';
  ctx.lineWidth = 2;
  ctx.stroke();
}

// ── Geometry ─────────────────────────────────────────────────
// Returns the index of the segment currently at the top (pointer position = -π/2)
function winnerAt(angle) {
  const n = appState.items.length;
  const segAngle = TAU / n;
  const rel = ((-Math.PI / 2 - angle) % TAU + TAU) % TAU;
  return Math.floor(rel / segAngle) % n;
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

// ── Animation loop ────────────────────────────────────────────
function tick() {
  if (anim.phase === 'spinning') {
    anim.angle += anim.omega;
    drawWheel(anim.angle);
    anim.rafId = requestAnimationFrame(tick);
    return;
  }

  if (anim.phase === 'stopping') {
    if (appState.mode === 'skill') {
      anim.omega *= FRICTION;
      anim.angle += anim.omega;
      drawWheel(anim.angle);
      if (anim.omega < OMEGA_EPSILON) {
        finishStop(winnerAt(anim.angle));
        return;
      }
    } else {
      anim.stopFrame++;
      const t = Math.min(anim.stopFrame / STOP_FRAMES, 1);
      anim.angle = anim.startAngle + anim.totalDelta * easeOutCubic(t);
      drawWheel(anim.angle);
      if (t >= 1) {
        finishStop(anim.winnerIndex);
        return;
      }
    }
    anim.rafId = requestAnimationFrame(tick);
  }
}

// ── State transitions ─────────────────────────────────────────
function startSpin() {
  if (anim.phase !== 'idle' && anim.phase !== 'stopped') return;
  document.getElementById('result').classList.add('hidden');
  anim.phase = 'spinning';
  anim.omega = INITIAL_OMEGA;
  anim.rafId = requestAnimationFrame(tick);
  refreshUI();
}

function startStop() {
  if (anim.phase !== 'spinning') return;
  cancelAnimationFrame(anim.rafId);
  anim.phase = 'stopping';

  if (appState.mode === 'random') {
    const n = appState.items.length;
    const segAngle = TAU / n;
    const wi = Math.floor(Math.random() * n);
    // Target: segment wi centered at the pointer (top = -π/2)
    const target = -Math.PI / 2 - wi * segAngle - segAngle / 2;
    let delta = ((target - anim.angle) % TAU + TAU) % TAU;
    if (delta < 0.05) delta += TAU;
    anim.winnerIndex = wi;
    anim.startAngle = anim.angle;
    anim.totalDelta = delta + EXTRA_ROTATIONS * TAU;
    anim.stopFrame = 0;
  }

  refreshUI();
  anim.rafId = requestAnimationFrame(tick);
}

function finishStop(winnerIndex) {
  cancelAnimationFrame(anim.rafId);
  anim.phase = 'stopped';
  anim.omega = 0;
  drawWheel(anim.angle);
  showResult(appState.items[winnerIndex].label);
  refreshUI();
}

// ── UI updates ────────────────────────────────────────────────
function showResult(label) {
  const el = document.getElementById('result');
  el.textContent = `結果: ${label}`;
  el.classList.remove('hidden');
  // Re-trigger CSS animation
  el.style.animation = 'none';
  el.offsetHeight; // force reflow
  el.style.animation = '';
}

function refreshUI() {
  const btn = document.getElementById('spinBtn');
  const { phase } = anim;
  btn.classList.remove('stopping');
  if (phase === 'idle' || phase === 'stopped') {
    btn.textContent = 'SPIN';
    btn.disabled = false;
  } else if (phase === 'spinning') {
    btn.textContent = 'STOP';
    btn.disabled = false;
  } else {
    btn.textContent = '停止中…';
    btn.disabled = true;
  }

  document.getElementById('btnSkill').classList.toggle('active', appState.mode === 'skill');
  document.getElementById('btnRandom').classList.toggle('active', appState.mode === 'random');
}

// ── Options editor ────────────────────────────────────────────
function renderOptions() {
  const list = document.getElementById('optionsList');
  list.innerHTML = '';

  appState.items.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'option-row';

    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.value = it.label;
    labelInput.addEventListener('input', () => {
      appState.items[i].label = labelInput.value;
      onConfigChange(false);
    });

    const colorInput = document.createElement('input');
    colorInput.type = 'color';
    colorInput.value = it.color;
    colorInput.addEventListener('input', () => {
      appState.items[i].color = colorInput.value;
      onConfigChange(false);
    });

    const removeBtn = document.createElement('button');
    removeBtn.className = 'remove-btn';
    removeBtn.textContent = '✕';
    removeBtn.disabled = appState.items.length <= MIN_ITEMS;
    removeBtn.addEventListener('click', () => {
      if (appState.items.length <= MIN_ITEMS) return;
      appState.items.splice(i, 1);
      onConfigChange(true);
    });

    row.append(labelInput, colorInput, removeBtn);
    list.appendChild(row);
  });
}

function onConfigChange(rerenderList) {
  saveState();
  syncURL();
  if (rerenderList) renderOptions();
  if (anim.phase === 'idle' || anim.phase === 'stopped') {
    drawWheel(anim.angle);
  }
}

function addItem() {
  appState.items.push({
    label: `アイテム${appState.items.length + 1}`,
    color: autoColor(appState.items.length),
    weight: 1,
  });
  onConfigChange(true);
}

// ── Share ─────────────────────────────────────────────────────
function copyURL() {
  const btn = document.getElementById('shareBtn');
  const url = window.location.href;
  const reset = () => { btn.textContent = 'URLをコピー'; };

  if (navigator.clipboard) {
    navigator.clipboard.writeText(url).then(() => {
      btn.textContent = 'コピーしました！';
      setTimeout(reset, 2200);
    }).catch(reset);
  } else {
    const ta = Object.assign(document.createElement('textarea'), { value: url });
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    btn.textContent = 'コピーしました！';
    setTimeout(reset, 2200);
  }
}

// ── Bootstrap ────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  initCanvas();
  initAppState();
  syncURL();
  drawWheel(anim.angle);
  refreshUI();
  renderOptions();

  document.getElementById('spinBtn').addEventListener('click', () => {
    if (anim.phase === 'idle' || anim.phase === 'stopped') startSpin();
    else if (anim.phase === 'spinning') startStop();
  });

  document.getElementById('btnSkill').addEventListener('click', () => {
    if (appState.mode === 'skill') return;
    appState.mode = 'skill';
    saveState(); syncURL(); refreshUI();
  });

  document.getElementById('btnRandom').addEventListener('click', () => {
    if (appState.mode === 'random') return;
    appState.mode = 'random';
    saveState(); syncURL(); refreshUI();
  });

  document.getElementById('addItemBtn').addEventListener('click', addItem);
  document.getElementById('shareBtn').addEventListener('click', copyURL);

  window.addEventListener('hashchange', () => {
    const fromHash = hashToState(window.location.hash);
    if (!fromHash) return;
    appState = fromHash;
    refreshUI();
    renderOptions();
    if (anim.phase === 'idle' || anim.phase === 'stopped') drawWheel(anim.angle);
  });
});
