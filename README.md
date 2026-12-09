# Liveshard

Shards of your clips, played live to the beat the microphone hears. Liveshard listens through a microphone (your phone's or computer's own, or any audio input), finds the tempo and the beat as the music plays, and cuts between random **shards** of your videos and photos on the beat, with the music's loudness, bass, highs and intensity driving colour, palettes and effects. Point it at a band, a DJ, a record player or the radio and put the picture on a big screen.

It is the live sibling of [Shardloom](https://github.com/gutterwall/shardloom), which makes music videos from a song file. Liveshard runs Shardloom's shards, step sequencer, shard effects (glitch, analog, film, pyrotechnics, colour, mirror, kaleidoscope prism, diffraction grating, light filters, MilkDrop-style visuals, colour delay) and shard timing, with the beat clock coming from what it hears instead of from a song's analysis.

## Use it

Open **https://gutterwall.github.io/liveshard/** in Chrome, Edge, Safari or Firefox, on a phone, tablet or computer. Add it to your home screen (Chrome: menu → *Add to home screen*; Safari: Share → *Add to Home Screen*) to use it like an app; it works offline once opened.

1. **New project**, then **Media → Add videos and photos…**, and **Cut shards**.
2. **Listen**, and allow the microphone. Play some music.
3. Within a couple of seconds it locks onto the beat (the green lamp blinks on the beat and the tempo shows) and the shards start cutting to it.
4. **Show** (or F) fills the screen with the picture. Tap the screen for the controls.

Everything stays on the device. The sound is analysed as it comes in and isn't kept, unless you press **Rec**.

## The Listen tab

- **Input:** which microphone or audio input it listens to. On a computer, an audio interface's line input (from a mixer or DJ booth) beats a microphone in a loud room. **Phone-call sound processing** (echo cancelling, noise suppression and automatic level) is off: it's made for voices and squashes the beat.
- **Meters:** the input level, the bass, mids and highs, onsets (new sounds starting), intensity and the beat, as the effects see them. Each is scaled against the last twenty seconds of music (the intensity against the last minute and a half), so loud and quiet rooms both use the full range, and steady music sits in the middle.
- **Gate:** sound quieter than this (the orange line on the input meter) is silence. In silence the picture rests (the music's levels fall to nothing) and the beat keeps time, so the shards carry on when the music comes back in on the same tempo. After a few seconds of silence, the next music is listened to afresh.
- **Tap:** tap along on the beat (or press T). One tap puts the beat where you tapped; two or more also set the tempo, and it then listens for the beat near that tempo until you press **Forget the tapped tempo**.
- **Tempo:** *follows the music*, or *held*, where it keeps the tempo and beat you tapped and doesn't follow what it hears (for music with a loose beat, or a long breakdown).
- **Shards change:** at the tempo, at half the tempo or at twice it.
- **Slowest / fastest:** the range it looks for the tempo in. If it hears twice or half the real tempo, narrow the range (or tap).
- **Picture ahead:** how far the picture runs ahead of what it hears, to make up for the microphone's and the screen's delays. If the cuts land late, move it up.
- **Show size:** the longest side of the picture in the show. Smaller runs smoother on phones and older computers.
- **Recordings:** **Rec** records the picture, with the sound it hears (untick *Record the sound with the picture* for the picture alone), as an MP4 or WebM. Save shares it to Photos, Files or another app, or downloads it.

## The other tabs

They're Shardloom's, and its [README](https://github.com/gutterwall/shardloom#the-editor) describes them in full:

- **Media:** the videos and photos shards are cut from, each with its share of the cuts, the part of it used (or several parts, in the **Trim…** editor), which layers it plays in, and the shape shards are cut for (wide, tall or square; the show fills the screen whatever the shape).
- **Layers:** each layer's blend, opacity, how it picks shards and its effects; the step grid (a lit step cuts to a new shard on that sixteenth of a bar) and the arrangement of patterns; whole-picture effects, including **rgb delay** (red, green and blue from frames a few apart, with **frames apart** and **colour order**); which effects the music moves, or switches on while it is above or below a level (a fast or slow tempo, high or low energy); when the palette changes.
- **Shard effects:** effects that strike now and then, on the beats or between them. **try** sets one off now. **only when** keeps one to the parts where the music is above or below a level: a fast or slow tempo, high or low energy and so on. **Colour delay**, under MilkDrop, takes over one layer (the one you choose, or a random one each strike) with the colour delay below, under the layer's blend and effects.
- **Shard timing:** hold each layer on one shard for beats at a time instead of cutting on the sequencer's steps, faster when the music is intense.
- **Colour delay** (in Shard timing): when the music goes quiet (or whatever you choose instead: a slow or fast tempo, loud passages ...), one shard plays slowly with its red, green and blue a few frames apart, so movement splits into colours and stillness lines up in true colour. When it passes, the layers and their effects come back.

**Pack** (projects list, or tap the project's name) makes a `.zip` of a project and its media, which Shardloom opens, on the phone or the desktop (choose a song for it there); a project packed in Shardloom opens here with **Open a packed project** (its song is left out).

## How it listens

The sound comes in through an audio worklet, is mixed to mono and resampled to 22,050 samples a second, and is analysed every 512 samples (about 43 times a second), as Shardloom analyses a song:

- **Levels:** a 2048-sample spectrum gives the bass (20–150 Hz), mids (150–2000 Hz), highs (2–10 kHz) and loudness.
- **Onsets:** spectral flux over 40 bands, evenly spaced in pitch, with the slow trend taken away. Kick drums and bass (the bands below 250 Hz) count twice towards the beat.
- **Tempo:** about five times a second, the onsets of the last eight seconds are autocorrelated. Each tempo is scored with its multiples (two, three and four beats on) and a gentle preference for tempos near 120, then refined by how tightly the onsets bunch up around its beat. The median of the last few estimates is the tempo. Twice or half the tempo already heard is taken as the same beat, so it doesn't jump between double and half time.
- **The beat:** each onset of the last four seconds votes for where in the beat it falls, as an angle round a circle, louder and newer ones more. The average angle is where the beats fall, and how well the votes agree is the confidence.
- **The beat clock** only runs forwards. Like a musician keeping time with a band, it speeds up or slows down to catch up with the beat it hears (about half the difference each beat) and learns any steady difference in tempo. When it's unsure, or in silence, it keeps going at the tempo it has. The engine asks it for the beat position at a time and the time of a beat, just as it asks a song's analysis.

On the test music (drums at 72 to 174 BPM, with and without a kick drum, loud off-beat hats, quiet and far away, and a change of tempo), it locks on within two seconds, finds the tempo within 1% and puts the beats within about 10 ms of the real ones.

## From a checkout

```sh
python -m http.server -d web 8000         # then open http://localhost:8000
```

Browsers allow the microphone only on `https://` pages and on `localhost`.

The tests run the app in Chrome through Playwright, with Chrome's fake microphone playing a made-up drum track:

```sh
python -m venv .venv
.venv/bin/pip install -r requirements-test.txt
.venv/bin/python -m pytest
```

`web/js/live.js` (the listener and the beat clock), `mic.js`, `capture-worklet.js` and `app.js` are Liveshard's own. The other modules in `web/js` are Shardloom's, unchanged except for `store.js`'s database name: `python tools/sync_shardloom.py ../shardloom` brings them up to date with a Shardloom checkout. `tools/make_icons.py` draws the PNG icons from `web/icons/icon.svg`.

`.github/workflows/web.yml` publishes `web/` to GitHub Pages on every push to `main` that changes it.

## License

MIT. See [LICENSE](LICENSE).
