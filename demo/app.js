// Axioplex Layer 1 — live on-device capture (proof of concept).
// Privacy: every camera frame is processed in memory by the pose engine and discarded.
// Nothing is recorded, stored or sent. Only keypoints exist after each frame.

import { createEngine, modelAvailable, MODEL_ORDER, ENGINE_VERSION } from './engine.js';
import { LM, LR_PAIRS, VIS_MIN, measure, correctSides, orientationHint } from './geometry.js';
import { GlitchFilter, Smoother, FreezeBuffer, HoldDetector, RepCounter } from './filters.js';

const $ = (id) => document.getElementById(id);
const video = $('video'), canvas = $('overlay'), ctx = canvas.getContext('2d');

const COLORS = { L: '#8ea8ff', R: '#5ee0c0', C: '#eef1fb', dim: 'rgba(170,180,214,.35)' };
const MIN_FPS_FOR_MODEL = 15;
const BENCH_MS = 3000;

const state = {
  view: 'front', mode: 'movement', dim: '2d', facing: 'user', stream: null,
  engine: null, choice: 'auto', available: [], candidates: [], benchUntil: 0, benchFrames: 0, locked: false, switching: false,
  fps: 0, frameTimes: [], frozen: null, capture: false, captured: [], holds: [], wakeLock: null,
  lastJson: 0, lastLight: 0, light: null, lastPayloadKb: 0,
};
const glitchImg = new GlitchFilter(5), glitchWorld = new GlitchFilter(5);
const smoother = new Smoother(5), freezeBuf = new FreezeBuffer(1000);
const hold = new HoldDetector({ holdMs: 3000, tol: 3 }), reps = new RepCounter(70, 20);

// ---------- start / camera ----------
$('btnStart').addEventListener('click', start);

function showStartError(msg) { const e = $('startErr'); e.textContent = msg; e.hidden = false; }

async function start() {
  if (!window.isSecureContext) return showStartError('This page must be opened over HTTPS for the camera to work.');
  if (!navigator.mediaDevices?.getUserMedia) return showStartError('This browser cannot open the camera. Please use a recent Safari or Chrome.');
  try {
    await openCamera();
  } catch (e) {
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') return showStartError('Camera permission was refused. Allow camera access for this site in your browser settings, then reload the page.');
    if (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') return showStartError('No camera was found on this device.');
    return showStartError(`The camera could not start (${e.name || 'error'}).`);
  }
  $('start').hidden = true;
  $('app').hidden = false;
  requestWakeLock();
  await initEngine();
  loop();
}

async function openCamera() {
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  // Camera only: audio is explicitly disabled.
  state.stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: state.facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
  });
  video.srcObject = state.stream;
  video.classList.toggle('mirror', state.facing === 'user');
  await video.play();
  resetSignals();
}

async function requestWakeLock() {
  try { state.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not available */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !$('app').hidden) requestWakeLock(); });

function resetSignals() {
  glitchImg.reset(); glitchWorld.reset(); smoother.reset(); hold.reset(); reps.reset();
  state.frozen = null; $('btnFreeze').classList.remove('on'); $('btnFreeze').textContent = 'Freeze';
  // Let the engine settle before Hold mode starts counting.
  state.warmUntil = performance.now() + 1500;
}

// ---------- engine choice ----------
async function initEngine() {
  state.available = [];
  for (const m of MODEL_ORDER) if (await modelAvailable(m)) state.available.push(m);
  if (!state.available.length) { $('loading').textContent = 'No pose model found on this server.'; return; }
  await chooseEngine();
}

async function chooseEngine() {
  state.candidates = state.choice === 'auto' ? state.available.slice() : state.available.filter((m) => m === state.choice);
  if (!state.candidates.length) state.candidates = state.available.slice();
  state.locked = state.choice !== 'auto';
  await switchEngine(state.candidates.shift());
}

async function switchEngine(name) {
  state.switching = true;
  $('loading').hidden = false;
  $('loading').textContent = `Loading the on-device pose engine (${name})…`;
  state.engine?.close();
  state.engine = await createEngine(name);
  state.benchUntil = performance.now() + BENCH_MS; state.benchFrames = 0;
  state.switching = false;
  $('loading').hidden = true;
  resetSignals();
}

async function checkBenchmark(now) {
  if (state.locked || !state.engine || now < state.benchUntil) return;
  const fps = state.benchFrames / (BENCH_MS / 1000);
  if (fps < MIN_FPS_FOR_MODEL && state.candidates.length) {
    await switchEngine(state.candidates.shift());
  } else {
    state.locked = true;
  }
}

$('selModel').addEventListener('change', async (e) => { state.choice = e.target.value; await chooseEngine(); });

// ---------- controls ----------
function seg(id, attr, key, after) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    [...$(id).children].forEach((x) => x.classList.toggle('on', x === b));
    state[key] = b.dataset[attr];
    after?.();
  });
}
seg('segView', 'v', 'view', resetSignals);
seg('segMode', 'm', 'mode', () => { hold.reset(); state.warmUntil = performance.now() + 1500; $('holdring').hidden = state.mode !== 'hold'; });
seg('segDim', 'd', 'dim', () => smoother.reset());
$('btnFlip').addEventListener('click', async () => { state.facing = state.facing === 'user' ? 'environment' : 'user'; await openCamera(); });
$('btnFreeze').addEventListener('click', () => {
  const b = $('btnFreeze');
  if (state.frozen) { state.frozen = null; b.classList.remove('on'); b.textContent = 'Freeze'; }
  else { state.frozen = freezeBuf.freeze(); b.classList.add('on'); b.textContent = 'Resume'; }
});
$('btnCapture').addEventListener('click', () => {
  state.capture = !state.capture;
  $('btnCapture').textContent = state.capture ? 'Stop capture' : 'Start capture';
  $('btnCapture').classList.toggle('on', state.capture);
  if (state.capture) state.captured = [];
  $('btnExport').disabled = state.capture || !state.captured.length;
});
$('btnExport').addEventListener('click', exportKeypoints);

// ---------- main loop ----------
function loop() {
  const step = async (now) => {
    try { await frame(now); } catch (e) { console.error(e); }
    schedule();
  };
  const schedule = () => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback((n) => step(n)) : requestAnimationFrame(step));
  schedule();
}

const r4 = (x) => Math.round(x * 1e4) / 1e4;

async function frame(now) {
  if (!state.engine || state.switching || video.readyState < 2) return;
  const W = video.videoWidth, H = video.videoHeight;
  // The video element is handed to the engine directly; no copy of the frame is kept.
  const res = state.engine.detect(video, now);
  state.benchFrames++;
  state.frameTimes.push(now);
  while (state.frameTimes.length && now - state.frameTimes[0] > 1000) state.frameTimes.shift();
  state.fps = state.frameTimes.length;
  await checkBenchmark(now);

  if (!res) { drawOverlay(null, [], W, H); quality(null, W, H, now); return; }

  // Keypoints payload (raw, normalised, 4 decimals) — the only data that would ever leave the phone.
  const payload = { t: Math.round(now), view: state.view, model: state.engine.name, lm: res.image.map((p) => [r4(p.x), r4(p.y), r4(p.z), r4(p.v)]) };
  const json = JSON.stringify(payload);
  state.lastPayloadKb = json.length / 1024;
  if (state.capture) state.captured.push(payload);

  // Pixel coordinates, glitch removal, anatomical left/right for the selected view.
  let img = glitchImg.push(res.image.map((p) => ({ x: p.x * W, y: p.y * H, z: p.z * W, v: p.v })));
  let world = res.world ? glitchWorld.push(res.world.map((p) => ({ ...p, v: 1 }))) : null;
  const sides = correctSides(img, state.view);
  img = sides.pts;
  if (sides.swapped && world) { world = world.slice(); for (const [a, b] of LR_PAIRS) [world[a], world[b]] = [world[b], world[a]]; }

  const ms = measure(img, world, state.view, state.dim);
  const viewProblem = orientationHint(img, state.view);
  if (viewProblem) for (const m of ms) m.valid = false;
  const values = {};
  for (const m of ms) {
    m.smooth = smoother.push(`${state.view}:${state.dim}:${m.id}`, m.valid ? m.value : NaN);
    values[m.id] = m.valid ? m.smooth : NaN;
  }
  freezeBuf.push(now, values);
  for (const m of ms) m.display = state.frozen ? state.frozen[m.id] : m.smooth;

  // Movement: squat repetitions from near-side knee flexion (side views only).
  if (state.mode === 'movement' && (state.view === 'left' || state.view === 'right')) {
    const k = ms.find((m) => m.id === `${state.view === 'left' ? 'L' : 'R'}_knee_flex`);
    $('reps').textContent = reps.push(k?.valid ? k.smooth : NaN);
    $('repsBox').hidden = false;
  } else $('repsBox').hidden = true;

  // Hold mode: 3 s of stillness on the key (non-approximate, near-side) angles.
  if (state.mode === 'hold') { if (now >= (state.warmUntil || 0)) holdStep(now, ms); else { hold.reset(); $('holdring').hidden = false; $('holdtxt').textContent = 'Get into position'; } }

  renderMeasures(ms);
  drawOverlay(img, ms, W, H);
  quality(img, W, H, now);
  if (now - state.lastJson > 300) {
    state.lastJson = now;
    $('json').textContent = json;
    $('tEngine').textContent = `${state.engine.name} · ${state.engine.delegate}`;
    $('tFps').textContent = state.fps;
    $('tKb').textContent = `${state.lastPayloadKb.toFixed(2)} KB`;
    $('tKbs').textContent = `${(state.lastPayloadKb * state.fps).toFixed(1)} KB/s`;
    $('capInfo').textContent = state.captured.length ? `${state.captured.length} frames of keypoints captured` : 'No keypoints captured';
  }
}

// ---------- hold ----------
const VIEW_NAME = { front: 'Front', back: 'Back', left: 'Left side', right: 'Right side' };
function holdStep(now, ms) {
  const key = {};
  for (const m of ms) if (m.valid && !m.approx && !m.far && Number.isFinite(m.smooth)) key[m.id] = m.smooth;
  const r = hold.push(now, key);
  $('holdring').hidden = false;
  $('holdprog').style.strokeDashoffset = String(327 * (1 - r.progress));
  $('holdtxt').textContent = r.state === 'measured' ? 'Measured ✓' : r.state === 'holding' ? 'Hold still…' : 'Get into position';
  if (r.fresh && r.result) {
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    for (const m of ms) {
      const res = r.result[m.id];
      if (!res) continue;
      state.holds.push({ time, view: state.view, joint: m.label, id: m.id, value: +res.mean.toFixed(1), spread: +res.sd.toFixed(1), dim: state.dim, model: state.engine.name });
    }
    renderHolds();
  }
}
function renderHolds() {
  $('holdsBox').hidden = !state.holds.length;
  $('holdsBody').innerHTML = state.holds.slice(-60).reverse().map((h) =>
    `<tr><td>${h.time}</td><td>${VIEW_NAME[h.view]}</td><td>${h.joint}${h.dim === '3d' ? ' (3D)' : ''}</td><td>${h.value.toFixed(0)}°</td><td>±${h.spread.toFixed(1)}°</td></tr>`).join('');
}

// ---------- measurements panel ----------
const REGIONS = ['Neck & trunk', 'Upper limb', 'Lower limb'];
function renderMeasures(ms) {
  const html = REGIONS.map((r) => {
    const rows = ms.filter((m) => m.region === r).map((m) => {
      const v = m.display;
      const off = !m.valid || !Number.isFinite(v);
      const tags = [m.approx ? 'approx.' : '', m.far ? 'far side · low confidence' : '', state.dim === '3d' ? '3D' : ''].filter(Boolean).join(' · ');
      return `<div class="m ${m.side} ${off ? 'off' : ''} ${state.frozen ? 'frozen' : ''}"><span class="l">${m.label}${tags ? `<small>${tags}</small>` : ''}</span><span class="v">${off ? '—' : `${Math.round(v)}°`}</span></div>`;
    }).join('');
    return rows ? `<h3>${r}</h3>${rows}` : '';
  }).join('');
  $('measures').innerHTML = html;
}

// ---------- drawing ----------
const LINKS = [
  [LM.L_SH, LM.R_SH, 'C'], [LM.L_HIP, LM.R_HIP, 'C'], [LM.L_SH, LM.L_HIP, 'L'], [LM.R_SH, LM.R_HIP, 'R'],
  [LM.L_SH, LM.L_EL, 'L'], [LM.L_EL, LM.L_WR, 'L'], [LM.L_WR, LM.L_INDEX, 'L'],
  [LM.R_SH, LM.R_EL, 'R'], [LM.R_EL, LM.R_WR, 'R'], [LM.R_WR, LM.R_INDEX, 'R'],
  [LM.L_HIP, LM.L_KNEE, 'L'], [LM.L_KNEE, LM.L_ANK, 'L'], [LM.L_ANK, LM.L_HEEL, 'L'], [LM.L_HEEL, LM.L_FOOT, 'L'], [LM.L_ANK, LM.L_FOOT, 'L'],
  [LM.R_HIP, LM.R_KNEE, 'R'], [LM.R_KNEE, LM.R_ANK, 'R'], [LM.R_ANK, LM.R_HEEL, 'R'], [LM.R_HEEL, LM.R_FOOT, 'R'], [LM.R_ANK, LM.R_FOOT, 'R'],
];
function drawOverlay(img, ms, W, H) {
  const dpr = window.devicePixelRatio || 1;
  const cw = canvas.clientWidth, ch = canvas.clientHeight;
  if (canvas.width !== Math.round(cw * dpr)) { canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  if (!img || !W) return;
  const s = Math.min(cw / W, ch / H), ox = (cw - W * s) / 2, oy = (ch - H * s) / 2;
  const mirror = state.facing === 'user';
  // Mirroring changes the picture only, never the labels or the data.
  const P = (p) => [ox + (mirror ? W - p.x : p.x) * s, oy + p.y * s];
  const good = (i) => img[i].v >= VIS_MIN;
  ctx.lineCap = 'round';
  for (const [a, b, side] of LINKS) {
    ctx.strokeStyle = good(a) && good(b) ? COLORS[side] : COLORS.dim;
    ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(...P(img[a])); ctx.lineTo(...P(img[b])); ctx.stroke();
  }
  if (good(LM.L_EAR) && good(LM.R_EAR)) {
    const ms_ = { x: (img[LM.L_SH].x + img[LM.R_SH].x) / 2, y: (img[LM.L_SH].y + img[LM.R_SH].y) / 2 };
    const me = { x: (img[LM.L_EAR].x + img[LM.R_EAR].x) / 2, y: (img[LM.L_EAR].y + img[LM.R_EAR].y) / 2 };
    ctx.strokeStyle = COLORS.C; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(...P(ms_)); ctx.lineTo(...P(me)); ctx.stroke();
  }
  for (const [a, b, side] of LINKS) for (const i of [a, b]) {
    ctx.fillStyle = good(i) ? (side === 'C' ? (i % 2 ? COLORS.L : COLORS.R) : COLORS[side]) : COLORS.dim;
    const [x, y] = P(img[i]); ctx.beginPath(); ctx.arc(x, y, 4.5, 0, Math.PI * 2); ctx.fill();
  }
  ctx.font = '600 15px Inter, system-ui, sans-serif';
  for (const m of ms) {
    if (m.anchor == null || !m.valid || m.approx || m.far || !Number.isFinite(m.display)) continue;
    if (!/knee|hip_flex|el_flex|sh_abd|ank_df|neck_flex/.test(m.id)) continue;
    const [x, y] = P(img[m.anchor]);
    const t = `${Math.round(m.display)}°`, w = ctx.measureText(t).width + 12;
    const left = (m.side === 'L') !== mirror;
    const bx = left ? x + 10 : x - 10 - w;
    ctx.fillStyle = 'rgba(12,19,48,.82)'; ctx.fillRect(bx, y - 12, w, 24);
    ctx.fillStyle = COLORS[m.side] || COLORS.C; ctx.fillText(t, bx + 6, y + 5);
  }
}

// ---------- quality checks ----------
const lightCanvas = document.createElement('canvas');
lightCanvas.width = 32; lightCanvas.height = 32;
const lightCtx = lightCanvas.getContext('2d', { willReadFrequently: true });
function measureLight() {
  // 32×32 downscale computed in memory, then overwritten immediately. Never stored or sent.
  lightCtx.drawImage(video, 0, 0, 32, 32);
  const d = lightCtx.getImageData(0, 0, 32, 32).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  lightCtx.clearRect(0, 0, 32, 32);
  return s / (d.length / 4);
}
function setQ(id, ok, label) { const e = $(id); e.className = `q ${ok ? 'ok' : 'bad'}`; e.textContent = label; }
function quality(img, W, H, now) {
  if (now - state.lastLight > 1000) { state.lastLight = now; state.light = measureLight(); }
  const lightOk = state.light === null || state.light > 60;
  setQ('qLight', lightOk, lightOk ? 'Light OK' : 'More light');
  let hint = null;
  if (!img) {
    setQ('qFrame', false, 'Step into frame'); setQ('qDist', false, 'Distance');
    hint = 'Step into frame';
  } else {
    const key = [LM.L_SH, LM.R_SH, LM.L_HIP, LM.R_HIP, LM.L_KNEE, LM.R_KNEE, LM.L_ANK, LM.R_ANK];
    const inFrame = key.every((i) => img[i].v >= VIS_MIN && img[i].x > W * 0.02 && img[i].x < W * 0.98 && img[i].y > H * 0.02 && img[i].y < H * 0.98);
    setQ('qFrame', inFrame, inFrame ? 'Framing OK' : 'Step into frame');
    const top = Math.min(...[LM.NOSE, LM.L_EAR, LM.R_EAR].map((i) => img[i].y));
    const bottom = Math.max(...[LM.L_ANK, LM.R_ANK, LM.L_HEEL, LM.R_HEEL].map((i) => img[i].y));
    const h = (bottom - top) / H;
    const distOk = h >= 0.5 && h <= 0.9;
    setQ('qDist', distOk, distOk ? 'Distance OK' : h < 0.5 ? 'Move closer' : 'Step back');
    hint = orientationHint(img, state.view) || (!inFrame ? 'Step into frame' : !distOk ? (h < 0.5 ? 'Move closer' : 'Step back') : null);
  }
  if (!hint && !lightOk) hint = 'More light';
  $('hint').hidden = !hint; if (hint) $('hint').textContent = hint;
}

// ---------- export ----------
function exportKeypoints() {
  const data = {
    meta: {
      app: 'Axioplex Layer 1 proof of concept', date: new Date().toISOString(), userAgent: navigator.userAgent,
      view: state.view, frameCount: state.captured.length, engineVersion: ENGINE_VERSION,
      modelsUsed: [...new Set(state.captured.map((f) => f.model))],
      format: '{t: ms, view, model, lm: [[x, y, z, visibility] × 33]} — normalised image coordinates, 4 decimals',
      privacy: 'Keypoints only. No image or video data of any kind.',
    },
    holds: state.holds,
    frames: state.captured,
  };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `axioplex-keypoints-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
