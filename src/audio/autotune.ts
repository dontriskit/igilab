// In-browser autotune — offline pitch detection + scale-quantize → cents-detune schedule.
// "Classic" = YIN pitch detection. "AI" = multi-window YIN with median+confidence weighting.
// Limitation: scheduled detune on BufferSourceNode couples pitch with speed (no PSOLA in v1).
// Real pitch-preserving correction needs a worklet-side PSOLA / phase vocoder — TODO.
// True ML pitch (CREPE / SPICE) needs ~700KB-10MB weights via TF.js — TODO when bundling allows.

export type ScaleId =
  | "major"
  | "minor"
  | "harmonicMinor"
  | "minorPentatonic"
  | "majorPentatonic"
  | "blues"
  | "phrygianDominant"
  | "chromatic";

export const SCALES: Record<ScaleId, number[]> = {
  major:            [0, 2, 4, 5, 7, 9, 11],
  minor:            [0, 2, 3, 5, 7, 8, 10],
  harmonicMinor:    [0, 2, 3, 5, 7, 8, 11],
  minorPentatonic:  [0, 3, 5, 7, 10],
  majorPentatonic:  [0, 2, 4, 7, 9],
  blues:            [0, 3, 5, 6, 7, 10],
  phrygianDominant: [0, 1, 4, 5, 7, 8, 10],
  chromatic:        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};

export const SCALE_LABEL: Record<ScaleId, string> = {
  major: "major",
  minor: "minor",
  harmonicMinor: "harm minor",
  minorPentatonic: "minor pent",
  majorPentatonic: "major pent",
  blues: "blues",
  phrygianDominant: "phrygian dom",
  chromatic: "chromatic",
};

export type AutotuneMode = "classic" | "ai";

export interface AutotuneOpts {
  rootMidi: number;     // 0..127 — root note of the key
  scaleId: ScaleId;
  strength: number;     // 0..1 — fraction of correction applied
  mode: AutotuneMode;
}

export interface AutotunePoint {
  time: number;         // seconds into the clip (at native playback rate)
  cents: number;        // cents to add to detune at this time
  confidence: number;   // 0..1
}

export interface AutotunePlan {
  opts: AutotuneOpts;
  points: AutotunePoint[];
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export function midiToName(midi: number): string {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const oct = Math.floor(midi / 12) - 1;
  return `${name}${oct}`;
}

function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export function nearestInScale(midi: number, rootMidi: number, scale: number[]): number {
  const rootClass = ((rootMidi % 12) + 12) % 12;
  const targetOct = Math.round((midi - rootClass) / 12);
  let best = Infinity;
  let bestNote = midi;
  for (let oct = targetOct - 1; oct <= targetOct + 1; oct++) {
    for (const deg of scale) {
      const note = rootClass + oct * 12 + deg;
      const d = Math.abs(note - midi);
      if (d < best) {
        best = d;
        bestNote = note;
      }
    }
  }
  return bestNote;
}

// Decimate by factor `n` (no antialias — fine for fundamental detection 60-1100 Hz)
function decimate(input: Float32Array, n: number): Float32Array {
  const out = new Float32Array(Math.floor(input.length / n));
  for (let i = 0; i < out.length; i++) out[i] = input[i * n];
  return out;
}

// YIN pitch detection on a mono buffer window.
// Returns Hz (0 if unvoiced) and a confidence 0..1.
function yin(
  samples: Float32Array,
  sampleRate: number,
  minHz = 70,
  maxHz = 1100,
  threshold = 0.12,
): { hz: number; confidence: number } {
  const len = samples.length;
  const tauMin = Math.max(2, Math.floor(sampleRate / maxHz));
  const tauMax = Math.min(Math.floor(len / 2), Math.ceil(sampleRate / minHz));
  if (tauMax <= tauMin + 2) return { hz: 0, confidence: 0 };

  const d = new Float32Array(tauMax + 1);
  for (let tau = tauMin; tau <= tauMax; tau++) {
    let sum = 0;
    const upto = len - tau;
    for (let i = 0; i < upto; i++) {
      const delta = samples[i] - samples[i + tau];
      sum += delta * delta;
    }
    d[tau] = sum;
  }

  // cumulative mean normalized difference
  const dp = new Float32Array(tauMax + 1);
  let running = 0;
  let count = 0;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    running += d[tau];
    count++;
    dp[tau] = d[tau] / ((running / count) || 1);
  }

  let tau = -1;
  for (let t = tauMin; t <= tauMax; t++) {
    if (dp[t] < threshold) {
      while (t + 1 <= tauMax && dp[t + 1] < dp[t]) t++;
      tau = t;
      break;
    }
  }

  if (tau === -1) {
    // fallback: pick minimum of dp
    let minVal = Infinity;
    let minTau = -1;
    for (let t = tauMin; t <= tauMax; t++) {
      if (dp[t] < minVal) {
        minVal = dp[t];
        minTau = t;
      }
    }
    if (minTau === -1 || minVal > 0.7) return { hz: 0, confidence: 0 };
    tau = minTau;
  }

  // parabolic interpolation around tau
  const x0 = tau > tauMin ? dp[tau - 1] : dp[tau];
  const x1 = dp[tau];
  const x2 = tau < tauMax ? dp[tau + 1] : dp[tau];
  const a = (x0 + x2 - 2 * x1) / 2;
  const b = (x2 - x0) / 2;
  const betterTau = a !== 0 ? tau - b / (2 * a) : tau;
  const hz = sampleRate / betterTau;
  const confidence = Math.max(0, Math.min(1, 1 - dp[tau]));
  return { hz, confidence };
}

// AI mode: run YIN at multiple thresholds + median (more robust on noisy vocals)
function detectAI(samples: Float32Array, sampleRate: number): { hz: number; confidence: number } {
  const runs = [
    yin(samples, sampleRate, 70, 1100, 0.1),
    yin(samples, sampleRate, 70, 1100, 0.15),
    yin(samples, sampleRate, 70, 1100, 0.2),
  ];
  const valid = runs.filter((r) => r.hz > 0);
  if (valid.length === 0) return { hz: 0, confidence: 0 };
  valid.sort((a, b) => a.hz - b.hz);
  return valid[Math.floor(valid.length / 2)];
}

// Take 1-channel mono mix of the buffer.
function mixMono(buffer: AudioBuffer): Float32Array {
  const n = buffer.length;
  const out = new Float32Array(n);
  const chs = buffer.numberOfChannels;
  for (let ch = 0; ch < chs; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < n; i++) out[i] += data[i];
  }
  if (chs > 1) {
    const inv = 1 / chs;
    for (let i = 0; i < n; i++) out[i] *= inv;
  }
  return out;
}

// Median filter the per-window detected pitch (in semitones) to suppress octave jumps.
function medianFilter(values: Float32Array, window = 5): Float32Array {
  const out = new Float32Array(values.length);
  const buf = new Float32Array(window);
  const half = Math.floor(window / 2);
  for (let i = 0; i < values.length; i++) {
    let k = 0;
    for (let j = -half; j <= half; j++) {
      const idx = i + j;
      if (idx >= 0 && idx < values.length) buf[k++] = values[idx];
    }
    const slice = buf.subarray(0, k);
    const sorted = Array.from(slice).sort((a, b) => a - b);
    out[i] = sorted[Math.floor(sorted.length / 2)];
  }
  return out;
}

// Main offline analysis. Runs in chunks and yields to the event loop periodically
// so the UI stays responsive. Reports progress 0..1.
export async function analyzeClip(
  buffer: AudioBuffer,
  opts: AutotuneOpts,
  onProgress?: (p: number) => void,
): Promise<AutotunePoint[]> {
  const decimateFactor = buffer.sampleRate >= 44100 ? 2 : 1;
  const sr = buffer.sampleRate / decimateFactor;
  const mono = mixMono(buffer);
  const samples = decimateFactor > 1 ? decimate(mono, decimateFactor) : mono;

  const winSec = 0.05;     // 50 ms
  const hopSec = 0.025;    // 25 ms
  const winN = Math.floor(winSec * sr);
  const hopN = Math.floor(hopSec * sr);
  const N = samples.length;

  const scale = SCALES[opts.scaleId];
  const strength = Math.max(0, Math.min(1, opts.strength));

  // first pass: detect pitch per window
  const frameTimes: number[] = [];
  const detectedMidi = new Float32Array(Math.ceil((N - winN) / hopN) + 1);
  const confidence = new Float32Array(detectedMidi.length);
  const tmp = new Float32Array(winN);
  let frameIdx = 0;

  for (let i = 0; i + winN < N; i += hopN) {
    for (let j = 0; j < winN; j++) tmp[j] = samples[i + j];

    // RMS gate for silence
    let rms = 0;
    for (let j = 0; j < winN; j++) rms += tmp[j] * tmp[j];
    rms = Math.sqrt(rms / winN);
    let hz = 0;
    let conf = 0;
    if (rms > 0.004) {
      const res = opts.mode === "ai" ? detectAI(tmp, sr) : yin(tmp, sr);
      hz = res.hz;
      conf = res.confidence;
    }
    detectedMidi[frameIdx] = hz > 0 ? hzToMidi(hz) : 0;
    confidence[frameIdx] = conf;
    // time in the original (non-decimated) timeline
    frameTimes.push((i * decimateFactor) / buffer.sampleRate);
    frameIdx++;

    if (onProgress && (frameIdx & 31) === 0) {
      onProgress(i / N);
      // yield to event loop
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  }

  // median-filter pitch (in midi) to kill octave glitches; preserve 0 (unvoiced)
  const filtered = medianFilter(detectedMidi, 5);

  // build output: cents to snap to scale (scaled by strength)
  const points: AutotunePoint[] = [];
  let lastCents = 0;
  for (let i = 0; i < frameIdx; i++) {
    const midi = filtered[i];
    if (midi === 0 || confidence[i] < 0.35) {
      // unvoiced — decay toward 0 (no correction during silence)
      points.push({ time: frameTimes[i], cents: lastCents * 0.5, confidence: 0 });
      lastCents *= 0.5;
      continue;
    }
    const target = nearestInScale(midi, opts.rootMidi, scale);
    const fullCents = (target - midi) * 100;
    const cents = fullCents * strength;
    points.push({ time: frameTimes[i], cents, confidence: confidence[i] });
    lastCents = cents;
  }

  if (onProgress) onProgress(1);
  return points;
}
