import type { KitConfig, Pattern, PatternLength } from "@/audio/engine";

export interface SavedTrack {
  name: string;
  bpm: number;
  swing: number;
  length: PatternLength;
  kit: KitConfig;
  pattern: Pattern;
  savedAt: number;
}

const KEY = "igilab.tracks.v1";

function readAll(): Record<string, SavedTrack> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, SavedTrack>) {
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function listTracks(): SavedTrack[] {
  return Object.values(readAll()).sort((a, b) => b.savedAt - a.savedAt);
}

export function saveTrack(track: Omit<SavedTrack, "savedAt">): SavedTrack {
  const all = readAll();
  const full: SavedTrack = { ...track, savedAt: Date.now() };
  all[track.name] = full;
  writeAll(all);
  return full;
}

export function deleteTrack(name: string) {
  const all = readAll();
  delete all[name];
  writeAll(all);
}

export function loadTrack(name: string): SavedTrack | null {
  return readAll()[name] ?? null;
}
