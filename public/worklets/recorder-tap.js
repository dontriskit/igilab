// Recording tap — sits on the mic stream during recording, computes
// min/max peak pairs per ~1024-sample block, batches and posts to main
// thread so the UI can draw the waveform as it's being recorded.
//
// Output is unused (silent passthrough). Input must be connected.
class RecorderTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samplesPerPeak = 1024;
    this.batchPeaks = 16;
    this.acc = new Float32Array(this.samplesPerPeak);
    this.accCount = 0;
    this.batch = new Float32Array(this.batchPeaks * 2); // [min, max] pairs
    this.batchIdx = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const chCount = input.length;
    const blockLen = input[0].length;

    for (let i = 0; i < blockLen; i++) {
      let s = 0;
      for (let ch = 0; ch < chCount; ch++) s += input[ch][i];
      this.acc[this.accCount++] = s / chCount;

      if (this.accCount >= this.samplesPerPeak) {
        let mn = 1, mx = -1;
        for (let j = 0; j < this.samplesPerPeak; j++) {
          const v = this.acc[j];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        this.batch[this.batchIdx * 2] = mn;
        this.batch[this.batchIdx * 2 + 1] = mx;
        this.batchIdx++;
        this.accCount = 0;

        if (this.batchIdx >= this.batchPeaks) {
          this.port.postMessage(this.batch.slice(0, this.batchIdx * 2));
          this.batchIdx = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("recorder-tap", RecorderTapProcessor);
