'use strict';

// ── Constants ────────────────────────────────────────────────
const STORAGE_KEY = 'roulette_config';
const INITIAL_OMEGA = 0.19;     // rad/frame at ~60fps
const FRICTION = 0.976;          // per-frame deceleration for skill mode
const OMEGA_EPSILON = 0.0004;    // skill mode: stop when omega falls below this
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
  stopFrames: 120,  // computed dynamically per-stop in random mode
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

// ── Compression helpers (CompressionStream / DecompressionStream) ────────────
// v3: deflate-raw compressed then URL-safe base64 (writes)
// v2: plain base64 compact JSON (read-only legacy)
// v1: percent-encoded format   (read-only legacy)

async function deflateB64(str) {
  const encoded = new TextEncoder().encode(str);
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  writer.write(encoded);
  writer.close();
  const chunks = [];
  const reader = cs.readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  let bin = '';
  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  // URL-safe base64 (no padding)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function inflateB64(b64) {
  const std = b64.replace(/-/g, '+').replace(/_/g, '/');
  const pad = std.length % 4 ? std + '='.repeat(4 - std.length % 4) : std;
  const bin = atob(pad);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(buf);
  writer.close();
  const chunks = [];
  const reader = ds.readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return new TextDecoder().decode(out);
}

// ── URL hash serialization ────────────────────────────────────
function compactJSON(state) {
  return JSON.stringify({
    m: state.mode === 'random' ? 1 : 0,
    i: state.items.map(it => [it.label, it.color]),
  });
}

function parseCompactObj(obj) {
  if (!Array.isArray(obj.i) || obj.i.length < MIN_ITEMS) return null;
  const items = obj.i.map(([label, color]) =>
    /^#[0-9a-fA-F]{6}$/.test(color) && label != null
      ? { label: String(label), color, weight: 1 } : null
  ).filter(Boolean);
  if (items.length < MIN_ITEMS) return null;
  return { mode: obj.m === 1 ? 'random' : 'skill', items };
}

async function stateToHash(state) {
  const json = compactJSON(state);
  try {
    const b64 = await deflateB64(json);
    return '#v3;' + b64;
  } catch (_) {
    // Fallback for browsers without CompressionStream (rare, post-2023)
    return '#v2;' + btoa(unescape(encodeURIComponent(json)));
  }
}

async function hashToState(hash) {
  if (!hash) return null;
  if (hash.startsWith('#v3;')) {
    try {
      return parseCompactObj(JSON.parse(await inflateB64(hash.slice(4))));
    } catch (_) {}
  }
  if (hash.startsWith('#v2;')) {
    try {
      return parseCompactObj(JSON.parse(decodeURIComponent(escape(atob(hash.slice(4))))));
    } catch (_) {}
  }
  if (hash.startsWith('#v1;')) {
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
    if (items.length >= MIN_ITEMS) {
      return { mode: kvs.mode === 'random' ? 'random' : 'skill', items };
    }
  }
  return null;
}

async function syncURL() {
  history.replaceState(null, '', await stateToHash(appState));
}

// ── Initialization ───────────────────────────────────────────
async function initAppState() {
  const fromHash = await hashToState(window.location.hash);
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
  // Leave ~22px on the right for the pointer triangle
  const radius = DRAW_SIZE / 2 - 22;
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

    // Label — rotate by ma only (no flip).
    // Text reads outward in the wheel's circumferential direction: correct on
    // the right side, upside-down on the left, with no sudden jump anywhere.
    const lr = radius * 0.63;
    const lx = cx + Math.cos(ma) * lr;
    const ly = cy + Math.sin(ma) * lr;

    // Available radial space: from lr to rim, minus small margin
    const maxLabelW = (radius - lr) * 2 - 8;
    const rawSize = Math.max(9, Math.min(15, 15 - Math.max(0, it.label.length - 5) * 0.85));

    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(ma);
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

  // Fixed pointer triangle at the right rim (◀)
  const px = cx + radius + 3;
  const py = cy;
  const ps = 11;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.7)';
  ctx.shadowBlur = 4;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(px, py);                        // tip pointing left toward wheel
  ctx.lineTo(px + ps * 1.3, py - ps * 0.72);
  ctx.lineTo(px + ps * 1.3, py + ps * 0.72);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// ── Geometry ─────────────────────────────────────────────────
// Pointer is at the right side (canvas angle = 0)
function winnerAt(angle) {
  const n = appState.items.length;
  const segAngle = TAU / n;
  const rel = ((-angle) % TAU + TAU) % TAU;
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
      const t = Math.min(anim.stopFrame / anim.stopFrames, 1);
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

    // Pointer is at right (angle = 0); center target segment there
    const target = -(wi * segAngle + segAngle / 2);
    let delta = ((target - anim.angle) % TAU + TAU) % TAU;
    if (delta < 0.1) delta += TAU;

    // Add 1 full rotation so the deceleration arc looks natural
    const totalDelta = delta + TAU;

    // Compute stopping duration so easeOutCubic starts at exactly the current
    // angular velocity: f'(0)=3, so stopFrames = 3*totalDelta / omega
    const stopFrames = Math.round(3 * totalDelta / anim.omega);

    anim.winnerIndex = wi;
    anim.startAngle = anim.angle;
    anim.totalDelta = totalDelta;
    anim.stopFrames = stopFrames;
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
  el.style.animation = 'none';
  el.offsetHeight; // force reflow
  el.style.animation = '';
}

function refreshUI() {
  const btn = document.getElementById('spinBtn');
  const { phase } = anim;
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
document.addEventListener('DOMContentLoaded', async () => {
  initCanvas();
  await initAppState();
  syncURL(); // fire-and-forget; URL updates asynchronously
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

  window.addEventListener('hashchange', async () => {
    const fromHash = await hashToState(window.location.hash);
    if (!fromHash) return;
    appState = fromHash;
    refreshUI();
    renderOptions();
    if (anim.phase === 'idle' || anim.phase === 'stopped') drawWheel(anim.angle);
  });
});
