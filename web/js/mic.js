// The audio input: asks for the microphone (or another input), and hands its sound to the listener as it arrives.

import { Resampler } from "./live.js";

// The audio inputs this device has. Their names show only once the page may use the microphone.
export async function inputs() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter(d => d.kind === "audioinput" && d.deviceId !== "communications")
    .map((d, i) => ({ id: d.deviceId, label: d.label || `Input ${i + 1}` }));
}

export class Mic {
  // onSamples(samples at analysis.RATE, time of the first one in seconds on this.now()'s clock).
  constructor(onSamples) {
    this.onSamples = onSamples;
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.offset = null;
  }

  // Starts listening to input deviceId ("" for the default). Throws with a message a person can act on.
  async open(deviceId = "", { voice = false } = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(location.protocol === "http:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1"
        ? "The microphone needs a secure page (https)." : "This browser can't use a microphone.");
    }
    // Phone-call processing (echo cancelling, noise suppression, automatic level) is made for voices and squashes
    // music, so it is off unless asked for.
    const audio = { echoCancellation: voice, noiseSuppression: voice, autoGainControl: voice, channelCount: { ideal: 2 } };
    if (deviceId) audio.deviceId = { exact: deviceId };
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio });
    } catch (e) {
      if (e.name === "NotAllowedError" || e.name === "SecurityError") {
        throw new Error("The microphone is blocked. Allow it for this page in the browser's settings, then try again.");
      }
      if (e.name === "NotFoundError" || e.name === "OverconstrainedError") throw new Error("That input isn't connected.");
      if (e.name === "NotReadableError") throw new Error("Another app is using the microphone.");
      throw e;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC({ latencyHint: "interactive" });
    if (this.ctx.state === "suspended") await this.ctx.resume();
    const source = this.ctx.createMediaStreamSource(this.stream);
    const resampler = new Resampler(this.ctx.sampleRate);
    const deliver = (block, time) => {
      const out = resampler.push(block);
      // The time of the first sample out: the resampler hands on whole output samples, so near enough.
      if (out.length) this.onSamples(out, time);
    };
    const silent = this.ctx.createGain();
    silent.gain.value = 0;
    silent.connect(this.ctx.destination);
    try {
      await this.ctx.audioWorklet.addModule(new URL("./capture-worklet.js", import.meta.url));
      this.node = new AudioWorkletNode(this.ctx, "liveshard-capture", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      this.node.port.onmessage = e => deliver(e.data.samples, e.data.time);
    } catch {
      // No audio worklets (older browsers): the old way, on the page's own thread.
      const size = 2048;
      this.node = this.ctx.createScriptProcessor(size, 2, 1);
      this.node.onaudioprocess = e => {
        const ib = e.inputBuffer;
        const mono = new Float32Array(ib.length);
        for (let c = 0; c < ib.numberOfChannels; c++) {
          const ch = ib.getChannelData(c);
          for (let i = 0; i < ch.length; i++) mono[i] += ch[i] / ib.numberOfChannels;
        }
        deliver(mono, e.playbackTime - size / this.ctx.sampleRate);
      };
    }
    source.connect(this.node);
    this.node.connect(silent);
    this.source = source;
    const track = this.stream.getAudioTracks()[0];
    this.label = track ? track.label : "";
    this.deviceId = track && track.getSettings ? track.getSettings().deviceId || deviceId : deviceId;
    if (track) track.onended = () => { if (this.onEnded) this.onEnded(); };
    return this;
  }

  get sampleRate() {
    return this.ctx ? this.ctx.sampleRate : 0;
  }

  // The audio clock now, in seconds, smoothly between its updates (it moves in steps of a few milliseconds).
  now() {
    const ctx = this.ctx;
    if (!ctx) return 0;
    const wall = performance.now() / 1000;
    const off = ctx.currentTime - wall;
    // Follow the audio clock, but smoothly; it can only be late, so lean towards its newest values.
    if (this.offset === null || Math.abs(off - this.offset) > 0.2) this.offset = off;
    else this.offset += (off > this.offset ? 0.2 : 0.02) * (off - this.offset);
    return wall + this.offset;
  }

  close() {
    if (this.stream) for (const t of this.stream.getTracks()) t.stop();
    if (this.node) {
      try { this.node.disconnect(); } catch { /* gone */ }
      if (this.node.port) this.node.port.onmessage = null;
    }
    if (this.source) try { this.source.disconnect(); } catch { /* gone */ }
    if (this.ctx) this.ctx.close().catch(() => {});
    this.ctx = this.stream = this.node = this.source = null;
  }
}
