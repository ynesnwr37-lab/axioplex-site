# Axioplex · Layer 1 · On-device capture (proof of concept)

A single web page that turns a standard phone camera into body keypoints **on the phone itself**.
Camera frames are processed in memory and discarded. **No video or image is recorded, stored or sent.**
Only keypoints (body coordinates) exist after each frame, and they never leave the phone unless the
user taps **Export keypoints** (a JSON file saved on the same phone).

Live at: `https://axioplextech.com/demo/` (not linked from the site, not indexed by search engines).

> Proof of concept · not a medical device · no diagnosis. No clinical thresholds, scoring or risk tiers.

---

## How it works (plain English)

1. Tap **Start camera**. The browser asks for the **camera only** (the microphone is never requested).
2. The on-device pose engine finds 33 body points in each frame. The frame is then dropped.
3. Angles are calculated from those points in the **clinical goniometer convention**
   (degrees from anatomical neutral; a straight knee = 0° flexion).
4. Values are shown live on the body and in the panel, grouped as Neck & trunk · Upper limb · Lower limb.

### Views and what each one measures

| View | Valid measurements |
|---|---|
| **Left side / Right side** | Neck flexion*, trunk flexion, shoulder flexion, elbow flexion, wrist flexion/extension*, hip flexion, knee flexion, ankle dorsiflexion (negative = plantarflexion). The side facing the camera is the main reading; the far side is greyed out unless clearly visible. |
| **Front / Back** | Neck side tilt*, trunk lean, shoulder-line tilt, pelvis-line tilt, shoulder abduction, hip abduction/adduction, knee angle **(2D, front)** with valgus/varus direction, hip angle (2D, front), foot turn-out*, knee left–right difference. |

\* approximate (no true neck point; wrist uses one finger point; foot direction is foreshortened).
A front or back view **cannot measure true flexion**: those values are labelled "(2D, front)" and never called flexion.

**Left/right** always means the **person's own** left/right, in every view and on both cameras.
The back view corrects the engine when it swaps sides. Mirroring the front camera changes the picture only,
never the labels or the data. If the person's orientation does not match the selected view, the app shows
"Check view" and greys out the numbers.

### Modes

- **Movement**: live angles, light smoothing, one-frame glitch removal, **Freeze** (mean of the last second),
  and a squat repetition counter in side views (generic: down above 70° knee flexion, up below 20°).
- **Hold**: for goniometer comparison. Hold a position; after 1.5 s of settling, the app waits until every key
  angle stays within 3° for **3 seconds**, then records the **mean** and **spread** of each angle
  ("Measured ✓"). Each hold is listed on screen and included in the export.

### 2D / 3D toggle
2D uses image coordinates. 3D uses the engine's world coordinates (metres), which estimate depth from a single
camera — an estimate, not a measurement.

---

## Automatic model choice

The engine has three models: **Heavy** (most accurate), **Full**, **Lite** (fastest). When the camera starts,
the app runs the best available model for 3 seconds; if the phone keeps at least **15 FPS** it stays on it,
otherwise it moves to the next one. Bigger models are loaded only when needed. The model used is shown in the
technical panel ("Engine: heavy · GPU"), can be overridden there (Auto / Heavy / Full / Lite), and is recorded
in every export frame and every measured hold. `models.json` lists the models present on the server.

The Heavy model is stored in two parts (`pose_landmarker_heavy.part0`, `.part1`) because GitHub's website upload
accepts files up to 25 MB; the app joins them in memory when loading.

## Engine interface (swappable)

Only `engine.js` knows which pose engine is used. The rest of the app uses:

```js
const engine = await createEngine('heavy' | 'full' | 'lite');
engine.detect(videoElement, timestampMs);
// -> { image: [{x, y, z, v} × 33] (normalised 0..1), world: [{x, y, z} × 33] (metres) } | null
engine.name; engine.delegate; engine.close();
```

To use another on-device engine later (e.g. RTMPose via ONNX Runtime Web), replace `engine.js` only and map its
points to the same 33-point layout.

---

## Privacy: how to verify it yourself

### Where a camera frame is touched (complete list)

1. **`engine.js` → `detect()`**: the `<video>` element is passed directly to the pose engine
   (`detectForVideo`). The engine reads the current frame into its working memory, computes the points, and the
   memory is overwritten by the next frame. No copy is kept.
2. **`app.js` → `measureLight()`**: once per second, a **32×32-pixel** thumbnail is drawn in an off-screen canvas
   to compute the average brightness ("More light" hint), then immediately cleared. It is never stored or sent.
3. The `<video>` element shows the live camera on screen (handled by the browser; nothing is recorded).

The code never creates a MediaRecorder, a Blob or data URL of a frame, a stored ImageData, or a canvas snapshot.
The only file the app can create is the keypoints JSON export.

### Content-Security-Policy (in `index.html`)

```
default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self';
img-src 'self' blob: data:; media-src 'self' blob: mediastream:; font-src 'self';
style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; object-src 'none';
base-uri 'self'; form-action 'none'
```

The browser itself blocks any connection to another website. Changes from a fully strict policy, and why:
- `'wasm-unsafe-eval'` — required to run the pose engine's WebAssembly.
- `style-src 'unsafe-inline'` — the app updates small inline styles (e.g. the hold progress ring).
- `worker-src blob:` — allowed for the engine's internal workers.
- `img-src blob: data:` and `media-src blob: mediastream:` — needed to show the live camera.

### One change to the pose library: usage logging disabled

The library (`@mediapipe/tasks-vision 1.2.3`, Apache 2.0) contains a usage logger that sends statistics to
`odml.pa.googleapis.com` every 60 seconds, with no option to turn it off. The security policy already blocks it,
but to avoid even the attempt, our copy of `vision_bundle.mjs` disables that logger (its timer is not started and
its `flush` does nothing). This is the only change to the library.

### Check it in browser developer tools

- **Desktop Chrome**: open the page, press F12 → **Network** tab → start the camera. After the page and model
  files load, the list stays empty while the camera runs and during export. All addresses are `axioplextech.com`.
- **Android**: connect the phone to a computer, open `chrome://inspect` on the computer, inspect the page, Network tab.
- **iPhone**: Settings → Safari → Advanced → Web Inspector on; connect to a Mac; Safari → Develop → your iPhone.
- **Storage**: Application tab → Local storage, Session storage, IndexedDB, Cache storage, Cookies: all empty.

---

## Automated test results (headless Chromium, fake camera fed with a consented client video)

| Check | Result |
|---|---|
| Unit tests (angles, goniometer convention, left/right in all views incl. back-view swap and mirroring, glitch filter, smoothing, freeze, hold detection, repetition counter, orientation checks) | **17 / 17 pass** |
| Requests to any other website after load (camera running, export) | **0** |
| Console errors / security-policy violations | **0 / 0** |
| Camera request | `video` only, `audio: false` |
| Browser storage (local, session, IndexedDB, caches, cookies) | **all empty** |
| Export | keypoints only: 33 points × [x, y, z, visibility] per frame; no image data |
| Hold mode on a still position | "Measured ✓"; repeated holds agree **within 1°**, spread ≤ 1° |
| Side view while facing the camera | "Check view: turn sideways to the camera", values greyed out |
| Automatic model choice on a slow device (no graphics card) | Heavy → Full → Lite, chosen automatically, no errors |
| Manual override (technical panel) | Heavy kept when selected |

Phone tests (to do by the clinical lead): FPS ≥ 20 on a recent iPhone, ≥ 10 on an older Android, model chosen
on each phone, 5 minutes without slowdown.

---

## How to test on a phone

1. Open `https://axioplextech.com/demo/` (HTTPS is required for the camera).
2. Tap **Start camera** and allow the camera.
3. Recommended setup: phone on a tripod at hip height, 3–4 m away, main 1× lens (no ultra-wide or zoom),
   fitted clothing, good light. Use the **side view** for flexion, **front/back** for symmetry and alignment.
4. Check the quality chips (Framing, Distance, Light) are green.
5. Technical panel → note the engine and FPS.

## Validation table (Hold mode vs goniometer)

| Phone | Model | View | Joint | Target position | Goniometer angle | App angle | Difference |
|---|---|---|---|---|---|---|---|
| | | | | | | | |
| | | | | | | | |

Summary: % of measures within ±5° = ____ · mean absolute error = ____° (n = ____)

---

## Files

| File | Role |
|---|---|
| `index.html`, `styles.css` | Page and layout |
| `app.js` | Camera, model choice, live loop, panels, hold, export |
| `engine.js` | Pose engine adapter (the only engine-specific file) |
| `geometry.js` | Angles, left/right rules, view checks (pure functions, unit-tested) |
| `filters.js` | Glitch filter, smoothing, freeze, hold detection, repetition counter (unit-tested) |
| `vision_bundle.mjs`, `vision_wasm_internal.js`, `vision_wasm_internal.wasm` | Pose engine, `@mediapipe/tasks-vision 1.2.3`, self-hosted |
| `pose_landmarker_heavy.part0/.part1`, `pose_landmarker_full.task`, `pose_landmarker_lite.task` | Pose models (self-hosted) |
| `models.json` | List of the models present |
| `inter-latin-400/600-normal.woff2` | Inter font (self-hosted, SIL Open Font License) |
