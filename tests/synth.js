// Test music, made up: drums and a bass line at a known tempo, and a way to play it into the listener as a
// microphone would, a block at a time, with the picture ticking along.

import { RATE } from "/web/js/analysis.js";
import { Listener, BeatClock, LiveAnalysis } from "/web/js/live.js";

function noise(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return (s / 4294967296) * 2 - 1;
  };
}

// Mono samples at RATE: sections [{bpm, seconds}] played one after another, the first beat at offset seconds.
// Kicks on every beat, a snare on 2 and 4, hats on the eighths, a bass note on each beat; quiet room noise under it.
// beats: the true beat times, to check against.
export function drums({ sections = [{ bpm: 120, seconds: 20 }], offset = 0.3, gain = 0.5, hiss = 0.003, seed = 7,
  kick = 1, offbeat = 0.25 } = {}) {
  const total = sections.reduce((a, s) => a + s.seconds, 0) + offset;
  const out = new Float32Array(Math.ceil(total * RATE));
  const rnd = noise(seed);
  for (let i = 0; i < out.length; i++) out[i] = hiss * rnd();
  const beats = [];
  let t = offset, k = 0;
  for (const s of sections) {
    const end = t + s.seconds - 1e-9;
    const period = 60 / s.bpm;
    for (; t < end; t += period, k++) beats.push([t, k, period]);
  }
  const add = (at, len, f) => {
    const i0 = Math.round(at * RATE);
    for (let i = 0; i < len * RATE && i0 + i < out.length; i++) out[i0 + i] += f(i / RATE);
  };
  for (const [bt, n, period] of beats) {
    let phase = 0;
    add(bt, 0.35, x => {
      phase += (2 * Math.PI * (50 + 90 * Math.exp(-x / 0.03))) / RATE;
      return kick * gain * Math.sin(phase) * Math.exp(-x / 0.12);
    });
    if (n % 2 === 1) add(bt, 0.2, x => gain * 0.5 * (rnd() * 0.8 + 0.4 * Math.sin(2 * Math.PI * 190 * x)) * Math.exp(-x / 0.07));
    for (const h of [0, 0.5]) {
      let last = 0;
      add(bt + h * period, 0.06, x => {
        const v = rnd();
        const hp = v - last;
        last = v;
        return gain * (h ? offbeat : 0.15) * hp * Math.exp(-x / 0.015);
      });
    }
    const note = [55, 55, 65.4, 49][n % 4];
    add(bt, period * 0.9, x => gain * 0.25 * Math.sin(2 * Math.PI * note * x) * Math.min(1, x / 0.01) * Math.exp(-x / 0.4));
  }
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
  return { samples: out, beats: beats.map(b => b[0]) };
}

// Plays samples into a live analysis as the app does: blocks of `block` samples, and the clock ticked `fps` times
// a second at the audio's time (plus lead). Returns the analysis and a log every quarter second.
export function play(samples, { block = 1024, fps = 60, lead = 0, options = {}, live = null } = {}) {
  const a = live || new LiveAnalysis(new Listener(options), new BeatClock());
  const log = [];
  let nextTick = 0, nextLog = 0;
  for (let i = 0; i < samples.length; i += block) {
    const t = i / RATE;
    a.listener.push(samples.subarray(i, Math.min(samples.length, i + block)), t);
    const now = (i + block) / RATE;
    while (nextTick <= now) {
      a.tick(nextTick + lead);
      nextTick += 1 / fps;
    }
    if (now >= nextLog) {
      log.push({ t: now, tempo: a.tempo, confidence: a.confidence, locked: a.clock.locked, b: a.clock.b,
        heard: a.listener.heard && a.listener.heard.tempo });
      nextLog += 0.25;
    }
  }
  return { live: a, log };
}

// How far each of the clock's beats in [from, to) is from the nearest true beat, in seconds.
export function misses(clock, beats, from, to) {
  const out = [];
  for (let k = 1; k < clock.marks.length; k++) {
    const t = clock.marks[k];
    if (t < from || t >= to) continue;
    let best = Infinity;
    for (const b of beats) if (Math.abs(b - t) < Math.abs(best)) best = b - t;
    out.push(-best);
  }
  return out;
}
