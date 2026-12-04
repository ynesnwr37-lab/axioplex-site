// Axioplex Layer 1 — pose engine adapter.
// The rest of the app depends ONLY on this interface:
//   const engine = await createEngine(modelName)      // 'heavy' | 'full' | 'lite'
//   engine.detect(videoElement, timestampMs) -> { image: [{x,y,z,v}]x33 (0..1 normalised), world: [{x,y,z}]x33 (metres) } | null
//   engine.name, engine.delegate, engine.close()
// To change engines later (e.g. another on-device model), replace this file only.

import { FilesetResolver, PoseLandmarker } from './vision_bundle.mjs';

export const ENGINE_VERSION = 'on-device engine 1.0';

// Model files served from this folder. HEAVY is split in two parts to stay under 25 MB per file.
export const MODELS = {
  heavy: ['pose_landmarker_heavy.part0', 'pose_landmarker_heavy.part1'],
  full: ['pose_landmarker_full.task'],
  lite: ['pose_landmarker_lite.task'],
};
export const MODEL_ORDER = ['heavy', 'full', 'lite'];

let filesetPromise = null;
function fileset() {
  // WASM files are self-hosted next to this file: no CDN, no outside request.
  filesetPromise ||= FilesetResolver.forVisionTasks('.');
  return filesetPromise;
}

const cache = new Map();

let manifestPromise = null;
/** True if the model is listed in models.json (generated when the demo is packaged). */
export async function modelAvailable(name) {
  manifestPromise ||= fetch('models.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : { models: [] })).catch(() => ({ models: [] }));
  const m = await manifestPromise;
  return (m.models || []).includes(name);
}

async function loadModelBytes(name) {
  if (cache.has(name)) return cache.get(name);
  const parts = await Promise.all(MODELS[name].map(async (f) => {
    const r = await fetch(f);
    if (!r.ok) throw new Error(`Model file missing: ${f}`);
    return new Uint8Array(await r.arrayBuffer());
  }));
  const size = parts.reduce((a, p) => a + p.length, 0);
  const buf = new Uint8Array(size);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  cache.set(name, buf);
  return buf;
}

export async function createEngine(name) {
  const fs = await fileset();
  const bytes = await loadModelBytes(name);
  let landmarker = null, delegate = 'GPU';
  for (const d of ['GPU', 'CPU']) {
    try {
      landmarker = await PoseLandmarker.createFromOptions(fs, {
        baseOptions: { modelAssetBuffer: bytes, delegate: d },
        runningMode: 'VIDEO', numPoses: 1,
        minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
        outputSegmentationMasks: false,
      });
      delegate = d;
      break;
    } catch (e) {
      if (d === 'CPU') throw e;
    }
  }
  let lastTs = -1;
  return {
    name, delegate,
    detect(video, ts) {
      // Timestamps must strictly increase in VIDEO mode.
      const t = Math.max(ts, lastTs + 1);
      lastTs = t;
      // The video element is passed directly: no frame is copied, stored or sent.
      const r = landmarker.detectForVideo(video, t);
      if (!r.landmarks || !r.landmarks.length) return null;
      const image = r.landmarks[0].map((p) => ({ x: p.x, y: p.y, z: p.z, v: p.visibility ?? 0 }));
      const world = r.worldLandmarks?.[0]?.map((p) => ({ x: p.x, y: p.y, z: p.z })) ?? null;
      return { image, world };
    },
    close() { try { landmarker.close(); } catch { /* ignore */ } },
  };
}
