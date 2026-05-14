export type Track = "kick" | "snare" | "clap" | "hat" | "oh" | "perc" | "bass" | "lead";

export interface Step {
  on: boolean;
  pitch?: number; // semitones from root — used by bass, lead
  roll?: number;  // 1 | 2 | 3 — extra subdivisions inside one 16th, used by hat / oh
  vel?: number;   // 0..1
}

export type Pattern = Record<Track, Step[]>;

export const TRACK_ORDER: Track[] = ["kick", "snare", "clap", "hat", "oh", "perc", "bass", "lead"];

export const STEP_OPTIONS = [16, 32] as const;
export type PatternLength = (typeof STEP_OPTIONS)[number];

export type KickStyle = "trap" | "boom" | "drill" | "drain";
export type SnareStyle = "trap" | "boom" | "drill" | "drain";
export type HatStyle = "tight" | "dusty" | "drill" | "drain";
export type BassStyle = "808" | "sub" | "distorted";

export interface KitConfig {
  kick: KickStyle;
  snare: SnareStyle;
  hat: HatStyle;
  bass: BassStyle;
  saturatorDrive: number;
  bassSlide: boolean;
  rootMidi: number; // e.g. 36 (C2) for 808
}

export function emptyStep(): Step {
  return { on: false };
}

export function emptyPattern(len: PatternLength = 16): Pattern {
  const make = () => Array.from({ length: len }, emptyStep);
  return {
    kick: make(), snare: make(), clap: make(), hat: make(),
    oh: make(), perc: make(), bass: make(), lead: make(),
  };
}

export function resizePattern(p: Pattern, len: PatternLength): Pattern {
  const next = emptyPattern(len);
  for (const t of TRACK_ORDER) {
    for (let i = 0; i < Math.min(len, p[t].length); i++) {
      next[t][i] = { ...p[t][i] };
    }
  }
  return next;
}

function midiToHz(midi: number) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

import { analyzeClip, type AutotuneOpts, type AutotunePoint } from "./autotune";

export interface ClipAutotune {
  enabled: boolean;
  opts: AutotuneOpts;
  points: AutotunePoint[];
}

export interface AudioClip {
  id: string;
  name: string;
  buffer: AudioBuffer;
  offset: number;       // seconds from transport zero
  volume: number;       // 0..1, track fader
  regionGain: number;   // dB on top of fader, applied at scheduling
  muted: boolean;
  pan: number;          // -1 (L) to +1 (R)
  pitchShift: number;   // semitones via BufferSource.detune
  playbackRate: number; // speed multiplier (1.0 = normal)
  reversed: boolean;
  autotune?: ClipAutotune;
  // runtime — engine-owned, never mutate from UI
  gainNode?: GainNode;
  pannerNode?: StereoPannerNode;
  source?: AudioBufferSourceNode;
}

function newId(): string {
  return (crypto as Crypto & { randomUUID?: () => string }).randomUUID?.()
    ?? `clip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export class AudioEngine {
  ctx: AudioContext | null = null;
  master: GainNode | null = null;
  bassBus: GainNode | null = null;
  drumBus: GainNode | null = null;
  leadBus: GainNode | null = null;
  audioBus: GainNode | null = null;
  sidechain: GainNode | null = null;
  limiter: AudioWorkletNode | null = null;
  saturator: AudioWorkletNode | null = null;

  audioClips: AudioClip[] = [];
  recordingState: "idle" | "recording" = "idle";
  private recorder: MediaRecorder | null = null;
  private recordStream: MediaStream | null = null;
  private recordChunks: Blob[] = [];
  recordStartedAt = 0;

  // live waveform peaks captured while recording (pairs of [min, max])
  recordingPeaks: Float32Array = new Float32Array(0);
  recordingPeaksLen = 0;
  recordingSamplesPerPeak = 1024;
  private recordSourceNode?: MediaStreamAudioSourceNode;
  private recordTapNode?: AudioWorkletNode;
  private recordTapSink?: GainNode;

  bpm = 140;
  swing = 0;       // 0..0.65 — delays the off 16th
  pattern: Pattern = emptyPattern(16);
  length: PatternLength = 16;
  kit: KitConfig = {
    kick: "trap", snare: "trap", hat: "tight", bass: "808",
    saturatorDrive: 4, bassSlide: true, rootMidi: 36,
  };
  masterGain = 0.85;
  isPlaying = false;

  private nextStepIndex = 0;
  private nextStepTime = 0;
  private playStartTime = 0;
  private lookaheadMs = 25;
  private scheduleAheadSec = 0.12;
  private intervalId: number | null = null;

  private workletsLoaded = new Set<string>();
  private async ensureWorklet(url: string) {
    if (!this.ctx) throw new Error("audio context missing");
    if (this.workletsLoaded.has(url)) return;
    try {
      await this.ctx.audioWorklet.addModule(url);
      this.workletsLoaded.add(url);
    } catch (err) {
      console.error("worklet load failed", url, err);
      throw err;
    }
  }

  async init() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    await this.ensureWorklet("/worklets/limiter.js");
    await this.ensureWorklet("/worklets/saturator.js");
    // recorder-tap is loaded lazily on first record — keeps init fast and resilient

    this.master = this.ctx.createGain();
    this.master.gain.value = this.masterGain;

    this.limiter = new AudioWorkletNode(this.ctx, "limiter");
    this.saturator = new AudioWorkletNode(this.ctx, "saturator");
    const driveParam = this.saturator.parameters.get("drive");
    if (driveParam) driveParam.value = this.kit.saturatorDrive;

    this.sidechain = this.ctx.createGain();
    this.sidechain.gain.value = 1.0;
    this.bassBus = this.ctx.createGain();
    this.bassBus.gain.value = 1.0;
    this.drumBus = this.ctx.createGain();
    this.drumBus.gain.value = 1.0;
    this.leadBus = this.ctx.createGain();
    this.leadBus.gain.value = 0.8;
    this.audioBus = this.ctx.createGain();
    this.audioBus.gain.value = 1.0;

    // bass: bassBus -> sidechain -> saturator -> master
    this.bassBus.connect(this.sidechain).connect(this.saturator).connect(this.master);
    this.drumBus.connect(this.master);
    this.leadBus.connect(this.master);
    this.audioBus.connect(this.master);
    this.master.connect(this.limiter).connect(this.ctx.destination);
  }

  async resume() {
    if (this.ctx && this.ctx.state !== "running") await this.ctx.resume();
  }

  setBpm(bpm: number) { this.bpm = bpm; }
  setSwing(s: number) { this.swing = Math.max(0, Math.min(0.65, s)); }
  setMaster(v: number) {
    this.masterGain = v;
    if (this.master) this.master.gain.value = v;
  }
  setKit(kit: Partial<KitConfig>) {
    this.kit = { ...this.kit, ...kit };
    const driveParam = this.saturator?.parameters.get("drive");
    if (driveParam) driveParam.value = this.kit.saturatorDrive;
  }

  play(fromSec = 0) {
    if (!this.ctx || this.isPlaying) return;
    this.isPlaying = true;
    const startsAt = this.ctx.currentTime + 0.06;
    this.playStartTime = startsAt - fromSec;
    const secondsPer16th = 60 / this.bpm / 4;
    if (fromSec <= 0) {
      this.nextStepIndex = 0;
      this.nextStepTime = startsAt;
    } else {
      // align next step to next 1/16 grid line at or after startsAt
      const stepsElapsed = (startsAt - this.playStartTime) / secondsPer16th;
      const nextStepN = Math.ceil(stepsElapsed - 1e-6);
      this.nextStepTime = this.playStartTime + nextStepN * secondsPer16th;
      this.nextStepIndex = nextStepN % this.length;
    }
    this.scheduler();
    this.intervalId = window.setInterval(() => this.scheduler(), this.lookaheadMs);
    this.startAllClips();
  }

  seek(seconds: number) {
    const wasPlaying = this.isPlaying;
    if (wasPlaying) this.stop();
    if (wasPlaying) this.play(Math.max(0, seconds));
    else {
      // when stopped, keep the position so the next play() picks it up
      this.pendingSeek = Math.max(0, seconds);
    }
  }

  pendingSeek = 0;

  stop() {
    // remember position so the next play() can resume from here (pause behavior)
    if (this.ctx && this.isPlaying) {
      this.pendingSeek = this.getCurrentTime();
    }
    this.isPlaying = false;
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.stopAllClips();
  }

  // explicit "rewind to zero" — separate from stop()
  rewind() {
    this.stop();
    this.pendingSeek = 0;
  }

  // ---------- audio clips ----------

  async decodeFile(file: File | Blob): Promise<AudioBuffer> {
    if (!this.ctx) throw new Error("engine not initialized");
    const arr = await file.arrayBuffer();
    return this.ctx.decodeAudioData(arr);
  }

  addAudioClip(opts: { name: string; buffer: AudioBuffer; offset?: number; volume?: number }): string {
    if (!this.ctx || !this.audioBus) throw new Error("engine not initialized");
    const id = newId();
    const gainNode = this.ctx.createGain();
    const pannerNode = this.ctx.createStereoPanner();
    const volume = opts.volume ?? 1.0;
    gainNode.gain.value = volume;
    gainNode.connect(pannerNode).connect(this.audioBus);
    const clip: AudioClip = {
      id, name: opts.name, buffer: opts.buffer,
      offset: opts.offset ?? 0, volume,
      regionGain: 0, muted: false, pan: 0,
      pitchShift: 0, playbackRate: 1.0, reversed: false,
      gainNode, pannerNode,
    };
    this.audioClips.push(clip);
    if (this.isPlaying) this.startClip(clip);
    return id;
  }

  removeAudioClip(id: string) {
    const idx = this.audioClips.findIndex((c) => c.id === id);
    if (idx < 0) return;
    const clip = this.audioClips[idx];
    this.stopClip(clip);
    clip.gainNode?.disconnect();
    this.audioClips.splice(idx, 1);
  }

  private applyClipGain(c: AudioClip) {
    if (!c.gainNode) return;
    if (c.muted) {
      c.gainNode.gain.value = 0;
      return;
    }
    const region = Math.pow(10, c.regionGain / 20);
    c.gainNode.gain.value = c.volume * region;
  }

  setClipVolume(id: string, v: number) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c) return;
    c.volume = v;
    this.applyClipGain(c);
  }

  setClipMute(id: string, mute: boolean) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c) return;
    c.muted = mute;
    this.applyClipGain(c);
  }

  setClipOffset(id: string, sec: number, restartAudio = true) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c) return;
    c.offset = sec;
    // skip restart while user is mid-drag — caller commits on pointer-up
    if (restartAudio && this.isPlaying) {
      this.stopClip(c);
      this.startClip(c);
    }
  }

  renameClip(id: string, name: string) {
    const c = this.audioClips.find((x) => x.id === id);
    if (c) c.name = name;
  }

  setClipPan(id: string, pan: number) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c) return;
    c.pan = Math.max(-1, Math.min(1, pan));
    if (c.pannerNode) c.pannerNode.pan.value = c.pan;
  }

  setClipPitch(id: string, semis: number) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c) return;
    c.pitchShift = semis;
    if (c.source) c.source.detune.value = semis * 100;
  }

  setClipRate(id: string, rate: number) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c) return;
    // wide range so a short take can be stretched across the whole beat
    c.playbackRate = Math.max(0.1, Math.min(8, rate));
    if (c.source) c.source.playbackRate.value = c.playbackRate;
  }

  setClipRegionGain(id: string, db: number) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c) return;
    c.regionGain = db;
    this.applyClipGain(c);
  }

  async computeAutotune(
    id: string,
    opts: AutotuneOpts,
    onProgress?: (p: number) => void,
  ): Promise<void> {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c) return;
    const points = await analyzeClip(c.buffer, opts, onProgress);
    c.autotune = { enabled: true, opts, points };
    if (this.isPlaying) {
      this.stopClip(c);
      this.startClip(c);
    }
  }

  setAutotuneEnabled(id: string, enabled: boolean) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c || !c.autotune) return;
    c.autotune.enabled = enabled;
    if (this.isPlaying) {
      this.stopClip(c);
      this.startClip(c);
    }
  }

  reverseClip(id: string) {
    const c = this.audioClips.find((x) => x.id === id);
    if (!c || !this.ctx) return;
    const old = c.buffer;
    const next = this.ctx.createBuffer(old.numberOfChannels, old.length, old.sampleRate);
    for (let ch = 0; ch < old.numberOfChannels; ch++) {
      const src = old.getChannelData(ch);
      const dst = next.getChannelData(ch);
      const n = src.length;
      for (let i = 0; i < n; i++) dst[i] = src[n - 1 - i];
    }
    c.buffer = next;
    c.reversed = !c.reversed;
    if (this.isPlaying) {
      this.stopClip(c);
      this.startClip(c);
    }
  }

  private startAllClips() {
    for (const c of this.audioClips) this.startClip(c);
  }

  private stopAllClips() {
    for (const c of this.audioClips) this.stopClip(c);
  }

  private startClip(clip: AudioClip) {
    if (!this.ctx || !clip.gainNode) return;
    const src = this.ctx.createBufferSource();
    src.buffer = clip.buffer;
    const baseCents = clip.pitchShift * 100;
    src.detune.value = baseCents;
    src.playbackRate.value = clip.playbackRate;
    src.connect(clip.gainNode);
    const when = this.playStartTime + clip.offset;
    let actualStart = when;
    let bufferSeek = 0;
    if (when >= this.ctx.currentTime) {
      src.start(when);
    } else {
      const seek = this.ctx.currentTime - when;
      if (seek < clip.buffer.duration / clip.playbackRate) {
        actualStart = this.ctx.currentTime;
        bufferSeek = seek * clip.playbackRate;
        src.start(this.ctx.currentTime, bufferSeek);
      } else {
        return;
      }
    }
    // autotune schedule — each point's time is in original-buffer seconds;
    // detune is in cents, smoothed via setTargetAtTime for the robotic glide.
    if (clip.autotune?.enabled && clip.autotune.points.length > 0) {
      const strength = clip.autotune.opts.strength;
      // higher strength → tighter snap (smaller time constant)
      const tc = 0.005 + (1 - strength) * 0.08;
      const rate = clip.playbackRate;
      for (const p of clip.autotune.points) {
        if (p.time < bufferSeek) continue;
        const at = actualStart + (p.time - bufferSeek) / rate;
        if (at < this.ctx.currentTime) continue;
        src.detune.setTargetAtTime(baseCents + p.cents, at, tc);
      }
    }
    clip.source = src;
  }

  private stopClip(clip: AudioClip) {
    if (clip.source) {
      try { clip.source.stop(); } catch { /* already stopped */ }
      clip.source.disconnect();
      clip.source = undefined;
    }
  }

  // ---------- mic recording ----------

  recordStartedTransport = 0;

  async startRecording(): Promise<void> {
    if (this.recordingState === "recording" || !this.ctx) return;
    // load the live-waveform worklet lazily — engine may have been init'd before this module existed
    try {
      await this.ensureWorklet("/worklets/recorder-tap.js");
    } catch {
      // can still record without live waveform — fall through
    }
    this.recordStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    this.recordChunks = [];
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : "audio/webm";
    this.recorder = new MediaRecorder(this.recordStream, { mimeType: mime });
    this.recorder.ondataavailable = (e) => {
      if (e.data.size > 0) this.recordChunks.push(e.data);
    };
    this.recorder.start();
    this.recordingState = "recording";
    this.recordStartedAt = performance.now();
    this.recordStartedTransport = this.isPlaying ? this.getCurrentTime() : (this.pendingSeek ?? 0);

    // live waveform tap — best-effort, doesn't fail recording if tap can't be set up
    this.recordingPeaks = new Float32Array(2048);
    this.recordingPeaksLen = 0;
    if (this.workletsLoaded.has("/worklets/recorder-tap.js")) {
      try {
        this.recordSourceNode = this.ctx.createMediaStreamSource(this.recordStream);
        this.recordTapNode = new AudioWorkletNode(this.ctx, "recorder-tap");
        this.recordTapNode.port.onmessage = (e) => this.appendRecordingPeaks(e.data as Float32Array);
        this.recordTapSink = this.ctx.createGain();
        this.recordTapSink.gain.value = 0;
        this.recordSourceNode
          .connect(this.recordTapNode)
          .connect(this.recordTapSink)
          .connect(this.ctx.destination);
      } catch (err) {
        console.warn("live waveform tap unavailable — recording continues without preview", err);
        this.teardownRecordingTap();
      }
    }
  }

  private appendRecordingPeaks(peaks: Float32Array) {
    const needed = this.recordingPeaksLen + peaks.length;
    if (needed > this.recordingPeaks.length) {
      const next = new Float32Array(Math.max(needed, this.recordingPeaks.length * 2));
      next.set(this.recordingPeaks);
      this.recordingPeaks = next;
    }
    this.recordingPeaks.set(peaks, this.recordingPeaksLen);
    this.recordingPeaksLen += peaks.length;
  }

  private teardownRecordingTap() {
    try { this.recordSourceNode?.disconnect(); } catch { /* noop */ }
    try { this.recordTapNode?.port.close(); } catch { /* noop */ }
    try { this.recordTapNode?.disconnect(); } catch { /* noop */ }
    try { this.recordTapSink?.disconnect(); } catch { /* noop */ }
    this.recordSourceNode = undefined;
    this.recordTapNode = undefined;
    this.recordTapSink = undefined;
  }

  async stopRecording(): Promise<{ name: string; buffer: AudioBuffer; offset: number } | null> {
    const rec = this.recorder;
    const stream = this.recordStream;
    if (!rec || this.recordingState !== "recording") return null;
    const done = new Promise<Blob>((resolve) => {
      rec.onstop = () => {
        const type = rec.mimeType || "audio/webm";
        resolve(new Blob(this.recordChunks, { type }));
      };
    });
    rec.stop();
    const blob = await done;
    stream?.getTracks().forEach((t) => t.stop());
    this.teardownRecordingTap();
    this.recorder = null;
    this.recordStream = null;
    this.recordChunks = [];
    this.recordingState = "idle";
    const buffer = await this.decodeFile(blob);
    const ts = new Date().toLocaleTimeString([], { hour12: false });
    return { name: `voc ${ts}`, buffer, offset: this.recordStartedTransport };
  }

  getCurrentStep(): number {
    if (!this.isPlaying || !this.ctx) return -1;
    const elapsed = this.ctx.currentTime - this.playStartTime;
    if (elapsed < 0) return 0;
    const secondsPer16th = 60 / this.bpm / 4;
    return Math.floor(elapsed / secondsPer16th) % this.length;
  }

  getCurrentTime(): number {
    if (!this.isPlaying || !this.ctx) return 0;
    return Math.max(0, this.ctx.currentTime - this.playStartTime);
  }

  private stepTime(step: number, base: number) {
    if (this.swing > 0 && step % 2 === 1) {
      const secondsPer16th = 60 / this.bpm / 4;
      return base + secondsPer16th * this.swing * 0.5;
    }
    return base;
  }

  private scheduler() {
    if (!this.ctx) return;
    const horizon = this.ctx.currentTime + this.scheduleAheadSec;
    while (this.nextStepTime < horizon) {
      const t = this.stepTime(this.nextStepIndex, this.nextStepTime);
      this.scheduleStep(this.nextStepIndex, t);
      const secondsPer16th = 60 / this.bpm / 4;
      this.nextStepTime += secondsPer16th;
      this.nextStepIndex = (this.nextStepIndex + 1) % this.length;
    }
  }

  private scheduleStep(step: number, time: number) {
    const p = this.pattern;
    if (p.kick[step]?.on) { this.kick(time, p.kick[step]); this.duckSidechain(time); }
    if (p.snare[step]?.on) this.snare(time, p.snare[step]);
    if (p.clap[step]?.on) this.clap(time, p.clap[step]);
    if (p.hat[step]?.on) this.scheduleRolled(p.hat[step], time, (t, v) => this.hat(t, v));
    if (p.oh[step]?.on) this.scheduleRolled(p.oh[step], time, (t, v) => this.oh(t, v));
    if (p.perc[step]?.on) this.perc(time, p.perc[step]);
    if (p.bass[step]?.on) this.bass(time, p.bass[step], step);
    if (p.lead[step]?.on) this.lead(time, p.lead[step]);
  }

  private scheduleRolled(s: Step, time: number, fn: (t: number, vel: number) => void) {
    const roll = Math.max(1, Math.min(3, s.roll ?? 1));
    const secondsPer16th = 60 / this.bpm / 4;
    const stride = secondsPer16th / roll;
    const vel = s.vel ?? 1;
    for (let i = 0; i < roll; i++) {
      fn(time + i * stride, vel * (i === 0 ? 1 : 0.78));
    }
  }

  private duckSidechain(time: number) {
    const sc = this.sidechain;
    if (!sc) return;
    sc.gain.cancelScheduledValues(time);
    sc.gain.setValueAtTime(0.35, time);
    sc.gain.exponentialRampToValueAtTime(1.0, time + 0.18);
  }

  // ---------- drum voices ----------

  private kick(time: number, s: Step) {
    const ctx = this.ctx!;
    const vel = s.vel ?? 1;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";

    const cfg = ({
      trap:  { startHz: 150, endHz: 38, decay: 0.42 },
      boom:  { startHz: 110, endHz: 50, decay: 0.55 },
      drill: { startHz: 170, endHz: 35, decay: 0.5 },
      drain: { startHz: 130, endHz: 30, decay: 0.6 },
    } as const)[this.kit.kick];

    osc.frequency.setValueAtTime(cfg.startHz, time);
    osc.frequency.exponentialRampToValueAtTime(cfg.endHz, time + 0.13);
    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.exponentialRampToValueAtTime(vel, time + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.001, time + cfg.decay);

    // tiny click for boom/drill: high-pitched body click
    if (this.kit.kick === "boom" || this.kit.kick === "drill") {
      const click = ctx.createOscillator();
      const cg = ctx.createGain();
      click.type = "triangle";
      click.frequency.value = 1800;
      cg.gain.setValueAtTime(0.25 * vel, time);
      cg.gain.exponentialRampToValueAtTime(0.001, time + 0.015);
      click.connect(cg).connect(this.drumBus!);
      click.start(time);
      click.stop(time + 0.02);
    }

    osc.connect(gain).connect(this.drumBus!);
    osc.start(time);
    osc.stop(time + cfg.decay + 0.05);
  }

  private snare(time: number, s: Step) {
    const ctx = this.ctx!;
    const vel = s.vel ?? 1;
    const cfg = ({
      trap:  { noiseHp: 1800, decay: 0.18, tone: 220, toneDecay: 0.12, noiseLvl: 0.7, toneLvl: 0.45 },
      boom:  { noiseHp: 1200, decay: 0.25, tone: 200, toneDecay: 0.16, noiseLvl: 0.55, toneLvl: 0.4 },
      drill: { noiseHp: 2200, decay: 0.14, tone: 240, toneDecay: 0.1,  noiseLvl: 0.75, toneLvl: 0.35 },
      drain: { noiseHp: 1500, decay: 0.22, tone: 190, toneDecay: 0.18, noiseLvl: 0.7,  toneLvl: 0.5 },
    } as const)[this.kit.snare];

    const noise = ctx.createBufferSource();
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * (cfg.decay + 0.04)), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    noise.buffer = buf;
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = cfg.noiseHp;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(cfg.noiseLvl * vel, time);
    ng.gain.exponentialRampToValueAtTime(0.001, time + cfg.decay);
    noise.connect(hp).connect(ng).connect(this.drumBus!);
    noise.start(time);
    noise.stop(time + cfg.decay + 0.02);

    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(cfg.tone, time);
    osc.frequency.exponentialRampToValueAtTime(cfg.tone / 2, time + cfg.toneDecay);
    const og = ctx.createGain();
    og.gain.setValueAtTime(cfg.toneLvl * vel, time);
    og.gain.exponentialRampToValueAtTime(0.001, time + cfg.toneDecay);
    osc.connect(og).connect(this.drumBus!);
    osc.start(time);
    osc.stop(time + cfg.toneDecay + 0.02);
  }

  private clap(time: number, s: Step) {
    const ctx = this.ctx!;
    const vel = s.vel ?? 1;
    // stacked 4 short bursts of band-passed noise for "clap" feel
    const offsets = [0, 0.012, 0.022, 0.032];
    for (const off of offsets) {
      const t = time + off;
      const noise = ctx.createBufferSource();
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.08), ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      noise.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 1500;
      bp.Q.value = 0.7;
      const g = ctx.createGain();
      const last = off === offsets[offsets.length - 1];
      g.gain.setValueAtTime((last ? 0.7 : 0.45) * vel, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + (last ? 0.18 : 0.04));
      noise.connect(bp).connect(g).connect(this.drumBus!);
      noise.start(t);
      noise.stop(t + 0.22);
    }
  }

  private hat(time: number, vel: number) {
    const ctx = this.ctx!;
    const cfg = ({
      tight: { hp: 8000, dur: 0.04, lvl: 0.35 },
      dusty: { hp: 6500, dur: 0.07, lvl: 0.32 },
      drill: { hp: 9000, dur: 0.03, lvl: 0.4 },
      drain: { hp: 7500, dur: 0.05, lvl: 0.36 },
    } as const)[this.kit.hat];

    const noise = ctx.createBufferSource();
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * (cfg.dur + 0.02)), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    noise.buffer = buf;
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = cfg.hp;
    const g = ctx.createGain();
    g.gain.setValueAtTime(cfg.lvl * vel, time);
    g.gain.exponentialRampToValueAtTime(0.001, time + cfg.dur);
    noise.connect(hp).connect(g).connect(this.drumBus!);
    noise.start(time);
    noise.stop(time + cfg.dur + 0.02);
  }

  private oh(time: number, vel: number) {
    const ctx = this.ctx!;
    const dur = 0.22;
    const noise = ctx.createBufferSource();
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    noise.buffer = buf;
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 7000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.32 * vel, time);
    g.gain.exponentialRampToValueAtTime(0.001, time + dur);
    noise.connect(hp).connect(g).connect(this.drumBus!);
    noise.start(time);
    noise.stop(time + dur + 0.02);
  }

  private perc(time: number, s: Step) {
    // metallic ping — short FM-ish blip via two oscillators
    const ctx = this.ctx!;
    const vel = s.vel ?? 1;
    const osc = ctx.createOscillator();
    osc.type = "square";
    const base = 880;
    osc.frequency.setValueAtTime(base, time);
    osc.frequency.exponentialRampToValueAtTime(base / 2, time + 0.08);
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = 1200;
    bp.Q.value = 4;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, time);
    g.gain.exponentialRampToValueAtTime(0.35 * vel, time + 0.005);
    g.gain.exponentialRampToValueAtTime(0.001, time + 0.12);
    osc.connect(bp).connect(g).connect(this.drumBus!);
    osc.start(time);
    osc.stop(time + 0.15);
  }

  private bass(time: number, s: Step, step: number) {
    const ctx = this.ctx!;
    const vel = s.vel ?? 1;
    const semis = s.pitch ?? 0;
    const targetHz = midiToHz(this.kit.rootMidi + semis);

    // detect slide: previous step in pattern is also a bass on-step
    const prevIdx = (step - 1 + this.length) % this.length;
    const prev = this.pattern.bass[prevIdx];
    const slide = this.kit.bassSlide && prev?.on;
    const fromHz = slide ? midiToHz(this.kit.rootMidi + (prev?.pitch ?? 0)) : targetHz * 2;

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(fromHz, time);
    osc.frequency.exponentialRampToValueAtTime(targetHz, time + (slide ? 0.05 : 0.04));

    const sub = this.kit.bass === "sub";
    const dist = this.kit.bass === "distorted";

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, time);
    g.gain.exponentialRampToValueAtTime((sub ? 0.85 : 1.0) * vel, time + 0.005);
    g.gain.exponentialRampToValueAtTime(0.001, time + (sub ? 0.7 : 0.55));

    // route through bassBus (which feeds saturator). Distorted = louder saturator drive baseline.
    osc.connect(g).connect(this.bassBus!);
    osc.start(time);
    osc.stop(time + (sub ? 0.75 : 0.6));

    // for distorted: add an octave-up harmonic to make the saturator bite harder
    if (dist) {
      const o2 = ctx.createOscillator();
      o2.type = "triangle";
      o2.frequency.setValueAtTime(fromHz * 2, time);
      o2.frequency.exponentialRampToValueAtTime(targetHz * 2, time + 0.05);
      const g2 = ctx.createGain();
      g2.gain.setValueAtTime(0.0001, time);
      g2.gain.exponentialRampToValueAtTime(0.35 * vel, time + 0.006);
      g2.gain.exponentialRampToValueAtTime(0.001, time + 0.5);
      o2.connect(g2).connect(this.bassBus!);
      o2.start(time);
      o2.stop(time + 0.55);
    }
  }

  private lead(time: number, s: Step) {
    // pluck-style: saw through bandpass with quick decay
    const ctx = this.ctx!;
    const vel = s.vel ?? 1;
    const semis = s.pitch ?? 12;
    const hz = midiToHz(this.kit.rootMidi + 24 + semis); // two octaves above root
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(hz, time);
    const bp = ctx.createBiquadFilter();
    bp.type = "lowpass";
    bp.frequency.setValueAtTime(hz * 6, time);
    bp.frequency.exponentialRampToValueAtTime(hz * 1.5, time + 0.2);
    bp.Q.value = 4;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, time);
    g.gain.exponentialRampToValueAtTime(0.32 * vel, time + 0.005);
    g.gain.exponentialRampToValueAtTime(0.001, time + 0.35);
    osc.connect(bp).connect(g).connect(this.leadBus!);
    osc.start(time);
    osc.stop(time + 0.4);
  }
}
