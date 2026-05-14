// Master limiter — soft-clip + lookahead-free brickwall above threshold.
// Runs on the audio thread.
class LimiterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "threshold", defaultValue: 0.92, minValue: 0.1, maxValue: 1.0 },
      { name: "ceiling", defaultValue: 0.98, minValue: 0.1, maxValue: 1.0 },
    ];
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;

    const threshold = parameters.threshold[0];
    const ceiling = parameters.ceiling[0];
    const range = 1 - threshold;

    for (let ch = 0; ch < input.length; ch++) {
      const inCh = input[ch];
      const outCh = output[ch];
      for (let i = 0; i < inCh.length; i++) {
        let s = inCh[i];
        if (s > threshold) {
          s = threshold + range * Math.tanh((s - threshold) / range);
        } else if (s < -threshold) {
          s = -threshold + range * Math.tanh((s + threshold) / range);
        }
        if (s > ceiling) s = ceiling;
        else if (s < -ceiling) s = -ceiling;
        outCh[i] = s;
      }
    }
    return true;
  }
}

registerProcessor("limiter", LimiterProcessor);
