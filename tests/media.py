"""Test media made up on the spot: a drum track as a WAV (for Chrome's fake microphone) and a short video."""

from __future__ import annotations

import wave
from pathlib import Path

import numpy as np


def drums(path: Path, bpm: float = 124.0, seconds: float = 60.0, rate: int = 48000, offset: float = 0.25,
          gain: float = 0.5, seed: int = 3) -> list[float]:
    """Writes a 16-bit stereo WAV of kicks on every beat, a snare on 2 and 4, hats on the eighths and a bass note
    on each beat. Returns the beat times."""
    rng = np.random.default_rng(seed)
    n = int(seconds * rate)
    out = rng.uniform(-0.003, 0.003, n)
    period = 60.0 / bpm
    beats = list(np.arange(offset, seconds, period))

    def add(at: float, length: float, sig: np.ndarray):
        i0 = int(round(at * rate))
        m = min(len(sig), n - i0)
        if m > 0:
            out[i0:i0 + m] += sig[:m]

    t = lambda length: np.arange(int(length * rate)) / rate  # noqa: E731
    for k, b in enumerate(beats):
        x = t(0.35)
        phase = np.cumsum(2 * np.pi * (50 + 90 * np.exp(-x / 0.03)) / rate)
        add(b, 0.35, gain * np.sin(phase) * np.exp(-x / 0.12))
        if k % 2 == 1:
            x = t(0.2)
            add(b, 0.2, gain * 0.5 * (rng.uniform(-0.8, 0.8, len(x)) + 0.4 * np.sin(2 * np.pi * 190 * x)) * np.exp(-x / 0.07))
        for h, level in ((0.0, 0.15), (0.5, 0.25)):
            x = t(0.06)
            hiss = np.diff(rng.uniform(-1, 1, len(x) + 1))
            add(b + h * period, 0.06, gain * level * hiss * np.exp(-x / 0.015))
        x = t(period * 0.9)
        note = [55, 55, 65.4, 49][k % 4]
        add(b, period * 0.9, gain * 0.25 * np.sin(2 * np.pi * note * x) * np.minimum(1, x / 0.01) * np.exp(-x / 0.4))
    pcm = (np.clip(out, -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(np.repeat(pcm[:, None], 2, axis=1).tobytes())
    return beats


def clip(path: Path, frames: int = 60, width: int = 192, height: int = 108, hue: int = 0):
    """Writes a short WebM of a moving bar over a coloured ground."""
    import av

    with av.open(str(path), "w") as c:
        st = c.add_stream("libvpx", rate=30)
        st.width, st.height, st.pix_fmt = width, height, "yuv420p"
        for i in range(frames):
            img = np.zeros((height, width, 3), np.uint8)
            img[:] = [(hue + 40) % 256, 90, (200 - hue) % 256]
            x = (i * 3) % width
            img[:, x:x + 24] = 255
            for pkt in st.encode(av.VideoFrame.from_ndarray(img, format="rgb24")):
                c.mux(pkt)
        for pkt in st.encode():
            c.mux(pkt)
