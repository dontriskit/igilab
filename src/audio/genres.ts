import type { KitConfig, Pattern, PatternLength, Track, Step } from "./engine";
import { emptyPattern } from "./engine";

export type GenreId =
  | "trap"
  | "soundcloud"
  | "wavy-boom"
  | "hiphop"
  | "drill"
  | "chicago-drill"
  | "drain";

export interface Genre {
  id: GenreId;
  label: string;
  blurb: string;
  bpm: number;
  swing: number;
  length: PatternLength;
  kit: KitConfig;
  pattern: Pattern;
}

function on(pitch?: number, roll?: number, vel?: number): Step {
  const s: Step = { on: true };
  if (pitch !== undefined) s.pitch = pitch;
  if (roll !== undefined) s.roll = roll;
  if (vel !== undefined) s.vel = vel;
  return s;
}

function set(p: Pattern, track: Track, steps: Record<number, Step>) {
  for (const [idx, step] of Object.entries(steps)) {
    p[track][Number(idx)] = step;
  }
}

// ---------- trap (140 bpm, sliding 808, snappy hats) ----------
function trapPattern(): Pattern {
  const p = emptyPattern(16);
  set(p, "kick",  { 0: on(), 6: on(), 10: on() });
  set(p, "snare", { 4: on(), 12: on() });
  set(p, "hat",   {
    0: on(undefined, 1), 2: on(undefined, 1), 4: on(undefined, 1),
    6: on(undefined, 2, 0.85), 8: on(undefined, 1), 10: on(undefined, 1),
    12: on(undefined, 1), 14: on(undefined, 3, 0.9),
  });
  set(p, "bass", {
    0: on(0), 6: on(0), 10: on(3),
  });
  return p;
}

// ---------- soundcloud rap (75 bpm-ish double-time, lazy hats, sub bass) ----------
function soundcloudPattern(): Pattern {
  const p = emptyPattern(16);
  set(p, "kick",  { 0: on(), 7: on(), 10: on() });
  set(p, "snare", { 4: on(), 12: on() });
  set(p, "hat",   {
    0: on(undefined, 1, 0.8), 2: on(undefined, 1, 0.7), 4: on(undefined, 1, 0.8),
    6: on(undefined, 1, 0.7), 8: on(undefined, 1, 0.8), 10: on(undefined, 1, 0.7),
    12: on(undefined, 1, 0.8), 14: on(undefined, 2, 0.7),
  });
  set(p, "oh", { 14: on(undefined, 1, 0.5) });
  set(p, "bass", { 0: on(0), 7: on(-2), 10: on(-2) });
  set(p, "lead", { 0: on(0, undefined, 0.6), 4: on(3, undefined, 0.5), 8: on(7, undefined, 0.5), 12: on(5, undefined, 0.5) });
  return p;
}

// ---------- wavy boom bap (88 bpm, swung hats, dusty kit, no 808 slide) ----------
function wavyBoomPattern(): Pattern {
  const p = emptyPattern(16);
  set(p, "kick",  { 0: on(), 6: on(), 10: on() });
  set(p, "snare", { 4: on(), 12: on() });
  set(p, "hat",   {
    0: on(undefined, 1), 2: on(undefined, 1, 0.7), 4: on(undefined, 1),
    6: on(undefined, 1, 0.7), 8: on(undefined, 1), 10: on(undefined, 1, 0.7),
    12: on(undefined, 1), 14: on(undefined, 1, 0.7),
  });
  set(p, "perc", { 3: on(undefined, undefined, 0.6), 11: on(undefined, undefined, 0.6) });
  set(p, "bass", { 0: on(0), 6: on(5), 10: on(3) });
  set(p, "lead", { 0: on(0, undefined, 0.55), 8: on(7, undefined, 0.55) });
  return p;
}

// ---------- hip hop (90 bpm, straight boom bap) ----------
function hiphopPattern(): Pattern {
  const p = emptyPattern(16);
  set(p, "kick",  { 0: on(), 8: on(), 10: on() });
  set(p, "snare", { 4: on(), 12: on() });
  set(p, "hat",   {
    0: on(), 2: on(undefined, undefined, 0.7), 4: on(),
    6: on(undefined, undefined, 0.7), 8: on(),
    10: on(undefined, undefined, 0.7), 12: on(),
    14: on(undefined, undefined, 0.7),
  });
  set(p, "bass", { 0: on(0), 8: on(0), 10: on(-2) });
  return p;
}

// ---------- drill (144 bpm, half-time snare, drill hats, sliding 808) ----------
function drillPattern(): Pattern {
  const p = emptyPattern(16);
  set(p, "kick",  { 0: on(), 6: on(), 10: on() });
  set(p, "snare", { 8: on() });
  set(p, "clap",  { 8: on(undefined, undefined, 0.7) });
  set(p, "hat",   {
    0: on(undefined, 1), 2: on(undefined, 1),
    4: on(undefined, 2, 0.9), 6: on(undefined, 1),
    8: on(undefined, 1), 10: on(undefined, 3, 0.95),
    12: on(undefined, 1), 14: on(undefined, 2, 0.85),
  });
  set(p, "bass", { 0: on(0), 6: on(0), 10: on(-2), 14: on(-5) });
  return p;
}

// ---------- chicago drill (130 bpm, simpler, harder 808) ----------
function chicagoDrillPattern(): Pattern {
  const p = emptyPattern(16);
  set(p, "kick",  { 0: on(), 6: on(), 10: on(), 13: on() });
  set(p, "snare", { 4: on(), 12: on() });
  set(p, "hat",   {
    0: on(), 2: on(), 4: on(), 6: on(),
    8: on(undefined, 2, 0.9), 10: on(),
    12: on(), 14: on(undefined, 2, 0.9),
  });
  set(p, "bass", { 0: on(0), 6: on(0), 10: on(-3), 13: on(-3) });
  return p;
}

// ---------- drain (150 bpm, dark + distorted, swung) ----------
function drainPattern(): Pattern {
  const p = emptyPattern(16);
  set(p, "kick",  { 0: on(), 7: on(), 10: on() });
  set(p, "snare", { 4: on(), 12: on() });
  set(p, "hat",   {
    0: on(undefined, 1), 2: on(undefined, 1, 0.7),
    4: on(undefined, 2, 0.9), 6: on(undefined, 1, 0.7),
    8: on(undefined, 1), 10: on(undefined, 3, 0.95),
    12: on(undefined, 1), 14: on(undefined, 2, 0.85),
  });
  set(p, "perc", { 3: on(undefined, undefined, 0.6) });
  set(p, "bass", { 0: on(0), 7: on(-2), 10: on(-5), 13: on(-7) });
  set(p, "lead", { 0: on(0, undefined, 0.5), 4: on(-2, undefined, 0.5), 8: on(-5, undefined, 0.5), 12: on(-7, undefined, 0.5) });
  return p;
}

export const GENRES: Genre[] = [
  {
    id: "trap",
    label: "Trap",
    blurb: "140 BPM · sliding 808 · tight hats · snappy snare",
    bpm: 140,
    swing: 0,
    length: 16,
    kit: { kick: "trap", snare: "trap", hat: "tight", bass: "808", saturatorDrive: 4, bassSlide: true, rootMidi: 36 },
    pattern: trapPattern(),
  },
  {
    id: "soundcloud",
    label: "SoundCloud Rap",
    blurb: "150 BPM dt · sub bass · lazy hats · pluck lead",
    bpm: 150,
    swing: 0.15,
    length: 16,
    kit: { kick: "trap", snare: "trap", hat: "dusty", bass: "sub", saturatorDrive: 2.5, bassSlide: false, rootMidi: 34 },
    pattern: soundcloudPattern(),
  },
  {
    id: "wavy-boom",
    label: "Wavy Boom Bap",
    blurb: "88 BPM · swung hats · dusty kit · jazzy bass",
    bpm: 88,
    swing: 0.45,
    length: 16,
    kit: { kick: "boom", snare: "boom", hat: "dusty", bass: "sub", saturatorDrive: 2, bassSlide: false, rootMidi: 38 },
    pattern: wavyBoomPattern(),
  },
  {
    id: "hiphop",
    label: "Hip-Hop",
    blurb: "90 BPM · classic boom bap · straight hats",
    bpm: 90,
    swing: 0.25,
    length: 16,
    kit: { kick: "boom", snare: "boom", hat: "dusty", bass: "sub", saturatorDrive: 2, bassSlide: false, rootMidi: 38 },
    pattern: hiphopPattern(),
  },
  {
    id: "drill",
    label: "Drill (UK)",
    blurb: "144 BPM · half-time · rolling hats · sliding 808",
    bpm: 144,
    swing: 0.05,
    length: 16,
    kit: { kick: "drill", snare: "drill", hat: "drill", bass: "808", saturatorDrive: 5, bassSlide: true, rootMidi: 33 },
    pattern: drillPattern(),
  },
  {
    id: "chicago-drill",
    label: "Chicago Drill",
    blurb: "130 BPM · hard 808 · driving hats",
    bpm: 130,
    swing: 0,
    length: 16,
    kit: { kick: "drill", snare: "drill", hat: "drill", bass: "808", saturatorDrive: 6, bassSlide: false, rootMidi: 34 },
    pattern: chicagoDrillPattern(),
  },
  {
    id: "drain",
    label: "Drain",
    blurb: "150 BPM · distorted 808 · dark pluck · swung",
    bpm: 150,
    swing: 0.2,
    length: 16,
    kit: { kick: "drain", snare: "drain", hat: "drain", bass: "distorted", saturatorDrive: 9, bassSlide: true, rootMidi: 32 },
    pattern: drainPattern(),
  },
];

export function getGenre(id: GenreId): Genre {
  const g = GENRES.find((g) => g.id === id);
  if (!g) throw new Error(`unknown genre ${id}`);
  return g;
}
