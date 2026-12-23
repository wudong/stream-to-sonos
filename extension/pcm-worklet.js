// 50 ms of 48 kHz stereo per message: small enough to stay close to live,
// large enough to keep the upload rate at 20 requests per second.
const FRAMES = 2400;
class PCM extends AudioWorkletProcessor {
  constructor() { super(); this.samples = new Int16Array(FRAMES * 2); this.offset = 0; }
  process(inputs) {
    const channels = inputs[0];
    for (let i = 0; i < 128; i++) {
      for (let c = 0; c < 2; c++) {
        const value = Math.max(-1, Math.min(1, channels[c]?.[i] ?? channels[0]?.[i] ?? 0));
        this.samples[this.offset++] = value < 0 ? value * 32768 : value * 32767;
      }
      if (this.offset === this.samples.length) {
        this.port.postMessage(this.samples.buffer, [this.samples.buffer]);
        this.samples = new Int16Array(FRAMES * 2);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm", PCM);
