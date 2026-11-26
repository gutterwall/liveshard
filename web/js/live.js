// Listening: the sound from a microphone (or any audio input) analysed as it comes in, and a beat clock that locks
// onto it. LiveAnalysis answers the questions Shardloom's engine asks of a song's analysis (the music at a time, the
// beat position at a time and the time of a beat), so the same engine plays shards to whatever the input hears.
//
// Times are seconds since listening started. Everything here is plain arithmetic, with no browser audio, so it can
// be fed samples and tested anywhere; mic.js brings the samples in.

import { Engine } from "./engine.js";
import { RATE, FRAME, ONSET_FRAME, HOP, BANDS, hanning } from "./analysis.js";

export const FPS = RATE / HOP;                    // analysis frames a second (about 43)
const NORM_WINDOW = Math.round(20 * FPS);         // the curves are scaled against the last 20 seconds
const KEEP = Math.round(30 * FPS);                // frames of curves kept for looking back
const TEMPO_WINDOW = Math.round(8 * FPS);         // the tempo is heard over the last 8 seconds
const PHASE_WINDOW = Math.round(4 * FPS);         // and where the beats fall over the last 4
const UPDATE_EVERY = 8;                           // frames between tempo and phase updates (about 0.2 s)
export const CURVES = ["bass", "mid", "high", "level", "onset", "intensity"];

export const DEFAULTS = {
  follow: true,       // follow the beat it hears (false: hold the tempo, change it only by tapping)
  minBpm: 70,
  maxBpm: 180,
  gate: -60,          // dBFS: quieter than this is silence
  lead: 0.08,         // seconds the picture runs ahead, to make up for the input and screen delays
};

// ---- spectra ------------------------------------------------------------------------------------------------------

class FFT {
  constructor(n) {
    this.n = n;
    const bits = Math.round(Math.log2(n));
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((-2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((-2 * Math.PI * i) / n);
    }
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
  }

  // Magnitudes of the real input's spectrum (n/2 + 1 bins) into out.
  magnitudes(input, out) {
    const { n, rev, re, im } = this;
    for (let i = 0; i < n; i++) { re[rev[i]] = input[i]; im[rev[i]] = 0; }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const c = this.cos[k * step], s = this.sin[k * step];
          const a = start + k, b = a + half;
          const tr = re[b] * c - im[b] * s, ti = re[b] * s + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
    for (let k = 0; k <= n / 2; k++) out[k] = Math.hypot(re[k], im[k]);
  }
}

// ---- small helpers -------------------------------------------------------------------------------------------------

// A fixed-size history of numbers, newest last.
class Ring {
  constructor(size) {
    this.buf = new Float64Array(size);
    this.size = size;
    this.count = 0;
  }

  push(v) {
    this.buf[this.count % this.size] = v;
    this.count++;
  }

  get length() {
    return Math.min(this.count, this.size);
  }

  // The value back frames ago (0: the newest).
  ago(back) {
    const n = this.length;
    if (!n) return 0;
    back = Math.min(Math.max(0, back), n - 1);
    return this.buf[(this.count - 1 - back) % this.size];
  }

  // The newest n values, oldest first.
  last(n) {
    n = Math.min(n, this.length);
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = this.ago(n - 1 - i);
    return out;
  }

  mean(n) {
    n = Math.min(n, this.length);
    if (!n) return 0;
    let s = 0;
    for (let i = 0; i < n; i++) s += this.ago(i);
    return s / n;
  }
}

// Scales a value to 0..1 against the 5th to 95th percentile of what came recently, as the song analysis does
// against the whole song. spread is the narrowest range it scales over, so a quiet room isn't blown up to full scale;
// within it, steady sound sits in the middle (centre), or nothing sits at 0 (for onsets, where none is none).
class Scaler {
  constructor(spread, window = NORM_WINDOW, centre = true) {
    this.ring = new Ring(window);
    this.spread = spread;
    this.centre = centre;
    this.lo = 0;
    this.hi = spread;
    this.since = 0;
  }

  add(v) {
    this.ring.push(v);
    // Percentiles every quarter second or so; often at the very start, when there is little to go on.
    if (++this.since >= (this.ring.length < 64 ? 1 : 12)) {
      this.since = 0;
      const s = Float64Array.from(this.ring.buf.subarray(0, this.ring.length)).sort();
      const at = q => {
        const pos = ((s.length - 1) * q) / 100;
        const i = Math.floor(pos), j = Math.min(i + 1, s.length - 1);
        return s[i] + (s[j] - s[i]) * (pos - i);
      };
      this.lo = at(5);
      this.hi = at(95);
    }
  }

  scale(v) {
    let lo = this.lo, span = this.hi - this.lo;
    // Steady sound (a narrow range) sits in the middle, rather than at the bottom of the narrowest range.
    if (span < this.spread) {
      if (this.centre) lo = (this.lo + this.hi - this.spread) / 2;
      span = this.spread;
    }
    return Math.min(1, Math.max(0, (v - lo) / span));
  }
}

// Turns a stream at one sample rate into RATE: each output sample is the mean of the input samples it covers (or,
// from a lower rate, a straight line between them).
export class Resampler {
  constructor(from, to = RATE) {
    this.step = from / to;
    this.inCount = 0;          // input samples so far
    this.k = 0;                // the output sample being filled
    this.acc = 0;
    this.n = 0;
    this.prev = 0;
  }

  push(input) {
    const out = [];
    if (this.step <= 1) {
      // Up: the output sample at position k * step lies between input samples.
      for (let i = 0; i < input.length; i++) {
        const x = input[i], c = this.inCount++;
        while (this.k * this.step <= c) {
          const f = this.k * this.step - (c - 1);
          out.push(c === 0 ? x : this.prev + (x - this.prev) * f);
          this.k++;
        }
        this.prev = x;
      }
      return Float32Array.from(out);
    }
    for (let i = 0; i < input.length; i++) {
      const k = Math.floor(this.inCount / this.step);
      if (k !== this.k) {
        if (this.n) out.push(this.acc / this.n);
        this.k = k;
        this.acc = 0;
        this.n = 0;
      }
      this.acc += input[i];
      this.n++;
      this.inCount++;
    }
    return Float32Array.from(out);
  }
}

// The tempo (BPM, between low and high) of onset strengths at fps frames a second. Like analysis.estimateTempo, it
// looks for the delay at which the onsets repeat best, but each tempo also counts its multiples (two, three and four
// beats on), so a steady beat wins over the half-time pattern of a snare on 2 and 4.
export function tempoOf(onset, fps, low = 70, high = 180, prefer = 120) {
  const n = onset.length;
  // Smoothed a little, as estimateTempo does, so a beat between two frames still lines up with itself.
  const g = [0.0044, 0.054, 0.242, 0.399, 0.242, 0.054, 0.0044];
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < 7; j++) {
      const k = i + j - 3;
      if (k >= 0 && k < n) s += g[j] * onset[k];
    }
    x[i] = s;
  }
  let mean = 0;
  for (const v of x) mean += v;
  mean /= n || 1;
  for (let i = 0; i < n; i++) x[i] -= mean;
  const hi = Math.ceil((60 * fps) / low);
  const maxLag = Math.min(n - 1, 4 * (hi + 1));
  const ac = new Float64Array(maxLag + 1);
  for (let lag = 1; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag];
    ac[lag] = s / (n - lag);
  }
  // The repeats at a delay between whole frames, read off the (smooth) autocorrelation.
  const at = lag => {
    const i = Math.floor(lag), f = lag - i;
    return i + 1 > maxLag ? 0 : ac[i] * (1 - f) + ac[i + 1] * f;
  };
  const comb = lag => {
    let s = 0;
    for (let m = 1; m <= 4 && m * lag <= maxLag; m++) s += at(m * lag) / m;
    return s;
  };
  const weight = lag => Math.exp(-0.5 * Math.log2((60 * fps) / lag / prefer) ** 2);
  let lag = -1, bestScore = -Infinity;
  for (let l = (60 * fps) / high; l <= (60 * fps) / low; l += 0.02) {
    const sc = comb(l) * weight(l);
    if (sc > bestScore) { bestScore = sc; lag = l; }
  }
  if (lag < 0 || !(bestScore > 0)) return prefer;
  return Math.min(high, Math.max(low, (60 * fps) / lag));
}

// The tempo near bpm that lines the onsets up best: each onset is placed round a circle by where it falls in the beat,
// and the tempo whose circle they bunch up on most is the one they keep. Over several seconds even a small error in
// the tempo spreads them out, so this is finer than the delay the onsets repeat at.
export function fineTempo(onset, fps, bpm, reach = 0.015) {
  let best = bpm, bestR = -1;
  for (let k = -30; k <= 30; k++) {
    const b = bpm * (1 + (reach * k) / 30);
    const w = (2 * Math.PI * b) / (60 * fps);
    let x = 0, y = 0;
    for (let i = 0; i < onset.length; i++) {
      const v = onset[i] * onset[i];
      if (v <= 0) continue;
      x += v * Math.cos(w * i);
      y += v * Math.sin(w * i);
    }
    const r = x * x + y * y;
    if (r > bestR) { bestR = r; best = b; }
  }
  return best;
}

// ---- the listener -----------------------------------------------------------------------------------------------------

// Analyses mono samples at RATE as they arrive: band levels, loudness, onsets and intensity (each 0..1, as the song
// analysis gives them), the tempo and where the beats fall.
export class Listener {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.samples = new Float32Array(FRAME);       // the newest FRAME samples, oldest first
    this.fresh = 0;                               // samples in since the last frame
    this.total = 0;                               // samples in altogether
    this.t0 = null;                               // the time of the first sample
    this.frames = 0;
    this.window = hanning(FRAME);
    this.onsetWindow = hanning(ONSET_FRAME);
    this.fft = new FFT(FRAME);
    this.onsetFft = new FFT(ONSET_FRAME);
    this.buf = new Float64Array(FRAME);
    this.mag = new Float64Array(FRAME / 2 + 1);
    this.onsetBuf = new Float64Array(ONSET_FRAME);
    this.onsetMag = new Float64Array(ONSET_FRAME / 2 + 1);
    const freqs = n => Array.from({ length: n / 2 + 1 }, (_, k) => (k * RATE) / n);
    const f = freqs(FRAME);
    this.bandBins = Object.fromEntries(Object.entries(BANDS).map(([k, [lo, hi]]) =>
      [k, f.map((x, i) => (x >= lo && x < hi ? i : -1)).filter(i => i >= 0)]));
    // The onset bands, as analysis.onsetStrength: 40 of them, spaced evenly in pitch from 30 Hz.
    const of = freqs(ONSET_FRAME);
    const edges = Array.from({ length: 41 }, (_, i) => 30 * (Math.min(11000, RATE / 2) / 30) ** (i / 40));
    this.onsetBins = [];
    for (let b = 0; b < 40; b++) {
      let sel = of.map((x, k) => (x >= edges[b] && x < edges[b + 1] ? k : -1)).filter(k => k >= 0);
      if (!sel.length) {
        const mid = (edges[b] + edges[b + 1]) / 2;
        let best = 0;
        for (let k = 1; k < of.length; k++) if (Math.abs(of[k] - mid) < Math.abs(of[best] - mid)) best = k;
        sel = [best];
      }
      this.onsetBins.push(sel);
    }
    this.lowBands = edges.findIndex(e => e >= 250);      // the bands below 250 Hz: kick drums and bass
    this.prevBands = null;
    this.raw = { bass: new Ring(3), mid: new Ring(3), high: new Ring(3), level: new Ring(3) };
    this.scalers = { bass: new Scaler(1), mid: new Scaler(1), high: new Scaler(1), level: new Scaler(15),
      onset: new Scaler(1, NORM_WINDOW, false), intensity: new Scaler(0.3, Math.round(90 * FPS)) };
    this.flux = new Ring(32);                     // for taking away the slow trend, as the song analysis does
    this.lowFlux = new Ring(32);
    this.onsets = new Ring(TEMPO_WINDOW);         // onset strength, the trend taken away
    this.beatOnsets = new Ring(TEMPO_WINDOW);     // the same with the low bands counted twice: what beats are heard in
    this.busy = new Ring(9);
    this.mix = new Ring(Math.round(2 * FPS));
    this.quiet = new Ring(TEMPO_WINDOW);          // 1 for a frame of silence
    this.curves = Object.fromEntries(CURVES.map(k => [k, new Ring(KEEP)]));
    this.times = new Ring(KEEP);                  // the time of each frame
    this.dbfs = -120;                             // the input's loudness now
    this.gated = true;
    this.estimates = [];                          // recent tempo estimates, for their median
    this.tempo = 120;
    this.heard = null;                            // {tempo, beat (the time of a beat), confidence}
    this.tapped = null;                           // the tempo tapped in, while it narrows the search
  }

  set(options) {
    Object.assign(this.options, options);
  }

  // Samples (mono, at RATE) whose first one was heard at time t.
  push(samples, t) {
    if (this.t0 === null) this.t0 = t;
    else {
      // A gap in the input (a stalled device): start counting again from here.
      const expected = this.t0 + this.total / RATE;
      if (Math.abs(t - expected) > 0.25) this.t0 = t - this.total / RATE;
    }
    let i = 0;
    while (i < samples.length) {
      const take = Math.min(HOP - this.fresh, samples.length - i);
      this.samples.copyWithin(0, take);
      this.samples.set(samples.subarray(i, i + take), FRAME - take);
      this.fresh += take;
      this.total += take;
      i += take;
      if (this.fresh === HOP) {
        this.fresh = 0;
        this.frame();
      }
    }
  }

  // The time of the newest frame: the middle of its newest hop, where a sound that starts shows up.
  get now() {
    return this.t0 === null ? 0 : this.t0 + (this.total - this.fresh - HOP / 2) / RATE;
  }

  frame() {
    const s = this.samples;
    // The loudness of the newest hop, in dB below full scale, for the gate.
    let sq = 0;
    for (let i = FRAME - HOP; i < FRAME; i++) sq += s[i] * s[i];
    this.dbfs = 10 * Math.log10(sq / HOP + 1e-12);
    const gated = this.dbfs < this.options.gate;
    this.gated = gated;
    this.quiet.push(gated ? 1 : 0);

    // Band levels and loudness, as analysis.analyseSamples.
    for (let i = 0; i < FRAME; i++) this.buf[i] = s[i] * this.window[i];
    this.fft.magnitudes(this.buf, this.mag);
    const mag = this.mag;
    for (const k of Object.keys(BANDS)) {
      let sum = 0;
      for (const i of this.bandBins[k]) sum += mag[i];
      this.raw[k].push(Math.log1p((sum / this.bandBins[k].length) * 50));
    }
    let msq = 0;
    for (let i = 0; i < mag.length; i++) msq += mag[i] * mag[i];
    this.raw.level.push(20 * Math.log10(Math.sqrt(msq / mag.length) + 1e-6));

    // Spectral flux over the onset bands, from the newest ONSET_FRAME samples.
    const o = FRAME - ONSET_FRAME;
    for (let i = 0; i < ONSET_FRAME; i++) this.onsetBuf[i] = s[o + i] * this.onsetWindow[i];
    this.onsetFft.magnitudes(this.onsetBuf, this.onsetMag);
    const bands = new Float64Array(40);
    for (let b = 0; b < 40; b++) {
      let sum = 0;
      for (const k of this.onsetBins[b]) sum += this.onsetMag[k];
      bands[b] = Math.log1p(1000 * (sum / this.onsetBins[b].length));
    }
    let flux = 0, low = 0;
    if (this.prevBands) {
      for (let b = 0; b < 40; b++) {
        const d = Math.max(0, bands[b] - this.prevBands[b]);
        flux += d;
        if (b < this.lowBands) low += d;
      }
    }
    this.prevBands = bands;
    // The slow trend away, so a loud passage isn't one long onset (behind, as nothing ahead is heard yet).
    const trend = this.flux.mean(32), lowTrend = this.lowFlux.mean(32);
    this.flux.push(flux);
    this.lowFlux.push(low);
    const onset = gated ? 0 : Math.max(0, flux - trend);
    this.onsets.push(onset);
    this.beatOnsets.push(gated ? 0 : onset + Math.max(0, low - lowTrend));

    // The curves, each 0..1. Silence doesn't teach the scalers anything, so the music's range is kept through it.
    const sc = this.scalers;
    const value = {};
    for (const k of ["bass", "mid", "high", "level"]) {
      const v = this.raw[k].mean(3);
      if (!gated) sc[k].add(v);
      value[k] = gated ? 0 : sc[k].scale(v);
    }
    if (!gated) sc.onset.add(onset);
    value.onset = gated ? 0 : sc.onset.scale(onset);
    this.busy.push(value.onset);
    this.mix.push(0.6 * value.level + 0.4 * this.busy.mean(9));
    const intensity = this.mix.mean(this.mix.size);
    if (!gated) sc.intensity.add(intensity);
    value.intensity = gated ? 0 : sc.intensity.scale(intensity);
    for (const k of CURVES) this.curves[k].push(value[k]);
    this.times.push(this.now);
    this.frames++;
    if (this.frames % UPDATE_EVERY === 0) this.listen();
  }

  // The music at time t (the newest frame for a time not heard yet).
  at(t) {
    const out = {};
    const n = this.times.length;
    if (!n) {
      for (const k of CURVES) out[k] = 0;
      return out;
    }
    const back = t >= this.times.ago(0) ? 0 : Math.round((this.times.ago(0) - t) * FPS);
    for (const k of CURVES) out[k] = this.curves[k].ago(back);
    return out;
  }

  // ---- the tempo and the beats -------------------------------------------------------------------------------------

  range() {
    if (this.tapped) return [this.tapped * 0.92, this.tapped * 1.08];
    const lo = Math.max(30, Math.min(this.options.minBpm, this.options.maxBpm - 10));
    return [lo, Math.max(lo + 10, this.options.maxBpm)];
  }

  // Works out the tempo and where the beats fall from the last few seconds.
  listen() {
    const n = this.onsets.length;
    const quiet = this.quiet.mean(PHASE_WINDOW);
    if (n < FPS * 2 || quiet > 0.6) {
      this.heard = null;
      // A few seconds of silence: whatever plays next is heard afresh.
      if (this.quiet.mean(Math.round(3 * FPS)) > 0.95 && !this.tapped) this.estimates = [];
      return;
    }
    const [lo, hi] = this.range();
    const onsets = this.beatOnsets.last(TEMPO_WINDOW);
    let bpm = tempoOf(onsets, FPS, lo, hi, this.tapped || 120);
    // Twice or half the tempo already heard is the same beat counted another way (a snare on 2 and 4, a busy hi-hat):
    // keep counting it the first way, so the shards don't suddenly change twice as often.
    if (this.estimates.length) {
      const ratio = bpm / this.tempo;
      if (Math.abs(ratio - 2) < 0.1 && bpm / 2 >= lo) bpm /= 2;
      else if (Math.abs(ratio - 0.5) < 0.025 && bpm * 2 <= hi) bpm *= 2;
    }
    this.estimates.push(bpm);
    if (this.estimates.length > 7) this.estimates.shift();
    const sorted = [...this.estimates].sort((a, b) => a - b);
    const tempo = sorted[Math.floor(sorted.length / 2)];
    this.tempo = Math.min(hi, Math.max(lo, fineTempo(onsets, FPS, tempo)));
    // Where the beats fall: each onset votes for its place in the beat (as an angle round a circle), louder ones and
    // newer ones more. The votes' average angle is the phase; how well they agree is the confidence.
    const period = (60 * FPS) / this.tempo;
    const recent = onsets.subarray(Math.max(0, onsets.length - PHASE_WINDOW));
    let x = 0, y = 0, total = 0;
    const last = recent.length - 1;
    for (let i = 0; i <= last; i++) {
      const w = recent[i] * recent[i] * Math.exp(-(last - i) / (2 * FPS));
      if (w <= 0) continue;
      const a = (2 * Math.PI * (i - last)) / period;
      x += w * Math.cos(a);
      y += w * Math.sin(a);
      total += w;
    }
    if (total <= 0) {
      this.heard = null;
      return;
    }
    // The beat nearest the newest frame, in frames from it (at or before it).
    let phase = (Math.atan2(y, x) / (2 * Math.PI)) * period;
    if (phase > 0) phase -= period;
    this.heard = { tempo: this.tempo, beat: this.now + phase / FPS, confidence: Math.hypot(x, y) / total };
  }

  // A tap on the beat at time t. Two or more in a row set the tempo (and narrow the search to near it).
  tap(t) {
    const taps = (this.taps || []).filter(x => t - x < 2.5 && t > x);
    if (taps.length && t - taps[taps.length - 1] > 2) taps.length = 0;
    taps.push(t);
    if (taps.length > 8) taps.shift();
    this.taps = taps;
    if (taps.length < 2) return null;
    const gaps = taps.slice(1).map((x, i) => x - taps[i]).sort((a, b) => a - b);
    const bpm = 60 / gaps[Math.floor(gaps.length / 2)];
    if (bpm < 30 || bpm > 300) return null;
    this.tapped = bpm;
    this.tempo = bpm;
    this.estimates = [bpm];
    return bpm;
  }

  forgetTaps() {
    this.tapped = null;
    this.taps = [];
    this.estimates = [];
  }
}

// ---- the beat clock ---------------------------------------------------------------------------------------------------

// The beat position over time. It only runs forwards: it keeps time by its rate in beats a second and is steered
// towards the beats the listener hears, like a musician keeping time with a band. Past beats are remembered so the
// engine can ask when a step was.
export class BeatClock {
  constructor(bpm = 120) {
    this.t = 0;
    this.b = 0;
    this.base = bpm / 60;        // beats a second at the tempo heard
    this.rate = this.base;       // and now, while catching up with the beat
    this.marks = [0];            // the time of each whole beat passed (beat k at marks[k])
    this.locked = false;
    this.trim = 0;              // a fine correction to base, learnt while following
  }

  get bpm() {
    return this.base * 60;
  }

  // Moves the clock on to time t.
  tick(t) {
    if (!(t > this.t)) return;
    const nb = this.b + this.rate * (t - this.t);
    for (let k = Math.floor(this.b) + 1; k <= nb; k++) this.marks[k] = this.t + (k - this.b) / this.rate;
    this.t = t;
    this.b = nb;
  }

  // Jumps forwards by db beats now (the beats jumped over all fall now).
  jump(db) {
    const nb = this.b + Math.max(0, db);
    for (let k = Math.floor(this.b) + 1; k <= nb; k++) this.marks[k] = this.t;
    this.b = nb;
  }

  position(t) {
    if (t >= this.t) return this.b + (t - this.t) * this.rate;
    const m = this.marks;
    const first = m[0];
    if (t <= first) return (t - first) * this.base;
    // The last whole beat at or before t, then straight on to the next mark (or to now).
    let lo = 0, hi = Math.floor(this.b);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (m[mid] <= t) lo = mid; else hi = mid - 1;
    }
    const t1 = lo + 1 <= this.b ? m[lo + 1] : this.t;
    const b1 = lo + 1 <= this.b ? lo + 1 : this.b;
    return t1 > m[lo] ? lo + ((t - m[lo]) / (t1 - m[lo])) * (b1 - lo) : lo;
  }

  timeAt(b) {
    if (b >= this.b) return this.t + (b - this.b) / this.rate;
    if (b <= 0) return this.marks[0] + b / this.base;
    const k = Math.floor(b);
    const t1 = k + 1 <= this.b ? this.marks[k + 1] : this.t;
    const b1 = k + 1 <= this.b ? k + 1 : this.b;
    return this.marks[k] + ((b - k) / (b1 - k)) * (t1 - this.marks[k]);
  }

  // Steers towards beats heard: tempo in BPM and the time of one of its beats. strength 0..1 is how sure the
  // listener is. Returns how far off the clock was, in beats (-0.5 .. 0.5).
  steer(tempo, beat, strength = 1) {
    const dt = this.lastSteer === undefined ? 0 : Math.min(0.1, Math.max(0, this.t - this.lastSteer));
    this.lastSteer = this.t;
    const base = tempo / 60;
    // A new tempo, not a small correction of the old one: start the fine tuning again.
    if (Math.abs(base - this.base) > 0.03 * this.base) this.trim = 0;
    this.base = base;
    const target = (this.t - beat) * base;
    let off = target - this.b;
    off -= Math.round(off);
    if (!this.locked) {
      // The first lock: straight onto the beat (forwards, as the clock never goes back).
      this.jump(off < 0 ? off + 1 : off);
      this.locked = true;
      this.trim = 0;
      this.rate = base;
      return off;
    }
    // Catch up (or fall back) by about half of it each beat, and learn any steady difference between the tempo heard
    // and the music's (the trim), so the clock doesn't lag behind a beat it keeps up with.
    const s = Math.min(1, Math.max(0, strength));
    this.trim = Math.min(0.03, Math.max(-0.03, (this.trim || 0) + 0.1 * s * off * dt));
    this.rate = base * Math.min(1.4, Math.max(0.6, 1 + this.trim + 0.5 * s * off));
    return off;
  }

  // Keeps going at the tempo it has.
  coast() {
    this.rate = this.base * (1 + (this.trim || 0));
  }

  // A tap: the beat is now, at this tempo (or the tempo it has).
  tapBeat(tempo = null) {
    if (tempo) this.base = tempo / 60;
    const off = Math.round(this.b) - this.b;
    this.jump(off < 0 ? off + 1 : off);
    this.trim = 0;
    this.rate = this.base;
    this.locked = true;
  }
}

// ---- what the engine sees ------------------------------------------------------------------------------------------

// The listener and the clock as a song analysis (analysis.Analysis) for the engine.
export class LiveAnalysis {
  constructor(listener = new Listener(), clock = new BeatClock()) {
    this.listener = listener;
    this.clock = clock;
    this.fps = FPS;
    this.duration = Infinity;
    this.key = "live";
    this.beats = [];
    this.confidence = 0;
    this.offBy = 0;
  }

  get tempo() {
    return this.clock.bpm;
  }

  // Moves the clock on to time t, steering it towards what the listener has heard.
  tick(t) {
    const c = this.clock, l = this.listener;
    c.tick(t);
    const h = l.heard;
    if (h && l.options.follow && h.confidence > 0.15) {
      this.offBy = c.steer(h.tempo, h.beat, Math.min(1, (h.confidence - 0.15) * 3));
      this.confidence = h.confidence;
    } else {
      if (h && l.options.follow && !c.locked) c.base = h.tempo / 60;
      c.coast();
      this.confidence = h ? h.confidence : 0;
    }
  }

  at(t) {
    const out = this.listener.at(t);
    const b = this.beatPosition(t);
    out.beat = Math.exp(-this.timeSinceBeat(t) / 0.1);
    out.beat_phase = b - Math.floor(b);
    out.bar_phase = b / 4 - Math.floor(b / 4);
    return out;
  }

  beatPosition(t) {
    return this.clock.position(t);
  }

  timeAtBeat(b) {
    return this.clock.timeAt(b);
  }

  timeSinceBeat(t) {
    const b = this.beatPosition(t);
    return Math.max(0, t - this.timeAtBeat(Math.floor(b)));
  }

  withGrid() {
    return this;
  }
}

// Shardloom's engine, playing live: a fresh one starts with the last few bars rather than from the very first step,
// and the tempo grid of a song project doesn't apply (the clock keeps the tempo).
export class LiveEngine extends Engine {
  retime() {
    const grid = this.project.grid;
    this.project.grid = null;
    super.retime();
    this.project.grid = grid;
  }

  advance(t) {
    const g = this.stepAt(t);
    if (this._done < 0 && g > 64) this._done = g - 65;
    return super.advance(t);
  }
}
