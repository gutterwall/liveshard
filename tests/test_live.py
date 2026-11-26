"""The listener, the beat clock and the engine playing live, fed made-up music in Chrome."""

from __future__ import annotations

import pytest

from conftest import js

PLAY = """const d = m.synth.drums(arg.music);
    const { live, log } = m.synth.play(d.samples, { lead: arg.lead || 0, options: arg.options || {} });
    const miss = m.synth.misses(live.clock, d.beats, arg.from, arg.to || 1e9);
    const abs = miss.map(Math.abs).sort((a, b) => a - b);
    return { tempo: live.tempo, n: miss.length, median: abs[Math.floor(abs.length / 2)],
      p90: abs[Math.floor(abs.length * 0.9)], lockedAt: (log.find(l => l.locked) || {}).t ?? null };"""


@pytest.mark.parametrize("music, bpm, start", [
    ({"sections": [{"bpm": 120, "seconds": 20}]}, 120, 6),
    ({"sections": [{"bpm": 95, "seconds": 20}]}, 95, 6),
    ({"sections": [{"bpm": 72, "seconds": 24}]}, 72, 8),
    ({"sections": [{"bpm": 174, "seconds": 20}]}, 174, 6),
    ({"sections": [{"bpm": 140, "seconds": 24}], "kick": 0}, 140, 8),            # no kick drum: hats, snare, bass
    ({"sections": [{"bpm": 87, "seconds": 20}], "offbeat": 0.6}, 87, 6),        # loud off-beat hats
    ({"sections": [{"bpm": 128, "seconds": 16}], "gain": 0.04, "hiss": 0.004}, 128, 6),   # quiet, far away
])
def test_it_finds_the_tempo_and_the_beats(page, music, bpm, start):
    got = js(page, PLAY, {"music": music, "from": start})
    assert got["tempo"] == pytest.approx(bpm, rel=0.01)
    assert got["lockedAt"] is not None and got["lockedAt"] < 4
    assert got["median"] < 0.02 and got["p90"] < 0.035, got


def test_it_follows_a_change_of_tempo(page):
    music = {"sections": [{"bpm": 128, "seconds": 16}, {"bpm": 100, "seconds": 20}]}
    before = js(page, PLAY, {"music": music, "from": 6, "to": 16})
    after = js(page, PLAY, {"music": music, "from": 24})
    assert before["median"] < 0.02 and after["median"] < 0.02
    assert after["tempo"] == pytest.approx(100, rel=0.01)


def test_the_clock_only_runs_forwards_and_agrees_with_itself(page):
    got = js(page, """const c = new m.live.BeatClock(120);
        let t = 0, last = -Infinity, back = 0;
        const r = new m.rand.PyRandom(4);
        for (let i = 0; i < 4000; i++) {
          t += 1 / 60;
          c.tick(t);
          // Steered every way, jumping when first locked.
          if (i % 7 === 0) c.steer(90 + 60 * r.random(), t - r.random(), r.random());
          if (i === 2500) c.tapBeat(140);
          const b = c.position(t);
          if (b < last) back++;
          last = b;
        }
        let worst = 0, order = 0;
        for (let k = 1; k < c.marks.length; k++) if (c.marks[k] < c.marks[k - 1]) order++;
        for (let b = 0.3; b < c.b; b += 0.37) worst = Math.max(worst, Math.abs(c.position(c.timeAt(b)) - b));
        return { back, order, worst, b: c.b };""")
    assert got["back"] == 0 and got["order"] == 0
    assert got["worst"] < 1e-6 and got["b"] > 100


def test_silence_rests_the_picture_and_the_beat_keeps_time(page):
    got = js(page, """const d = m.synth.drums({ sections: [{ bpm: 120, seconds: 12 }] });
        const silence = new Float32Array(22050 * 6);
        const all = new Float32Array(d.samples.length + silence.length);
        all.set(d.samples);
        const { live } = m.synth.play(all);
        const end = all.length / 22050;
        const now = live.at(end);
        return { gated: live.listener.gated, heard: live.listener.heard, tempo: live.tempo, rate: live.clock.rate,
          level: now.level, bass: now.bass, onset: now.onset, intensity: now.intensity, beat: live.clock.b };""")
    assert got["gated"] and got["heard"] is None
    assert got["tempo"] == pytest.approx(120, rel=0.01) and got["rate"] == pytest.approx(2, rel=0.01)
    assert got["level"] == got["bass"] == got["onset"] == got["intensity"] == 0
    # 18 seconds at 120 BPM, give or take the first lock.
    assert 34 <= got["beat"] <= 38


def test_the_music_is_measured_from_0_to_1(page):
    got = js(page, """const d = m.synth.drums({ sections: [{ bpm: 120, seconds: 16 }] });
        const { live } = m.synth.play(d.samples);
        const keys = ["bass", "mid", "high", "level", "onset", "intensity", "beat", "beat_phase", "bar_phase"];
        const lo = {}, hi = {};
        for (let t = 8; t < 16; t += 0.01) { const a = live.at(t);
          for (const k of keys) { lo[k] = Math.min(lo[k] ?? 1, a[k]); hi[k] = Math.max(hi[k] ?? 0, a[k]); } }
        return { lo, hi };""")
    for k in got["lo"]:
        assert 0 <= got["lo"][k] <= got["hi"][k] <= 1, k
    for k in ("bass", "level", "onset", "beat", "beat_phase", "bar_phase"):
        assert got["hi"][k] - got["lo"][k] > 0.5, k


def test_tapping(page):
    got = js(page, """const live = new m.live.LiveAnalysis(new m.live.Listener({ follow: false }), new m.live.BeatClock(100));
        const out = [];
        let t = 0;
        for (let i = 0; i < 600; i++) {
          t += 1 / 60;
          live.tick(t);
          if (i >= 100 && i <= 400 && i % 30 === 10) {
            const bpm = live.listener.tap(t);
            live.clock.tapBeat(bpm);
            out.push([t, live.clock.position(t)]);
          }
        }
        // Held: it keeps the tapped tempo and the beat lands on the taps' rhythm.
        const after = live.clock.position(t) - live.clock.position(out[out.length - 1][0]);
        return { tapped: live.listener.tapped, tempo: live.tempo, last: out[out.length - 1][1], after,
          seconds: t - out[out.length - 1][0] };""")
    assert got["tapped"] == pytest.approx(120, rel=0.01) and got["tempo"] == pytest.approx(120, rel=0.01)
    assert got["last"] == pytest.approx(round(got["last"]), abs=1e-9)
    assert got["after"] == pytest.approx(got["seconds"] * 2, rel=0.01)
    narrowed = js(page, """const l = new m.live.Listener(); l.tap(1); l.tap(1.5); const r = l.range(); l.forgetTaps();
        return [r, l.range(), l.tapped];""")
    assert narrowed[0][0] == pytest.approx(110.4) and narrowed[0][1] == pytest.approx(129.6)
    assert narrowed[1] == [70, 180] and narrowed[2] is None


@pytest.mark.parametrize("rate", [48000, 44100, 16000, 22050])
def test_resampling(page, rate):
    got = js(page, """const r = new m.live.Resampler(arg);
        const n = arg * 2, out = [];
        const x = new Float32Array(n);
        for (let i = 0; i < n; i++) x[i] = Math.sin(2 * Math.PI * 440 * i / arg);
        for (let i = 0; i < n; i += 128) out.push(...r.push(x.subarray(i, i + 128)));
        let peak = 0, cross = 0;
        for (let i = 1; i < out.length; i++) { peak = Math.max(peak, Math.abs(out[i]));
          if (out[i - 1] < 0 && out[i] >= 0) cross++; }
        return { length: out.length, peak, cross };""", rate)
    assert got["length"] == pytest.approx(44100, abs=2)
    assert got["peak"] > 0.97 and got["peak"] <= 1.0001
    assert got["cross"] in (879, 880)


def test_the_engine_plays_live(page):
    got = js(page, """const p = m.project.starterProject("", "pool", 3, 5);
        const shards = Array.from({ length: 12 }, (_, i) => ({ id: i, frames: 30, energy: i / 11, source_id: "s1" }));
        const d = m.synth.drums({ sections: [{ bpm: 120, seconds: 30 }] });
        const live = new m.live.LiveAnalysis();
        const e = new m.live.LiveEngine(p, shards, live, 30);
        let done = -1, back = 0, cuts = [], last = {};
        const block = 1024;
        let next = 0;
        for (let i = 0; i < d.samples.length; i += block) {
          live.listener.push(d.samples.subarray(i, i + block), i / 22050);
          const now = (i + block) / 22050;
          while (next <= now) {
            live.tick(next);
            const s = e.state(next);
            if (e._done < done) back++;
            done = e._done;
            s.lanes.forEach((l, li) => { if (l.voice && last[li] !== l.voice.step) { last[li] = l.voice.step;
              if (li === 0 && next > 10) cuts.push(l.voice.t0); } });
            next += 1 / 60;
          }
        }
        // A fresh engine (as after a change) starts near now, not from the first step.
        const t = d.samples.length / 22050;
        const fresh = new m.live.LiveEngine(p, shards, live, 30);
        const t0 = performance.now();
        fresh.state(t);
        return { back, done, cuts, beats: d.beats, ms: performance.now() - t0, freshFirst: Math.min(...fresh._patternAt.keys()) };""")
    assert got["back"] == 0
    assert 220 <= got["done"] <= 245          # 30 s at 120 BPM, 4 steps a beat
    # The base layer cuts on the beat (every beat, or every other one): each cut is near a true beat.
    beats = got["beats"]
    off = sorted(min(abs(c - b) for b in beats) for c in got["cuts"])
    assert len(off) > 8 and off[len(off) // 2] < 0.02
    assert got["freshFirst"] > got["done"] - 80 and got["ms"] < 200
