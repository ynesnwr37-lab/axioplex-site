// Axioplex Layer 1 — signal helpers (pure, no DOM): glitch removal, smoothing,
// freeze, hold detection and repetition counting.

/** Per-landmark 5-frame median: removes one-frame glitches. Input frames: [[{x,y,z,v}...]]. */
export class GlitchFilter {
  constructor(size = 5) { this.size = size; this.buf = []; }
  reset() { this.buf = []; }
  push(pts) {
    this.buf.push(pts);
    if (this.buf.length > this.size) this.buf.shift();
    const n = this.buf.length;
    return pts.map((p, i) => {
      const med = (k) => {
        const a = this.buf.map((f) => f[i][k]).sort((x, y) => x - y);
        return a[Math.floor(n / 2)];
      };
      return { x: med('x'), y: med('y'), z: med('z'), v: p.v };
    });
  }
}

/** Moving average of named values over the last `size` frames; NaN/invalid values are skipped. */
export class Smoother {
  constructor(size = 5) { this.size = size; this.hist = new Map(); }
  reset() { this.hist.clear(); }
  push(id, value) {
    if (!this.hist.has(id)) this.hist.set(id, []);
    const h = this.hist.get(id);
    h.push(value);
    if (h.length > this.size) h.shift();
    const ok = h.filter((x) => Number.isFinite(x));
    return ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : NaN;
  }
}

/** Keeps the last `ms` of timestamped value maps; freeze() returns the mean of each value. */
export class FreezeBuffer {
  constructor(ms = 1000) { this.ms = ms; this.items = []; }
  push(t, values) {
    this.items.push({ t, values });
    while (this.items.length && t - this.items[0].t > this.ms) this.items.shift();
  }
  freeze() {
    const acc = new Map();
    for (const { values } of this.items) {
      for (const [k, v] of Object.entries(values)) {
        if (!Number.isFinite(v)) continue;
        const a = acc.get(k) || [];
        a.push(v); acc.set(k, a);
      }
    }
    const out = {};
    for (const [k, a] of acc) out[k] = a.reduce((x, y) => x + y, 0) / a.length;
    return out;
  }
}

/**
 * Hold detection: the person is "still" when every tracked angle stays within
 * `tol` degrees of its value at the start of the hold; after `holdMs` of stillness,
 * returns the mean and standard deviation of each angle over that period.
 */
export class HoldDetector {
  constructor({ holdMs = 3000, tol = 2 } = {}) { this.holdMs = holdMs; this.tol = tol; this.reset(); }
  reset() { this.start = null; this.ref = null; this.samples = []; this.done = false; this.result = null; }
  /** values: {id: angle}. Returns {state: 'moving'|'holding'|'measured', progress, result?}. */
  push(t, values) {
    const keys = Object.keys(values).filter((k) => Number.isFinite(values[k]));
    if (!keys.length) { this.reset(); return { state: 'moving', progress: 0 }; }
    if (this.done) {
      // Stay "measured" until the person moves away from the measured position.
      const moved = keys.some((k) => this.ref[k] !== undefined && Math.abs(values[k] - this.ref[k]) > this.tol * 3);
      if (moved) this.reset(); else return { state: 'measured', progress: 1, result: this.result, fresh: false };
    }
    if (!this.ref) { this.ref = { ...values }; this.start = t; this.samples = []; }
    const still = keys.every((k) => this.ref[k] === undefined || Math.abs(values[k] - this.ref[k]) <= this.tol);
    if (!still) { this.ref = { ...values }; this.start = t; this.samples = []; }
    this.samples.push(values);
    const progress = Math.min(1, (t - this.start) / this.holdMs);
    if (progress >= 1) {
      const result = {};
      for (const k of keys) {
        const a = this.samples.map((s) => s[k]).filter(Number.isFinite);
        const m = a.reduce((x, y) => x + y, 0) / a.length;
        const sd = Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length);
        result[k] = { mean: m, sd };
      }
      this.done = true;
      this.result = result;
      return { state: 'measured', progress: 1, result, fresh: true };
    }
    return { state: 'holding', progress };
  }
}

/** Repetition counter with hysteresis: a rep counts when the value goes above `down` then back below `up`. */
export class RepCounter {
  constructor(down = 70, up = 20) { this.down = down; this.up = up; this.reset(); }
  reset() { this.n = 0; this.state = 'up'; }
  push(v) {
    if (!Number.isFinite(v)) return this.n;
    if (this.state === 'up' && v > this.down) this.state = 'down';
    else if (this.state === 'down' && v < this.up) { this.state = 'up'; this.n += 1; }
    return this.n;
  }
}
