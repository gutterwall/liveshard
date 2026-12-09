"""The whole app in Chrome, with a fake microphone playing a drum track: make a project, add a clip, cut shards,
listen, lock onto the beat, play shards to it, tap, record and show."""

from __future__ import annotations

import pytest

from conftest import launch, playwright
from media import clip, drums

BPM = 124.0


@pytest.fixture(scope="module")
def app(server, tmp_path_factory):
    d = tmp_path_factory.mktemp("media")
    drums(d / "drums.wav", bpm=BPM, seconds=60)
    for k in range(2):
        clip(d / f"clip{k}.webm", frames=240, hue=k * 90)
    with playwright.sync_playwright() as pw:
        browser = launch(pw, ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
                              f"--use-file-for-fake-audio-capture={d / 'drums.wav'}"])
        ctx = browser.new_context(viewport={"width": 1200, "height": 800})
        ctx.grant_permissions(["microphone"])
        pg = ctx.new_page()
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(f"{server}/web/index.html")
        pg.wait_for_function("window.liveshard !== undefined")
        yield pg, d
        browser.close()
    assert not errors, errors


def S(pg, expr):
    return pg.evaluate(f"() => {{ const S = window.liveshard.S; return {expr}; }}")


def settle(pg):
    """Lets the page catch up with frames the shard effects asked for, so the next test's timed taps aren't held up."""
    pg.evaluate("""async () => { const end = performance.now() + 10000;
        let quick = 0, last = performance.now();
        while (quick < 10 && performance.now() < end) {
          await new Promise(r => requestAnimationFrame(r));
          const now = performance.now();
          quick = now - last < 60 ? quick + 1 : 0;
          last = now;
        } }""")


def test_a_project_with_shards(app):
    pg, d = app
    pg.get_by_role("button", name="New project").click()
    pg.get_by_label("Name").fill("Friday")
    pg.get_by_role("button", name="Create").click()
    pg.wait_for_function("window.liveshard.S.view === 'edit'")
    assert S(pg, "S.tab") == "media"
    with pg.expect_file_chooser() as fc:
        pg.get_by_role("button", name="Add videos and photos…").click()
    fc.value.set_files([str(d / "clip0.webm"), str(d / "clip1.webm")])
    pg.wait_for_function("window.liveshard.S.project.sources.length === 2 && !window.liveshard.S.busy")
    pg.get_by_role("button", name="Cut shards").click()
    pg.wait_for_function("window.liveshard.S.pool && !window.liveshard.S.busy", timeout=60000)
    assert S(pg, "S.pool.shards.length") > 10


def test_it_listens_and_finds_the_beat(app):
    pg, _ = app
    pg.get_by_role("tab", name="Listen").click()
    pg.get_by_role("button", name="● Listen").first.click()
    pg.wait_for_function("window.liveshard.S.listening")
    pg.wait_for_function("window.liveshard.S.live.clock.locked", timeout=15000)
    # Give it a few seconds of the track to settle on the tempo.
    pg.wait_for_timeout(6000)
    tempo = S(pg, "S.live.tempo")
    assert tempo == pytest.approx(BPM, rel=0.02)
    assert S(pg, "S.live.confidence") > 0.3
    # The inputs are named now the page may use the microphone.
    assert S(pg, "S.inputs.length") >= 1


def test_shards_play_to_the_beat(app):
    pg, _ = app
    first = S(pg, "S.engine._done")
    pg.wait_for_timeout(2000)
    done = S(pg, "S.engine._done")
    # Two seconds at 124 BPM is a little over four beats, sixteen steps.
    assert 14 <= done - first <= 20
    lanes = S(pg, "S.engine.state(S.T).lanes.filter(l => l.voice).length")
    assert lanes >= 1
    # The picture is drawn: not all black.
    shot = pg.locator(".screen").screenshot()
    from io import BytesIO

    import numpy as np
    from PIL import Image

    img = np.asarray(Image.open(BytesIO(shot)).convert("L"))
    assert img.mean() > 10


def test_the_music_moves_the_meters(app):
    pg, _ = app
    seen = pg.evaluate("""async () => { const S = window.liveshard.S; const out = { beat: 0, bass: 0, gated: 0 };
        for (let i = 0; i < 60; i++) { const m = S.live.at(S.T); out.beat = Math.max(out.beat, m.beat);
          out.bass = Math.max(out.bass, m.bass); out.gated += S.live.listener.gated ? 1 : 0;
          await new Promise(r => setTimeout(r, 25)); } return out; }""")
    assert seen["beat"] > 0.8 and seen["bass"] > 0.5 and seen["gated"] == 0


def test_colour_delay_takes_over_when_it_is_quiet(app):
    pg, _ = app
    pg.get_by_role("tab", name="Shard timing").click()
    pg.get_by_label("Colour delay takes over").check()
    # Everything counts as quiet below 100%.
    pg.get_by_label("level").fill("1")
    pg.get_by_label("frames apart").fill("12")
    assert S(pg, "[S.project.prism.on, S.project.prism.level, S.project.prism.gap]") == [True, 1, 12]
    pg.wait_for_function("(window.liveshard.S.engine.state(window.liveshard.S.T).prism || {}).amount >= 1",
                         timeout=10000)
    frames = S(pg, "S.engine.state(S.T).prism.frames")
    assert len(frames) == 3 and len({f[0] for f in frames}) >= 1
    pg.wait_for_function("document.body.textContent.includes('Now: colour delay')", timeout=5000)
    # The picture is drawn: not all black.
    shot = pg.locator(".screen").screenshot()
    from io import BytesIO

    import numpy as np
    from PIL import Image

    assert np.asarray(Image.open(BytesIO(shot)).convert("L")).mean() > 10
    # Back to the layers.
    pg.get_by_label("Colour delay takes over").uncheck()
    assert S(pg, "S.engine.state(S.T).prism") is None
    pg.get_by_role("tab", name="Listen").click()


def test_effects_switched_on_by_the_music_and_the_rgb_delay(app):
    pg, _ = app
    pg.get_by_role("tab", name="Layers").click()
    # The colour delay on the whole picture, a gap of 4 frames.
    pg.get_by_label("rgb delay").last.fill("0.8")
    pg.get_by_label("frames apart").fill("4")
    pg.wait_for_function("window.liveshard.S.engine.state(window.liveshard.S.T).lanes.some(l => l.delayed)",
                         timeout=10000)
    assert S(pg, "S.project.prism.gap") == 4
    # A link that switches invert on when the music is above 0%, so always.
    pg.get_by_role("button", name="+ Link").click()
    card = pg.locator(".card").last
    card.get_by_label("how").select_option("above")
    card.get_by_label("effect").select_option("master.invert")
    card.get_by_label("music").select_option("tempo")
    card.get_by_label("tempo").fill("0")
    card.get_by_label("amount").fill("1")
    m = S(pg, "S.project.modulations[S.project.modulations.length - 1]")
    assert (m["source"], m["mode"], m["level"], m["target"], m["amount"]) == ("tempo", "above", 0, "master.invert", 1)
    assert "faster than" not in pg.content()   # (the shard effects' wording)
    assert S(pg, "S.engine.state(S.T).master.invert") == 1
    pg.get_by_role("button", name="✕").last.click()
    pg.get_by_label("rgb delay").last.fill("0")
    # A shard effect that strikes only when the tempo is slow.
    pg.get_by_role("tab", name="Shard effects").click()
    pg.get_by_label("only when").first.select_option("tempo")
    pg.get_by_label("when it is").first.select_option("below")
    name = S(pg, "Object.keys(S.project.shard_fx)[0]")
    assert {k: v for k, v in S(pg, f"S.project.shard_fx['{name}']").items() if k.startswith("when")} == \
        {"when": "tempo", "when_mode": "below", "when_level": 0.5}
    pg.get_by_role("button", name="All off").click()
    pg.get_by_role("tab", name="Listen").click()


def test_the_colour_delay_shard_effect_takes_over_a_layer(app):
    pg, _ = app
    pg.get_by_role("tab", name="Shard effects").click()
    # The Colour delay effect is the last one, after MilkDrop: on all the time, over layer 2.
    pg.get_by_label("how often").last.fill("1")
    pg.get_by_label("takes over").select_option("2")
    assert {k: S(pg, f"S.project.shard_fx.prism.{k}") for k in ("rate", "layer")} == {"rate": 1, "layer": 2}
    pg.wait_for_function("(st => 'prism' in st.events && st.lanes[1].delayed && st.lanes[1].delayed.order === 'rgb')"
                         "(window.liveshard.S.engine.state(window.liveshard.S.T))", timeout=15000)
    st = S(pg, "(st => ({lane: st.lanes[1], frames: S.engine.prism.layer(S.T, 1)}))(S.engine.state(S.T))")
    assert len(st["lane"]["delayed"]["frames"]) == 2 and st["lane"]["fx"]["rgb_delay"] > 0
    pg.get_by_role("button", name="All off").click()
    assert S(pg, "'prism' in S.engine.state(S.T).events") is False
    pg.get_by_role("tab", name="Listen").click()
    settle(pg)


def test_tapping_sets_the_tempo(app):
    pg, _ = app
    pg.keyboard.press("t")
    assert S(pg, "S.live.listener.taps.length") == 1
    # Four more, half a second apart (timed in the page, as a person's taps would be).
    pg.evaluate("""async () => { const start = performance.now();
        for (let i = 1; i <= 4; i++) {
          while (performance.now() < start + 500 * i) await new Promise(r => setTimeout(r, 2));
          window.liveshard.tap();
        } }""")
    # The page draws with software rendering here, so a tap can wait behind a slow frame: the exact arithmetic of
    # tapping is tested in test_live.py; this checks the taps reach the listener and the clock.
    tapped = S(pg, "S.live.listener.tapped")
    assert tapped == pytest.approx(120, rel=0.25)
    assert S(pg, "S.live.clock.bpm") == pytest.approx(tapped, rel=0.05) or S(pg, "S.settings.follow")
    pg.get_by_role("button", name="Forget the tapped tempo").click()
    assert S(pg, "S.live.listener.tapped") is None


def test_recording(app):
    pg, _ = app
    pg.get_by_role("button", name="● Rec").click()
    pg.wait_for_timeout(2500)
    pg.locator("button.on-air", has_text=":").click()
    pg.wait_for_function("window.liveshard.S.recordings.length === 1", timeout=10000)
    rec = pg.evaluate("() => { const r = window.liveshard.S.recordings[0]; return { size: r.size, type: r.blob.type, name: r.name }; }")
    assert rec["size"] > 10000 and rec["type"].startswith("video/")


def test_the_show_fills_the_window(app):
    pg, _ = app
    pg.keyboard.press("f")
    pg.wait_for_selector(".show canvas")
    w, h = pg.evaluate("() => [window.liveshard.S.canvas.width, window.liveshard.S.canvas.height]")
    assert w / h == pytest.approx(1200 / 800, rel=0.02)
    pg.wait_for_timeout(500)
    pg.keyboard.press("Escape")
    pg.wait_for_selector(".editor")


def test_the_light_filters_and_prism_effects_strike(app):
    pg, _ = app
    pg.get_by_role("tab", name="Shard effects").click()
    # Late, after the timed tests, as these effects are slow to draw without a graphics card and would hold up the timed tests.
    # Each effect's card, found by the start of its description, and a setting only its own panel has.
    for name, about, extra in (("facets", "Splits layers into many images", "images"),
                               ("grating", "Rainbows spread out from the lights", "rainbows"),
                               ("blast", "Rainbow beams and flares", "beams"),
                               ("love", "Each light becomes a glowing heart", "heart size"),
                               ("vortex", "Rainbow spirals wind out", "arms")):
        row = pg.locator(".fxrow").filter(has=pg.get_by_text(about))
        row.get_by_label(extra).wait_for()
        row.get_by_label("lights from" if name in ("blast", "love", "vortex") else "layers").wait_for()
        row.get_by_label("how often").fill("1")
        assert S(pg, f"S.project.shard_fx.{name}.rate") == 1
        pg.wait_for_function(f"'{name}' in window.liveshard.S.engine.state(window.liveshard.S.T).events", timeout=15000)
    pg.get_by_role("button", name="All off").click()
    # All off stops new strikes; wait for the ones under way to end, as they are slow to draw without a graphics card.
    pg.wait_for_function("Object.keys(window.liveshard.S.engine.state(window.liveshard.S.T).events).length === 0",
                         timeout=30000)
    pg.get_by_role("tab", name="Listen").click()
    settle(pg)


def test_settings_are_kept(app):
    pg, _ = app
    pg.get_by_label("gate").fill("-50")
    pg.wait_for_timeout(900)
    pid = S(pg, "S.id")
    kept = pg.evaluate("""async id => { const store = await import('/web/js/store.js');
        return (await store.get('projects', id)).live.gate; }""", pid)
    assert kept == -50
    pg.get_by_role("button", name="■ Stop").first.click()
    pg.wait_for_function("!window.liveshard.S.listening")
