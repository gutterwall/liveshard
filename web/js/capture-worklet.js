// Runs on the audio thread: hands the input on to the page as mono blocks, each with the time of its first sample.

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 1024;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.start = 0;
  }

  process(inputs) {
    const chans = inputs[0];
    if (!chans || !chans.length) return true;
    const len = chans[0].length;
    for (let i = 0; i < len; i++) {
      let s = 0;
      for (const c of chans) s += c[i];
      if (this.n === 0) this.start = (currentFrame + i) / sampleRate;
      this.buf[this.n++] = s / chans.length;
      if (this.n === this.size) {
        this.port.postMessage({ samples: this.buf, time: this.start }, [this.buf.buffer]);
        this.buf = new Float32Array(this.size);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor("liveshard-capture", Capture);
