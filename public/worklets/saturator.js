// tanh saturator — for 808s and drill bass grit.
// Runs on the audio thread.
class SaturatorProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "drive", defaultValue: 3, minValue: 1, maxValue: 30, automationRate: "k-rate" },
      { name: "mix", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
    ];
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;

    const drive = parameters.drive[0];
    const mix = parameters.mix[0];
    const norm = Math.tanh(drive); // normalize so output level matches drive
    const dryGain = 1 - mix;
    const wetGain = mix * 0.85;

    for (let ch = 0; ch < input.length; ch++) {
      const inCh = input[ch];
      const outCh = output[ch];
      for (let i = 0; i < inCh.length; i++) {
        const dry = inCh[i];
        const wet = Math.tanh(dry * drive) / norm;
        outCh[i] = dry * dryGain + wet * wetGain;
      }
    }
    return true;
  }
}

registerProcessor("saturator", SaturatorProcessor);
