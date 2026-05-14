import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Play, Square, Save, Trash2, Plus, Minus, Volume2, Circle, Mic, FlipHorizontal2, X } from "lucide-react";
import {
  AudioEngine,
  emptyPattern,
  resizePattern,
  type Pattern,
  type PatternLength,
  type Step,
  type Track,
} from "@/audio/engine";
import { GENRES, getGenre, type GenreId } from "@/audio/genres";
import {
  SCALES, SCALE_LABEL, midiToName as autotuneMidiToName,
  type ScaleId, type AutotuneMode, type AutotuneOpts,
} from "@/audio/autotune";
import { cn } from "@/lib/utils";
import { deleteTrack, listTracks, loadTrack, saveTrack, type SavedTrack } from "@/lib/storage";

interface TrackUI {
  id: Track;
  label: string;
  color: string;
  // does this track support per-step pitch?
  pitched: boolean;
  // does this track support roll counts?
  rollable: boolean;
}

interface AudioClipUI {
  id: string;
  name: string;
  buffer: AudioBuffer;
  duration: number;     // seconds (recomputed when buffer changes)
  offset: number;       // seconds from transport zero
  volume: number;       // 0..1 fader
  regionGain: number;   // dB, applied on top
  muted: boolean;
  solo: boolean;
  pan: number;          // -1 (L) to +1 (R)
  pitchShift: number;   // semitones
  playbackRate: number; // 0.25..4
  reversed: boolean;
  color: string;
  autotune?: {
    enabled: boolean;
    rootMidi: number;
    scaleId: ScaleId;
    strength: number;
    mode: AutotuneMode;
    pointCount: number;
  };
}

type SnapMode = "off" | "1/16" | "1/4" | "1";
const SNAP_OPTIONS: { id: SnapMode; label: string; beats: number }[] = [
  { id: "off",  label: "off",  beats: 0 },
  { id: "1/16", label: "1/16", beats: 0.25 },
  { id: "1/4",  label: "1/4",  beats: 1 },
  { id: "1",    label: "1",    beats: 4 },
];

function snapSeconds(sec: number, snapBeats: number, bpm: number): number {
  if (snapBeats <= 0) return Math.max(0, sec);
  const secondsPerBeat = 60 / bpm;
  const grid = snapBeats * secondsPerBeat;
  return Math.max(0, Math.round(sec / grid) * grid);
}

const TRACK_COLORS = [
  "#10b981", // emerald (bandlab default)
  "#a78bfa", // violet
  "#f59e0b", // amber
  "#22d3ee", // cyan
  "#f472b6", // pink
  "#fb923c", // orange
];

const TRACK_UI: TrackUI[] = [
  { id: "kick",  label: "KICK", color: "bg-red-500",     pitched: false, rollable: false },
  { id: "snare", label: "SNR",  color: "bg-amber-400",   pitched: false, rollable: false },
  { id: "clap",  label: "CLP",  color: "bg-yellow-300",  pitched: false, rollable: false },
  { id: "hat",   label: "HH",   color: "bg-cyan-400",    pitched: false, rollable: true  },
  { id: "oh",    label: "OH",   color: "bg-teal-400",    pitched: false, rollable: true  },
  { id: "perc",  label: "PRC",  color: "bg-emerald-400", pitched: false, rollable: false },
  { id: "bass",  label: "808",  color: "bg-fuchsia-500", pitched: true,  rollable: false },
  { id: "lead",  label: "LEAD", color: "bg-violet-400",  pitched: true,  rollable: false },
];

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
function midiToName(midi: number) {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

export default function App() {
  const engineRef = useRef<AudioEngine | null>(null);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [currentStep, setCurrentStep] = useState(-1);

  // Track config (all derived from genre by default but user-editable)
  const initialGenre = GENRES[0];
  const [genreId, setGenreId] = useState<GenreId>(initialGenre.id);
  const [bpm, setBpm] = useState(initialGenre.bpm);
  const [swing, setSwing] = useState(initialGenre.swing);
  const [length, setLength] = useState<PatternLength>(initialGenre.length);
  const [rootMidi, setRootMidi] = useState(initialGenre.kit.rootMidi);
  const [pattern, setPattern] = useState<Pattern>(() => initialGenre.pattern);
  const [kit, setKit] = useState(initialGenre.kit);
  const [master, setMaster] = useState(0.85);
  const [selected, setSelected] = useState<{ track: Track; step: number } | null>(null);

  const [saveName, setSaveName] = useState("");
  const [saved, setSaved] = useState<SavedTrack[]>([]);

  // ---------- audio tracks (loaded files + mic recordings) ----------
  const [audioTracks, setAudioTracks] = useState<AudioClipUI[]>([]);
  const [isRecording, setIsRecording] = useState(false);
  const [recElapsed, setRecElapsed] = useState(0);
  const [transportTime, setTransportTime] = useState(0);
  const [zoom, setZoom] = useState(40); // pixels per bar
  const [snap, setSnap] = useState<SnapMode>("1/4");
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const timelineScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => setSaved(listTracks()), []);

  // ---------- engine plumbing ----------
  const ensureEngine = useCallback(async () => {
    if (!engineRef.current) {
      const e = new AudioEngine();
      await e.init();
      engineRef.current = e;
      setReady(true);
    }
    const e = engineRef.current;
    e.pattern = pattern;
    e.length = length;
    e.setBpm(bpm);
    e.setSwing(swing);
    e.setKit({ ...kit, rootMidi });
    e.setMaster(master);
    await e.resume();
    return e;
  }, [pattern, length, bpm, swing, kit, rootMidi, master]);

  // keep live engine in sync with state without recreating it
  useEffect(() => { if (engineRef.current) engineRef.current.pattern = pattern; }, [pattern]);
  useEffect(() => { if (engineRef.current) engineRef.current.length = length; }, [length]);
  useEffect(() => { engineRef.current?.setBpm(bpm); }, [bpm]);
  useEffect(() => { engineRef.current?.setSwing(swing); }, [swing]);
  useEffect(() => { engineRef.current?.setKit({ ...kit, rootMidi }); }, [kit, rootMidi]);
  useEffect(() => { engineRef.current?.setMaster(master); }, [master]);

  // playhead — drives drum-grid step + timeline-second cursor + auto-scroll.
  // setState is throttled to ~20 Hz (50 ms) to avoid re-rendering the whole timeline
  // 60 times per second — which during recording caused tab stalls.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let lastReact = 0;
    const REACT_INTERVAL_MS = 50;
    const headerColWidth = 220;
    const tick = () => {
      const e = engineRef.current;
      if (e) {
        const t = e.getCurrentTime();
        const now = performance.now();
        if (now - lastReact >= REACT_INTERVAL_MS) {
          lastReact = now;
          setCurrentStep(e.getCurrentStep());
          setTransportTime(t);
        }
        // auto-scroll can still run every frame — it touches DOM directly, no React
        const scrollEl = timelineScrollRef.current;
        if (scrollEl) {
          const secondsPerBar = (60 / bpm) * 4;
          const pixelsPerSecond = zoom / secondsPerBar;
          const playheadAbs = headerColWidth + t * pixelsPerSecond;
          const scrollLeft = scrollEl.scrollLeft;
          if (playheadAbs > scrollLeft + scrollEl.clientWidth * 0.8) {
            scrollEl.scrollLeft = Math.max(0, playheadAbs - scrollEl.clientWidth * 0.2);
          } else if (playheadAbs < scrollLeft) {
            scrollEl.scrollLeft = Math.max(0, playheadAbs - 40);
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, bpm, zoom]);

  const togglePlay = useCallback(async () => {
    const e = await ensureEngine();
    if (playing) {
      e.stop();
      setPlaying(false);
      setCurrentStep(-1);
    } else {
      const from = e.pendingSeek ?? 0;
      e.pendingSeek = 0;
      e.play(from);
      setPlaying(true);
    }
  }, [ensureEngine, playing]);

  // ---------- genre load ----------
  function pickGenre(id: GenreId) {
    const g = getGenre(id);
    setGenreId(id);
    setBpm(g.bpm);
    setSwing(g.swing);
    setLength(g.length);
    setRootMidi(g.kit.rootMidi);
    setKit(g.kit);
    setPattern(resizePattern(g.pattern, g.length));
    setSelected(null);
  }

  // ---------- pattern editing ----------
  function setStep(track: Track, step: number, mut: (s: Step) => Step) {
    setPattern((p) => {
      const arr = [...p[track]];
      arr[step] = mut(arr[step] ?? { on: false });
      return { ...p, [track]: arr };
    });
  }

  function toggleStep(track: Track, step: number) {
    setStep(track, step, (s) => ({ ...s, on: !s.on }));
    setSelected({ track, step });
  }

  function clearAll() {
    setPattern(emptyPattern(length));
    setSelected(null);
  }

  function changeLength(next: PatternLength) {
    setLength(next);
    setPattern((p) => resizePattern(p, next));
  }

  // ---------- save/load ----------
  function handleSave() {
    const name = (saveName.trim() || `${getGenre(genreId).label} ${new Date().toLocaleTimeString()}`).slice(0, 60);
    saveTrack({ name, bpm, swing, length, kit: { ...kit, rootMidi }, pattern });
    setSaveName("");
    setSaved(listTracks());
  }
  function handleLoad(name: string) {
    const t = loadTrack(name);
    if (!t) return;
    setBpm(t.bpm);
    setSwing(t.swing);
    setLength(t.length);
    setRootMidi(t.kit.rootMidi);
    setKit(t.kit);
    setPattern(resizePattern(t.pattern, t.length));
    setSelected(null);
  }
  function handleDelete(name: string) {
    deleteTrack(name);
    setSaved(listTracks());
  }

  // ---------- audio track handlers ----------
  const importFiles = useCallback(async (files: FileList | File[]) => {
    const e = await ensureEngine();
    for (const file of Array.from(files)) {
      try {
        const buffer = await e.decodeFile(file);
        const baseName = file.name.replace(/\.[^.]+$/, "");
        const id = e.addAudioClip({ name: baseName, buffer });
        setAudioTracks((prev) => [
          ...prev,
          {
            id, name: baseName, buffer,
            duration: buffer.duration, offset: 0,
            volume: 1, regionGain: 0, muted: false, solo: false,
            pan: 0, pitchShift: 0, playbackRate: 1, reversed: false,
            color: TRACK_COLORS[prev.length % TRACK_COLORS.length],
          },
        ]);
      } catch (err) {
        console.error("audio decode failed for", file.name, err);
      }
    }
  }, [ensureEngine]);

  const toggleRecord = useCallback(async () => {
    const e = await ensureEngine();
    if (isRecording) {
      const result = await e.stopRecording();
      setIsRecording(false);
      setRecElapsed(0);
      if (result) {
        const id = e.addAudioClip({
          name: result.name,
          buffer: result.buffer,
          offset: result.offset,
        });
        setAudioTracks((prev) => [
          ...prev,
          {
            id, name: result.name, buffer: result.buffer,
            duration: result.buffer.duration, offset: result.offset,
            volume: 1, regionGain: 0, muted: false, solo: false,
            pan: 0, pitchShift: 0, playbackRate: 1, reversed: false,
            color: TRACK_COLORS[prev.length % TRACK_COLORS.length],
          },
        ]);
      }
    } else {
      try {
        await e.startRecording();
        setIsRecording(true);
      } catch (err) {
        console.error("mic access denied or failed", err);
        alert("nie udało się włączyć mikrofonu — sprawdź uprawnienia w przeglądarce");
      }
    }
  }, [ensureEngine, isRecording]);

  useEffect(() => {
    if (!isRecording) return;
    const id = window.setInterval(() => {
      const e = engineRef.current;
      if (e) setRecElapsed((performance.now() - e.recordStartedAt) / 1000);
    }, 100);
    return () => clearInterval(id);
  }, [isRecording]);

  function removeAudioTrack(id: string) {
    engineRef.current?.removeAudioClip(id);
    setAudioTracks((prev) => prev.filter((t) => t.id !== id));
  }
  function setAudioVolume(id: string, v: number) {
    engineRef.current?.setClipVolume(id, v);
    setAudioTracks((prev) => prev.map((t) => (t.id === id ? { ...t, volume: v } : t)));
  }
  function toggleAudioMute(id: string) {
    setAudioTracks((prev) =>
      prev.map((t) => {
        if (t.id !== id) return t;
        const next = !t.muted;
        engineRef.current?.setClipMute(id, next);
        return { ...t, muted: next };
      }),
    );
  }
  function setAudioOffset(id: string, off: number, commit = true) {
    engineRef.current?.setClipOffset(id, off, commit);
    setAudioTracks((prev) => prev.map((t) => (t.id === id ? { ...t, offset: off } : t)));
  }
  function renameAudio(id: string, name: string) {
    engineRef.current?.renameClip(id, name);
    setAudioTracks((prev) => prev.map((t) => (t.id === id ? { ...t, name } : t)));
  }
  function setAudioPan(id: string, pan: number) {
    engineRef.current?.setClipPan(id, pan);
    setAudioTracks((prev) => prev.map((t) => (t.id === id ? { ...t, pan } : t)));
  }
  function setAudioPitch(id: string, semis: number) {
    engineRef.current?.setClipPitch(id, semis);
    setAudioTracks((prev) => prev.map((t) => (t.id === id ? { ...t, pitchShift: semis } : t)));
  }
  function setAudioRate(id: string, rate: number) {
    engineRef.current?.setClipRate(id, rate);
    setAudioTracks((prev) => prev.map((t) => (t.id === id ? { ...t, playbackRate: rate } : t)));
  }
  function setAudioRegionGain(id: string, db: number) {
    engineRef.current?.setClipRegionGain(id, db);
    setAudioTracks((prev) => prev.map((t) => (t.id === id ? { ...t, regionGain: db } : t)));
  }
  async function applyAutotune(id: string, opts: AutotuneOpts, onProgress?: (p: number) => void) {
    const e = engineRef.current;
    if (!e) return;
    await e.computeAutotune(id, opts, onProgress);
    setAudioTracks((prev) =>
      prev.map((t) =>
        t.id === id
          ? {
              ...t,
              autotune: {
                enabled: true,
                rootMidi: opts.rootMidi,
                scaleId: opts.scaleId,
                strength: opts.strength,
                mode: opts.mode,
                pointCount: e.audioClips.find((c) => c.id === id)?.autotune?.points.length ?? 0,
              },
            }
          : t,
      ),
    );
  }
  function setAutotuneEnabled(id: string, enabled: boolean) {
    engineRef.current?.setAutotuneEnabled(id, enabled);
    setAudioTracks((prev) =>
      prev.map((t) => (t.id === id && t.autotune ? { ...t, autotune: { ...t.autotune, enabled } } : t)),
    );
  }
  function reverseAudio(id: string) {
    const e = engineRef.current;
    if (!e) return;
    e.reverseClip(id);
    // pull the freshly reversed buffer back to UI so waveform redraws
    const clip = e.audioClips.find((c) => c.id === id);
    if (!clip) return;
    setAudioTracks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, buffer: clip.buffer, reversed: clip.reversed } : t)),
    );
  }

  const seekTo = useCallback(async (seconds: number) => {
    const e = await ensureEngine();
    const wasPlaying = playing;
    if (wasPlaying) {
      e.stop();
      e.play(Math.max(0, seconds));
    } else {
      setTransportTime(Math.max(0, seconds));
      e.pendingSeek = Math.max(0, seconds);
    }
  }, [ensureEngine, playing]);

  function onDropFiles(e: React.DragEvent) {
    e.preventDefault();
    if (e.dataTransfer.files.length > 0) importFiles(e.dataTransfer.files);
  }
  function onDragOverFiles(e: React.DragEvent) {
    e.preventDefault();
  }

  // ---------- keyboard ----------
  const lastSpaceRef = useRef(0);
  const rewindAndPlay = useCallback(async () => {
    const e = await ensureEngine();
    if (e.isPlaying) e.stop();
    e.pendingSeek = 0;
    setTransportTime(0);
    if (timelineScrollRef.current) timelineScrollRef.current.scrollLeft = 0;
    e.play(0);
    setPlaying(true);
  }, [ensureEngine]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.code === "Space") {
        e.preventDefault();
        if (e.repeat) return;
        const now = performance.now();
        if (now - lastSpaceRef.current < 350) {
          lastSpaceRef.current = 0;
          rewindAndPlay();
        } else {
          lastSpaceRef.current = now;
          togglePlay();
        }
      } else if (e.key === "Escape") {
        setSelected(null);
        setSelectedClipId(null);
      } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && selectedClipId) {
        e.preventDefault();
        // ctrl = 1 ms, shift = 100 ms, default = 10 ms
        const stepMs = e.ctrlKey ? 1 : e.shiftKey ? 100 : 10;
        const dir = e.key === "ArrowLeft" ? -1 : 1;
        const clip = audioTracks.find((t) => t.id === selectedClipId);
        if (!clip) return;
        const next = Math.max(0, Math.round((clip.offset + (dir * stepMs) / 1000) * 1000) / 1000);
        setAudioOffset(selectedClipId, next, true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay, rewindAndPlay, selectedClipId, audioTracks]);

  const selectedTrackUI = selected ? TRACK_UI.find((t) => t.id === selected.track) : null;
  const selectedStep = selected ? pattern[selected.track][selected.step] : null;

  return (
    <div className="min-h-screen p-4 sm:p-6 max-w-[1400px] mx-auto space-y-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-3">
          <h1 className="text-3xl font-bold tracking-tight">iglab</h1>
          <span className="text-muted-foreground text-xs font-mono uppercase tracking-widest">
            trap · soundcloud · wavy boom · hip-hop · drill · chicago drill · drain
          </span>
        </div>
        <span className="text-xs text-muted-foreground font-mono">
          {ready ? "engine ready" : "press play to unlock audio"} · space = play/stop · double-space = rewind to start
        </span>
      </header>

      {/* genre strip */}
      <div className="rounded-lg border bg-card p-3 flex flex-wrap gap-2">
        {GENRES.map((g) => (
          <button
            key={g.id}
            onClick={() => pickGenre(g.id)}
            className={cn(
              "px-3 py-2 rounded-md text-xs font-bold uppercase tracking-wider transition-colors cursor-pointer border",
              genreId === g.id
                ? "bg-primary text-primary-foreground border-primary"
                : "bg-transparent border-border hover:bg-accent",
            )}
            title={g.blurb}
          >
            {g.label}
          </button>
        ))}
        <div className="ml-auto text-xs text-muted-foreground font-mono self-center hidden md:block">
          {getGenre(genreId).blurb}
        </div>
      </div>

      {/* transport */}
      <div className="rounded-lg border bg-card p-4 flex flex-wrap items-center gap-4">
        <button
          onClick={togglePlay}
          className={cn(
            "h-12 w-12 rounded-md flex items-center justify-center transition-colors cursor-pointer",
            playing
              ? "bg-destructive text-destructive-foreground hover:opacity-90"
              : "bg-primary text-primary-foreground hover:opacity-90",
          )}
          aria-label={playing ? "stop" : "play"}
        >
          {playing ? <Square className="h-5 w-5" /> : <Play className="h-5 w-5 ml-0.5" />}
        </button>

        <NumField label="bpm" value={bpm} min={40} max={240} onChange={setBpm} width="w-20" />

        <SliderField label="swing" value={swing} min={0} max={0.65} step={0.05} onChange={setSwing} format={(v) => `${Math.round(v * 100)}%`} />

        <div className="flex items-center gap-2">
          <label className="text-xs text-muted-foreground uppercase tracking-wider">len</label>
          <div className="flex">
            {[16, 32].map((n) => (
              <button
                key={n}
                onClick={() => changeLength(n as PatternLength)}
                className={cn(
                  "h-10 px-3 text-xs font-mono border first:rounded-l-md last:rounded-r-md -ml-px first:ml-0 cursor-pointer",
                  length === n ? "bg-primary text-primary-foreground border-primary" : "bg-transparent border-border hover:bg-accent",
                )}
              >
                {n}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <label className="text-xs text-muted-foreground uppercase tracking-wider">root</label>
          <button onClick={() => setRootMidi(rootMidi - 1)} className="h-8 w-8 rounded-md border border-border hover:bg-accent cursor-pointer flex items-center justify-center">
            <Minus className="h-3 w-3" />
          </button>
          <div className="font-mono text-sm w-14 text-center">{midiToName(rootMidi)}</div>
          <button onClick={() => setRootMidi(rootMidi + 1)} className="h-8 w-8 rounded-md border border-border hover:bg-accent cursor-pointer flex items-center justify-center">
            <Plus className="h-3 w-3" />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <Volume2 className="h-4 w-4 text-muted-foreground" />
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={master}
            onChange={(e) => setMaster(Number(e.target.value))}
            className="w-24 accent-foreground"
          />
        </div>

        <button
          onClick={clearAll}
          className="ml-auto h-10 px-4 rounded-md border border-border text-xs uppercase tracking-wider hover:bg-accent cursor-pointer"
        >
          clear
        </button>
      </div>

      {/* timeline — primary DAW surface */}
      <Timeline
        tracks={audioTracks}
        bpm={bpm}
        zoom={zoom}
        setZoom={setZoom}
        snap={snap}
        setSnap={setSnap}
        transportTime={transportTime}
        playing={playing}
        isRecording={isRecording}
        recElapsed={recElapsed}
        selectedClipId={selectedClipId}
        setSelectedClipId={setSelectedClipId}
        engineRef={engineRef}
        fileInputRef={fileInputRef}
        scrollRef={timelineScrollRef}
        onImportFiles={importFiles}
        onToggleRecord={toggleRecord}
        onDrop={onDropFiles}
        onDragOver={onDragOverFiles}
        onSeek={seekTo}
        onTrackVolume={setAudioVolume}
        onTrackMute={toggleAudioMute}
        onTrackSolo={(id) =>
          setAudioTracks((prev) => prev.map((t) => (t.id === id ? { ...t, solo: !t.solo } : t)))
        }
        onTrackPan={setAudioPan}
        onTrackOffset={setAudioOffset}
        onTrackRate={setAudioRate}
        onTrackRename={renameAudio}
        onTrackDelete={removeAudioTrack}
      />

      {/* selected clip editor pane */}
      {selectedClipId && (() => {
        const clip = audioTracks.find((t) => t.id === selectedClipId);
        if (!clip) return null;
        return (
          <ClipEditor
            clip={clip}
            bpm={bpm}
            onClose={() => setSelectedClipId(null)}
            onOffset={(v) => setAudioOffset(clip.id, v, true)}
            onPitch={(v) => setAudioPitch(clip.id, v)}
            onRate={(v) => setAudioRate(clip.id, v)}
            onRegionGain={(v) => setAudioRegionGain(clip.id, v)}
            onReverse={() => reverseAudio(clip.id)}
            onApplyAutotune={(opts, prog) => applyAutotune(clip.id, opts, prog)}
            onToggleAutotune={(v) => setAutotuneEnabled(clip.id, v)}
          />
        );
      })()}

      {/* drum machine — collapsible secondary surface */}
      <details className="rounded-lg border bg-card overflow-hidden" open>
        <summary className="px-4 py-2.5 cursor-pointer text-xs font-bold uppercase tracking-widest text-muted-foreground hover:bg-accent flex items-center gap-2">
          <span>drum machine · step sequencer</span>
          <span className="ml-auto text-[10px] font-mono normal-case tracking-normal opacity-60">
            click to collapse / expand
          </span>
        </summary>
        <div className="p-3 sm:p-4 space-y-4 border-t border-border">

      {/* grid */}
      <div className="rounded-lg border bg-card p-3 sm:p-4">
        <StepGrid
          pattern={pattern}
          length={length}
          currentStep={currentStep}
          selected={selected}
          onToggle={toggleStep}
          onSelect={(track, step) => setSelected({ track, step })}
        />
      </div>

      {/* inspector + save */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_360px] gap-4">
        <div className="rounded-lg border bg-card p-4">
          {selected && selectedTrackUI && selectedStep ? (
            <StepInspector
              ui={selectedTrackUI}
              step={selectedStep}
              rootMidi={rootMidi}
              onChange={(mut) => setStep(selected.track, selected.step, mut)}
              onClose={() => setSelected(null)}
              stepIndex={selected.step}
            />
          ) : (
            <div className="text-xs text-muted-foreground font-mono">
              click a lit cell to edit its pitch / roll / velocity · click an empty cell to enable it · esc to close
            </div>
          )}
        </div>

        <div className="rounded-lg border bg-card p-4 space-y-3">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder="track name"
              className="flex-1 h-9 px-2 rounded-md bg-input border border-border text-sm"
            />
            <button
              onClick={handleSave}
              className="h-9 px-3 rounded-md bg-primary text-primary-foreground hover:opacity-90 text-xs font-bold uppercase tracking-wider cursor-pointer flex items-center gap-1"
            >
              <Save className="h-3.5 w-3.5" /> save
            </button>
          </div>

          <div className="space-y-1 max-h-56 overflow-auto">
            {saved.length === 0 && (
              <div className="text-xs text-muted-foreground font-mono">no saved tracks yet</div>
            )}
            {saved.map((t) => (
              <div key={t.name} className="flex items-center gap-2 group">
                <button
                  onClick={() => handleLoad(t.name)}
                  className="flex-1 text-left px-2 py-1.5 rounded hover:bg-accent text-sm cursor-pointer font-mono"
                  title={`${t.bpm} bpm · ${t.length} steps`}
                >
                  <span className="text-foreground">{t.name}</span>
                  <span className="ml-2 text-xs text-muted-foreground">{t.bpm}</span>
                </button>
                <button
                  onClick={() => handleDelete(t.name)}
                  className="opacity-0 group-hover:opacity-100 h-7 w-7 rounded hover:bg-destructive/20 text-destructive cursor-pointer flex items-center justify-center"
                  aria-label="delete"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
        </div>
      </details>

      <footer className="text-xs text-muted-foreground space-y-1 pt-2">
        <p>
          web audio · two <code className="px-1 rounded bg-muted">AudioWorklet</code> processors on the audio thread (master limiter + 808 saturator) · sample-accurate scheduler with 100 ms lookahead · side-chain duck on kick → bass
        </p>
        <p>808 / lead are pitched per step · hat / open-hat support 16th + 32nd + triplet rolls · slide between consecutive 808 notes (toggle via kit / genre)</p>
      </footer>
    </div>
  );
}

// ---------- step grid ----------

function StepGrid({
  pattern, length, currentStep, selected, onToggle, onSelect,
}: {
  pattern: Pattern;
  length: PatternLength;
  currentStep: number;
  selected: { track: Track; step: number } | null;
  onToggle: (track: Track, step: number) => void;
  onSelect: (track: Track, step: number) => void;
}) {
  // 16 or 32 columns
  const gridCols = useMemo(() => ({
    gridTemplateColumns: `repeat(${length}, minmax(0, 1fr))`,
  }), [length]);

  return (
    <div className="space-y-1.5">
      {/* beat numbers */}
      <div className="flex items-center gap-3 pl-14">
        <div className="grid gap-1 flex-1" style={gridCols}>
          {Array.from({ length }, (_, i) => (
            <div
              key={i}
              className={cn(
                "text-[10px] font-mono text-center tabular-nums",
                i % 4 === 0 ? "text-muted-foreground" : "text-muted-foreground/40",
                currentStep === i && "text-foreground font-bold",
              )}
            >
              {i % 4 === 0 ? i / 4 + 1 : ""}
            </div>
          ))}
        </div>
      </div>

      {TRACK_UI.map((tui) => (
        <div key={tui.id} className="flex items-center gap-3">
          <div className="w-12 text-xs font-bold tracking-wider text-muted-foreground">
            {tui.label}
          </div>
          <div className="grid gap-1 flex-1" style={gridCols}>
            {pattern[tui.id].map((s, step) => {
              const isSel = selected?.track === tui.id && selected?.step === step;
              const isCurrent = currentStep === step;
              const isBeat = step % 4 === 0;
              return (
                <button
                  key={step}
                  onClick={() => onToggle(tui.id, step)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    if (s.on) onSelect(tui.id, step);
                  }}
                  className={cn(
                    "h-9 sm:h-10 rounded transition-all cursor-pointer relative",
                    s.on
                      ? `${tui.color} shadow-sm`
                      : isBeat
                        ? "bg-muted-foreground/15 hover:bg-muted-foreground/25"
                        : "bg-muted hover:bg-muted-foreground/20",
                    isCurrent && "ring-2 ring-foreground",
                    isSel && "outline outline-2 outline-foreground/80 outline-offset-1",
                  )}
                  aria-label={`${tui.id} step ${step + 1}`}
                >
                  {s.on && tui.pitched && s.pitch !== undefined && s.pitch !== 0 && (
                    <span className="absolute inset-0 flex items-center justify-center text-[10px] font-mono font-bold text-black/70">
                      {s.pitch > 0 ? `+${s.pitch}` : s.pitch}
                    </span>
                  )}
                  {s.on && tui.rollable && (s.roll ?? 1) > 1 && (
                    <span className="absolute top-0.5 right-0.5 text-[9px] font-mono font-bold text-black/80">
                      ×{s.roll}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------- step inspector ----------

function StepInspector({
  ui, step, rootMidi, stepIndex, onChange, onClose,
}: {
  ui: TrackUI;
  step: Step;
  rootMidi: number;
  stepIndex: number;
  onChange: (mut: (s: Step) => Step) => void;
  onClose: () => void;
}) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className={cn("h-3 w-3 rounded", ui.color)} />
          <span className="text-sm font-bold tracking-wider">{ui.label}</span>
          <span className="text-xs text-muted-foreground font-mono">step {stepIndex + 1}</span>
          {step.on ? (
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400">ON</span>
          ) : (
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted text-muted-foreground">OFF</span>
          )}
        </div>
        <button onClick={onClose} className="text-xs text-muted-foreground hover:text-foreground cursor-pointer">close</button>
      </div>

      <div className="flex items-center gap-2">
        <button
          onClick={() => onChange((s) => ({ ...s, on: !s.on }))}
          className={cn(
            "h-8 px-3 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer border",
            step.on ? "bg-primary text-primary-foreground border-primary" : "bg-transparent border-border hover:bg-accent",
          )}
        >
          {step.on ? "enabled" : "enable"}
        </button>
      </div>

      <SliderField
        label="velocity"
        value={step.vel ?? 1}
        min={0.2}
        max={1}
        step={0.05}
        onChange={(v) => onChange((s) => ({ ...s, vel: v }))}
        format={(v) => `${Math.round(v * 100)}%`}
      />

      {ui.pitched && (
        <SliderField
          label="pitch"
          value={step.pitch ?? 0}
          min={-12}
          max={12}
          step={1}
          onChange={(v) => onChange((s) => ({ ...s, pitch: v }))}
          format={(v) => {
            const note = midiToName(rootMidi + (ui.id === "lead" ? 24 : 0) + v);
            const semis = v > 0 ? `+${v}` : v;
            return `${semis} (${note})`;
          }}
        />
      )}

      {ui.rollable && (
        <div className="flex items-center gap-2">
          <label className="text-xs text-muted-foreground uppercase tracking-wider w-20">roll</label>
          <div className="flex">
            {[1, 2, 3].map((n) => (
              <button
                key={n}
                onClick={() => onChange((s) => ({ ...s, roll: n }))}
                className={cn(
                  "h-8 px-3 text-xs font-mono border first:rounded-l-md last:rounded-r-md -ml-px first:ml-0 cursor-pointer",
                  (step.roll ?? 1) === n ? "bg-primary text-primary-foreground border-primary" : "bg-transparent border-border hover:bg-accent",
                )}
              >
                ×{n}
              </button>
            ))}
          </div>
          <span className="text-xs text-muted-foreground font-mono">
            {(step.roll ?? 1) === 1 ? "single" : (step.roll ?? 1) === 2 ? "32nd" : "triplet"}
          </span>
        </div>
      )}
    </div>
  );
}

// ---------- small fields ----------

function NumField({ label, value, min, max, onChange, width = "w-20" }: {
  label: string; value: number; min: number; max: number; onChange: (v: number) => void; width?: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <label className="text-xs text-muted-foreground uppercase tracking-wider">{label}</label>
      <input
        type="number"
        value={value}
        min={min}
        max={max}
        onChange={(e) => onChange(Number(e.target.value))}
        className={cn("h-10 px-2 rounded-md bg-input border border-border text-center font-mono text-lg", width)}
      />
    </div>
  );
}

// ---------- timeline (BandLab-style) ----------

function Timeline({
  tracks, bpm, zoom, setZoom, snap, setSnap, transportTime, playing,
  isRecording, recElapsed, selectedClipId, setSelectedClipId, engineRef,
  fileInputRef, scrollRef, onImportFiles, onToggleRecord, onDrop, onDragOver, onSeek,
  onTrackVolume, onTrackMute, onTrackSolo, onTrackPan, onTrackOffset, onTrackRate, onTrackRename, onTrackDelete,
}: {
  tracks: AudioClipUI[];
  bpm: number;
  zoom: number;
  setZoom: (z: number) => void;
  snap: SnapMode;
  setSnap: (s: SnapMode) => void;
  transportTime: number;
  playing: boolean;
  isRecording: boolean;
  recElapsed: number;
  selectedClipId: string | null;
  setSelectedClipId: (id: string | null) => void;
  engineRef: React.RefObject<AudioEngine | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onImportFiles: (files: FileList | File[]) => void;
  onToggleRecord: () => void;
  onDrop: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onSeek: (sec: number) => void;
  onTrackVolume: (id: string, v: number) => void;
  onTrackMute: (id: string) => void;
  onTrackSolo: (id: string) => void;
  onTrackPan: (id: string, pan: number) => void;
  onTrackOffset: (id: string, off: number, commit: boolean) => void;
  onTrackRate: (id: string, rate: number) => void;
  onTrackRename: (id: string, name: string) => void;
  onTrackDelete: (id: string) => void;
}) {
  const headerColWidth = 220;
  const rowHeight = 72;
  const rulerHeight = 28;

  const secondsPerBar = (60 / bpm) * 4;
  const pixelsPerSecond = zoom / secondsPerBar;
  const maxEnd = tracks.reduce((m, t) => Math.max(m, t.offset + t.duration / t.playbackRate), 0);
  const requiredBars = Math.ceil(maxEnd / secondsPerBar);
  const barCount = Math.max(24, requiredBars + 4);
  const timelineWidth = barCount * zoom;

  const playheadPx = Math.max(0, transportTime * pixelsPerSecond);
  const totalSec = maxEnd;
  const remainingSec = Math.max(0, totalSec - transportTime);

  return (
    <div className="rounded-lg border bg-card overflow-hidden">
      {/* toolbar */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*"
          multiple
          onChange={(e) => e.target.files && onImportFiles(e.target.files)}
          className="hidden"
        />
        <button
          onClick={() => fileInputRef.current?.click()}
          className="h-8 px-3 rounded-md bg-primary text-primary-foreground hover:opacity-90 text-xs font-bold uppercase tracking-wider cursor-pointer flex items-center gap-1.5"
        >
          <Plus className="h-3.5 w-3.5" /> Add Track
        </button>
        <button
          onClick={onToggleRecord}
          className={cn(
            "h-8 px-3 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer flex items-center gap-1.5 border",
            isRecording
              ? "bg-destructive text-destructive-foreground border-destructive animate-pulse"
              : "border-border hover:bg-accent",
          )}
        >
          <Circle className={cn("h-3 w-3", isRecording && "fill-current")} />
          {isRecording ? `stop · ${formatTime(recElapsed)}` : "record"}
        </button>
        <div className="ml-auto flex items-center gap-3 text-xs text-muted-foreground font-mono">
          <div className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-muted/40 border border-border">
            <span className="text-foreground tabular-nums">{formatTimeLong(transportTime)}</span>
            <span className="opacity-50">/</span>
            <span className="tabular-nums">{formatTimeLong(totalSec)}</span>
            <span className="ml-1 opacity-60 tabular-nums">−{formatTimeLong(remainingSec)}</span>
          </div>

          <div className="flex items-center gap-1 pl-3 border-l border-border">
            <span className="text-[10px] uppercase tracking-wider">snap</span>
            <div className="flex">
              {SNAP_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  onClick={() => setSnap(opt.id)}
                  className={cn(
                    "h-6 px-2 text-[10px] font-mono border first:rounded-l-md last:rounded-r-md -ml-px first:ml-0 cursor-pointer",
                    snap === opt.id
                      ? "bg-primary text-primary-foreground border-primary"
                      : "bg-transparent border-border hover:bg-accent",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-1 pl-3 border-l border-border">
            <button
              onClick={() => setZoom(Math.max(16, Math.round(zoom * 0.8)))}
              className="h-6 w-6 rounded border border-border hover:bg-accent cursor-pointer flex items-center justify-center"
              aria-label="zoom out"
            >
              <Minus className="h-3 w-3" />
            </button>
            <span className="text-[10px] tabular-nums w-8 text-center">{zoom}px</span>
            <button
              onClick={() => setZoom(Math.min(160, Math.round(zoom * 1.25)))}
              className="h-6 w-6 rounded border border-border hover:bg-accent cursor-pointer flex items-center justify-center"
              aria-label="zoom in"
            >
              <Plus className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>

      {/* timeline scroll area */}
      <div
        ref={scrollRef}
        onDrop={onDrop}
        onDragOver={onDragOver}
        className="overflow-auto relative"
        style={{ maxHeight: "60vh" }}
      >
        <div
          className="grid relative"
          style={{
            gridTemplateColumns: `${headerColWidth}px ${timelineWidth}px`,
          }}
        >
          {/* ruler row */}
          <div
            className="sticky left-0 top-0 z-30 bg-card border-b border-r border-border flex items-center justify-end pr-2"
            style={{ height: `${rulerHeight}px` }}
          >
            <span className="text-[10px] font-mono uppercase tracking-widest text-muted-foreground">
              {bpm} bpm · 4/4
            </span>
          </div>
          <div
            className="sticky top-0 z-20 bg-card border-b border-border relative cursor-pointer hover:bg-accent/30"
            style={{ height: `${rulerHeight}px` }}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const x = e.clientX - rect.left;
              const sec = x / pixelsPerSecond;
              const snapBeats = SNAP_OPTIONS.find((o) => o.id === snap)?.beats ?? 0;
              onSeek(snapSeconds(sec, snapBeats, bpm));
            }}
            title="click to seek"
          >
            <TimelineRuler width={timelineWidth} pixelsPerBar={zoom} barCount={barCount} />
          </div>

          {/* live recording lane — sits above tracks while recording */}
          {isRecording && engineRef.current && (
            <>
              <div
                className="sticky left-0 z-20 bg-card border-b border-r border-rose-500/50 p-2 flex flex-col gap-1.5 animate-pulse-slow"
                style={{ width: `${headerColWidth}px`, height: `${rowHeight}px` }}
              >
                <div className="flex items-center gap-1.5">
                  <Mic className="h-3 w-3 text-rose-500" />
                  <span className="text-[10px] font-mono text-rose-400 uppercase tracking-widest">live rec</span>
                  <span className="text-[10px] font-mono text-muted-foreground ml-auto tabular-nums">
                    {formatTime(recElapsed)}
                  </span>
                </div>
                <div className="text-[10px] text-muted-foreground font-mono">
                  @ {formatTimeLong(engineRef.current.recordStartedTransport)}
                </div>
              </div>
              <div
                className="relative border-b border-rose-500/30 bg-rose-500/5"
                style={{ width: `${timelineWidth}px`, height: `${rowHeight}px` }}
              >
                <LiveRecordingLane
                  engineRef={engineRef}
                  pixelsPerSecond={pixelsPerSecond}
                  rowHeight={rowHeight}
                />
              </div>
            </>
          )}

          {/* track rows */}
          {tracks.map((t, idx) => (
            <TrackRow
              key={t.id}
              idx={idx + 1}
              track={t}
              headerColWidth={headerColWidth}
              timelineWidth={timelineWidth}
              rowHeight={rowHeight}
              pixelsPerSecond={pixelsPerSecond}
              snap={snap}
              bpm={bpm}
              selected={selectedClipId === t.id}
              onSelect={() => setSelectedClipId(selectedClipId === t.id ? null : t.id)}
              onLaneClick={(sec) => {
                const snapBeats = SNAP_OPTIONS.find((o) => o.id === snap)?.beats ?? 0;
                onSeek(snapSeconds(sec, snapBeats, bpm));
              }}
              onVolume={(v) => onTrackVolume(t.id, v)}
              onMute={() => onTrackMute(t.id)}
              onSolo={() => onTrackSolo(t.id)}
              onPan={(p) => onTrackPan(t.id, p)}
              onOffset={(o, commit) => onTrackOffset(t.id, o, commit)}
              onRate={(r) => onTrackRate(t.id, r)}
              onRename={(n) => onTrackRename(t.id, n)}
              onDelete={() => onTrackDelete(t.id)}
            />
          ))}

          {/* empty drop slot */}
          <div
            className="sticky left-0 z-10 bg-card/60 border-b border-r border-border flex items-center justify-center"
            style={{ height: `${rowHeight}px` }}
          >
            <button
              onClick={() => fileInputRef.current?.click()}
              className="text-[10px] uppercase tracking-wider text-muted-foreground hover:text-foreground flex items-center gap-1 cursor-pointer"
            >
              <Plus className="h-3 w-3" /> add
            </button>
          </div>
          <div
            className="border-b border-border border-dashed flex items-center justify-center text-xs text-muted-foreground font-mono"
            style={{ height: `${rowHeight}px` }}
          >
            drop audio file here · or click + Add Track · or record mic
          </div>

          {/* playhead — vertical line across all lanes */}
          <div
            className="absolute top-0 bottom-0 w-px bg-rose-500 pointer-events-none z-40"
            style={{
              left: `${headerColWidth + playheadPx}px`,
              opacity: playing ? 1 : 0.4,
            }}
          >
            <div className="absolute -top-1 -left-1.5 w-3 h-3 bg-rose-500 rotate-45" />
          </div>
        </div>
      </div>
    </div>
  );
}

function TimelineRuler({ width, pixelsPerBar, barCount }: {
  width: number; pixelsPerBar: number; barCount: number;
}) {
  return (
    <div className="absolute inset-0" style={{ width: `${width}px` }}>
      {Array.from({ length: barCount }, (_, i) => (
        <div
          key={i}
          className="absolute top-0 bottom-0 border-l border-border/50"
          style={{ left: `${i * pixelsPerBar}px` }}
        >
          <span className="absolute top-0 left-1 text-[10px] font-mono text-muted-foreground tabular-nums">
            {i + 1}
          </span>
        </div>
      ))}
    </div>
  );
}

function TrackRow({
  idx, track, headerColWidth, timelineWidth, rowHeight, pixelsPerSecond, snap, bpm, selected,
  onSelect, onLaneClick, onVolume, onMute, onSolo, onPan, onOffset, onRate, onRename, onDelete,
}: {
  idx: number;
  track: AudioClipUI;
  headerColWidth: number;
  timelineWidth: number;
  rowHeight: number;
  pixelsPerSecond: number;
  snap: SnapMode;
  bpm: number;
  selected: boolean;
  onSelect: () => void;
  onLaneClick: (sec: number) => void;
  onVolume: (v: number) => void;
  onMute: () => void;
  onSolo: () => void;
  onPan: (p: number) => void;
  onOffset: (o: number, commit: boolean) => void;
  onRate: (rate: number) => void;
  onRename: (n: string) => void;
  onDelete: () => void;
}) {
  const snapBeats = SNAP_OPTIONS.find((o) => o.id === snap)?.beats ?? 0;

  return (
    <>
      {/* header (left, sticky) */}
      <div
        className="sticky left-0 z-10 bg-card border-b border-r border-border p-2 flex flex-col gap-1.5"
        style={{ width: `${headerColWidth}px`, height: `${rowHeight}px` }}
      >
        <div className="flex items-center gap-1.5">
          <Mic className="h-3 w-3 shrink-0" style={{ color: track.color }} />
          <span className="text-[10px] font-mono text-muted-foreground tabular-nums w-4">
            {String(idx).padStart(2, "0")}
          </span>
          <input
            type="text"
            value={track.name}
            onChange={(e) => onRename(e.target.value)}
            className="flex-1 min-w-0 h-6 px-1 rounded bg-transparent hover:bg-input border border-transparent hover:border-border text-xs font-mono"
          />
          <button
            onClick={onDelete}
            className="h-6 w-6 rounded hover:bg-destructive/20 text-destructive cursor-pointer flex items-center justify-center"
            aria-label="delete"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={onMute}
            className={cn(
              "h-6 w-6 rounded text-[10px] font-bold border cursor-pointer",
              track.muted
                ? "bg-destructive/30 border-destructive text-destructive"
                : "border-border hover:bg-accent",
            )}
            title="mute"
          >
            M
          </button>
          <button
            onClick={onSolo}
            className={cn(
              "h-6 w-6 rounded text-[10px] font-bold border cursor-pointer",
              track.solo
                ? "bg-amber-400/30 border-amber-400 text-amber-300"
                : "border-border hover:bg-accent",
            )}
            title="solo (visual only — not wired yet)"
          >
            S
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={track.volume}
            onChange={(e) => onVolume(Number(e.target.value))}
            className="flex-1 accent-foreground"
            title={`volume ${Math.round(track.volume * 100)}%`}
          />
          <PanKnob value={track.pan} onChange={onPan} />
        </div>
      </div>

      {/* lane */}
      <div
        className="relative border-b border-border bg-background/30"
        style={{ width: `${timelineWidth}px`, height: `${rowHeight}px` }}
        onClick={(e) => {
          // only fire on empty lane area (not on the clip itself — clip stops propagation)
          if (e.target === e.currentTarget) {
            const rect = e.currentTarget.getBoundingClientRect();
            const x = e.clientX - rect.left + e.currentTarget.scrollLeft;
            onLaneClick(x / pixelsPerSecond);
          }
        }}
      >
        <ClipRegion
          track={track}
          pixelsPerSecond={pixelsPerSecond}
          height={rowHeight}
          snapBeats={snapBeats}
          bpm={bpm}
          selected={selected}
          onSelect={onSelect}
          onOffset={onOffset}
          onRate={onRate}
        />
      </div>
    </>
  );
}

function LiveRecordingLane({ engineRef, pixelsPerSecond, rowHeight }: {
  engineRef: React.RefObject<AudioEngine | null>;
  pixelsPerSecond: number;
  rowHeight: number;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelRef = useRef<HTMLDivElement>(null);
  const wfH = rowHeight - 16 - 4;

  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const eng = engineRef.current;
      if (!eng || !eng.ctx) {
        raf = requestAnimationFrame(draw);
        return;
      }
      const peaksLen = eng.recordingPeaksLen / 2;
      const sampleRate = eng.ctx.sampleRate;
      const samplesPerPeak = eng.recordingSamplesPerPeak;
      const durationSec = (peaksLen * samplesPerPeak) / sampleRate;
      const offsetSec = eng.recordStartedTransport;
      const width = Math.max(2, Math.ceil(durationSec * pixelsPerSecond));
      const left = offsetSec * pixelsPerSecond;

      const container = containerRef.current;
      const label = labelRef.current;
      if (container) {
        container.style.left = `${left}px`;
        container.style.width = `${width}px`;
      }
      if (label) {
        label.textContent = `● rec · ${durationSec.toFixed(1)}s`;
      }

      const canvas = canvasRef.current;
      if (canvas && peaksLen > 0) {
        const dpr = window.devicePixelRatio || 1;
        const targetW = Math.max(1, width);
        if (canvas.width !== targetW * dpr || canvas.height !== wfH * dpr) {
          canvas.width = targetW * dpr;
          canvas.height = wfH * dpr;
          canvas.style.width = `${targetW}px`;
          canvas.style.height = `${wfH}px`;
        }
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, targetW, wfH);
          const peaks = eng.recordingPeaks;
          const mid = wfH / 2;
          ctx.fillStyle = "#f43f5e";
          const peaksPerPx = peaksLen / targetW;
          for (let x = 0; x < targetW; x++) {
            const startP = Math.floor(x * peaksPerPx);
            const endP = Math.min(peaksLen, Math.floor((x + 1) * peaksPerPx) + 1);
            let mn = 1, mx = -1;
            for (let p = startP; p < endP; p++) {
              const lo = peaks[p * 2];
              const hi = peaks[p * 2 + 1];
              if (lo < mn) mn = lo;
              if (hi > mx) mx = hi;
            }
            if (mn > mx) continue;
            const top = mid - mx * mid * 0.95;
            const bot = mid - mn * mid * 0.95;
            ctx.fillRect(x, top, 1, Math.max(1, bot - top));
          }
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [engineRef, pixelsPerSecond, wfH]);

  return (
    <div
      ref={containerRef}
      className="absolute top-1 bottom-1 rounded overflow-hidden border-2 border-rose-500 bg-rose-500/15 shadow-md shadow-rose-500/30"
      style={{ left: 0, width: 2 }}
    >
      <div
        ref={labelRef}
        className="text-[10px] font-mono px-1.5 bg-rose-500/50 text-rose-50 truncate"
        style={{ height: 16, lineHeight: "16px" }}
      >
        ● rec
      </div>
      <canvas ref={canvasRef} className="block" />
    </div>
  );
}

function ClipRegion({ track, pixelsPerSecond, height, snapBeats, bpm, selected, onSelect, onOffset, onRate }: {
  track: AudioClipUI;
  pixelsPerSecond: number;
  height: number;
  snapBeats: number;
  bpm: number;
  selected: boolean;
  onSelect: () => void;
  onOffset: (o: number, commit: boolean) => void;
  onRate: (rate: number) => void;
}) {
  const left = track.offset * pixelsPerSecond;
  const visualSec = track.duration / track.playbackRate;
  const width = Math.max(4, visualSec * pixelsPerSecond);
  const labelH = 16;
  const wfH = height - labelH - 4;

  const dragRef = useRef<{ startX: number; startOffset: number; moved: boolean; lastSec: number } | null>(null);
  const stretchRef = useRef<{ clipLeftPx: number } | null>(null);

  function onPointerDown(e: React.PointerEvent) {
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startOffset: track.offset, moved: false, lastSec: track.offset };
  }
  function onPointerMove(e: React.PointerEvent) {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    if (Math.abs(dx) > 3) dragRef.current.moved = true;
    const rawSec = dragRef.current.startOffset + dx / pixelsPerSecond;
    const snapped = Math.round(snapSeconds(rawSec, snapBeats, bpm) * 1000) / 1000;
    dragRef.current.lastSec = snapped;
    onOffset(snapped, false);
  }
  function onPointerUp(e: React.PointerEvent) {
    const ref = dragRef.current;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    dragRef.current = null;
    if (ref) {
      if (ref.moved) {
        onOffset(ref.lastSec, true);
      } else {
        onSelect();
      }
    }
  }

  // ----- right-edge stretch handle -----
  function onStretchPointerDown(e: React.PointerEvent) {
    e.stopPropagation();
    e.preventDefault();
    const parent = (e.currentTarget as HTMLElement).parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    stretchRef.current = { clipLeftPx: rect.left };
  }
  function onStretchPointerMove(e: React.PointerEvent) {
    if (!stretchRef.current) return;
    const desiredPx = e.clientX - stretchRef.current.clipLeftPx;
    let desiredSec = Math.max(0.1, desiredPx / pixelsPerSecond);
    if (snapBeats > 0) {
      const secondsPerBeat = 60 / bpm;
      const grid = snapBeats * secondsPerBeat;
      desiredSec = Math.max(grid, Math.round(desiredSec / grid) * grid);
    }
    // newRate = source duration / desired visual duration. Clamped in engine.
    const newRate = track.duration / desiredSec;
    onRate(newRate);
  }
  function onStretchPointerUp(e: React.PointerEvent) {
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    stretchRef.current = null;
  }

  return (
    <div
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        "absolute top-1 bottom-1 rounded overflow-hidden cursor-grab active:cursor-grabbing select-none",
        track.muted && "opacity-40",
        selected && "ring-2 ring-foreground",
      )}
      style={{
        left: `${left}px`,
        width: `${width}px`,
        background: `${track.color}33`,
        outline: selected ? "none" : `1px solid ${track.color}88`,
      }}
    >
      <div
        className="text-[10px] font-mono px-1.5 truncate text-foreground/90 flex items-center gap-1"
        style={{ height: `${labelH}px`, background: `${track.color}55`, lineHeight: `${labelH}px` }}
      >
        <span className="truncate">{track.name}</span>
        {track.reversed && <span className="text-[9px] opacity-70">⏪</span>}
        {track.pitchShift !== 0 && (
          <span className="text-[9px] opacity-70 tabular-nums">
            {track.pitchShift > 0 ? `+${track.pitchShift}` : track.pitchShift}st
          </span>
        )}
        {track.playbackRate !== 1 && (
          <span className="text-[9px] opacity-70 tabular-nums">{track.playbackRate.toFixed(2)}×</span>
        )}
      </div>
      <Waveform buffer={track.buffer} width={Math.floor(width)} height={wfH} color={track.color} />

      {/* right-edge stretch handle — drag to time-stretch (modifies playback rate live) */}
      <div
        onPointerDown={onStretchPointerDown}
        onPointerMove={onStretchPointerMove}
        onPointerUp={onStretchPointerUp}
        onPointerCancel={onStretchPointerUp}
        onClick={(e) => e.stopPropagation()}
        className="absolute top-0 right-0 h-full w-2.5 cursor-ew-resize z-20 hover:bg-foreground/30 active:bg-foreground/50 flex items-center justify-center"
        title={`stretch — ${visualSec.toFixed(2)}s · ${track.playbackRate.toFixed(3)}×`}
      >
        <div className="h-6 w-0.5 bg-foreground/60 rounded" />
      </div>
    </div>
  );
}

// minimal pan knob — circular indicator with drag-to-rotate (vertical drag)
function PanKnob({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const dragRef = useRef<{ startY: number; startValue: number } | null>(null);
  function onPointerDown(e: React.PointerEvent) {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { startY: e.clientY, startValue: value };
  }
  function onPointerMove(e: React.PointerEvent) {
    if (!dragRef.current) return;
    const dy = dragRef.current.startY - e.clientY;
    onChange(Math.max(-1, Math.min(1, dragRef.current.startValue + dy / 80)));
  }
  function onPointerUp(e: React.PointerEvent) {
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    dragRef.current = null;
  }
  // angle: -135deg (L) → +135deg (R)
  const angle = value * 135;
  const label = value === 0 ? "C" : value < 0 ? `L${Math.round(Math.abs(value) * 100)}` : `R${Math.round(value * 100)}`;
  return (
    <div
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => onChange(0)}
      className="h-6 w-7 flex flex-col items-center justify-center cursor-ns-resize select-none group"
      title={`pan ${label} · drag vertical · double-click to center`}
    >
      <div className="relative h-4 w-4 rounded-full border border-border bg-muted group-hover:border-foreground/60">
        <div
          className="absolute top-0 left-1/2 w-px h-2 bg-foreground origin-bottom"
          style={{ transform: `translateX(-50%) rotate(${angle}deg)` }}
        />
      </div>
      <span className="text-[8px] font-mono text-muted-foreground tabular-nums leading-none">{label}</span>
    </div>
  );
}

function Waveform({ buffer, width, height, color = "#10b981" }: {
  buffer: AudioBuffer; width: number; height: number; color?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0 || height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const data = buffer.getChannelData(0);
    const samplesPerPixel = Math.max(1, Math.floor(data.length / width));
    const mid = height / 2;

    ctx.fillStyle = color;
    for (let x = 0; x < width; x++) {
      let min = 1, max = -1;
      const start = x * samplesPerPixel;
      const end = Math.min(data.length, start + samplesPerPixel);
      for (let i = start; i < end; i++) {
        const s = data[i];
        if (s < min) min = s;
        if (s > max) max = s;
      }
      const top = mid - max * mid * 0.95;
      const bot = mid - min * mid * 0.95;
      ctx.fillRect(x, top, 1, Math.max(1, bot - top));
    }
  }, [buffer, width, height, color]);

  return <canvas ref={canvasRef} className="block" />;
}

function ClipEditor({
  clip, bpm, onClose, onOffset, onPitch, onRate, onRegionGain, onReverse, onApplyAutotune, onToggleAutotune,
}: {
  clip: AudioClipUI;
  bpm: number;
  onClose: () => void;
  onOffset: (sec: number) => void;
  onPitch: (semis: number) => void;
  onRate: (rate: number) => void;
  onRegionGain: (db: number) => void;
  onReverse: () => void;
  onApplyAutotune: (opts: AutotuneOpts, onProgress?: (p: number) => void) => Promise<void>;
  onToggleAutotune: (enabled: boolean) => void;
}) {
  const secondsPerBeat = 60 / bpm;
  function nudge(deltaSec: number) {
    onOffset(Math.max(0, Math.round((clip.offset + deltaSec) * 1000) / 1000));
  }
  return (
    <div className="rounded-lg border bg-card overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-2 border-b border-border bg-muted/30">
        <span className="h-2 w-2 rounded-full" style={{ background: clip.color }} />
        <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">editor</span>
        <span className="text-xs font-mono">{clip.name}</span>
        <span className="text-xs text-muted-foreground font-mono ml-2">{formatTimeLong(clip.duration)}</span>
        <button
          onClick={onClose}
          className="ml-auto h-7 w-7 rounded hover:bg-accent cursor-pointer flex items-center justify-center"
          aria-label="close editor"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-[260px_1fr]">
        {/* left: controls */}
        <div className="p-4 space-y-4 border-r border-border">
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="text-xs uppercase tracking-wider text-muted-foreground">
                Position <span className="opacity-60 normal-case tracking-normal">(start offset)</span>
              </label>
              <span className="text-xs font-mono tabular-nums text-foreground">
                {clip.offset.toFixed(3)} s
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => nudge(-0.1)}
                className="h-8 px-1.5 rounded-md border border-border hover:bg-accent cursor-pointer text-[10px] font-mono"
                title="−100 ms"
              >
                −100ms
              </button>
              <button
                onClick={() => nudge(-0.01)}
                className="h-8 px-1.5 rounded-md border border-border hover:bg-accent cursor-pointer text-[10px] font-mono"
                title="−10 ms"
              >
                −10ms
              </button>
              <button
                onClick={() => nudge(-0.001)}
                className="h-8 px-1.5 rounded-md border border-border hover:bg-accent cursor-pointer text-[10px] font-mono"
                title="−1 ms"
              >
                −1ms
              </button>
              <button
                onClick={() => nudge(0.001)}
                className="h-8 px-1.5 rounded-md border border-border hover:bg-accent cursor-pointer text-[10px] font-mono"
                title="+1 ms"
              >
                +1ms
              </button>
              <button
                onClick={() => nudge(0.01)}
                className="h-8 px-1.5 rounded-md border border-border hover:bg-accent cursor-pointer text-[10px] font-mono"
                title="+10 ms"
              >
                +10ms
              </button>
              <button
                onClick={() => nudge(0.1)}
                className="h-8 px-1.5 rounded-md border border-border hover:bg-accent cursor-pointer text-[10px] font-mono"
                title="+100 ms"
              >
                +100ms
              </button>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => nudge(-secondsPerBeat)}
                className="h-7 flex-1 rounded-md border border-border hover:bg-accent cursor-pointer text-[10px] font-mono"
                title={`back one beat (${(secondsPerBeat * 1000).toFixed(0)} ms)`}
              >
                ← beat
              </button>
              <button
                onClick={() => nudge(secondsPerBeat)}
                className="h-7 flex-1 rounded-md border border-border hover:bg-accent cursor-pointer text-[10px] font-mono"
                title={`forward one beat (${(secondsPerBeat * 1000).toFixed(0)} ms)`}
              >
                beat →
              </button>
            </div>
            <p className="text-[10px] text-muted-foreground font-mono pt-0.5">
              also: arrow keys ← / → when a clip is selected (shift = 100 ms · ctrl = 1 ms)
            </p>
          </div>

          <NumStepper
            label="Pitch Shift"
            value={clip.pitchShift}
            min={-24}
            max={24}
            step={1}
            suffix="st"
            onChange={onPitch}
          />
          <NumStepper
            label="Playback Rate (Speed)"
            value={clip.playbackRate}
            min={0.25}
            max={4}
            step={0.05}
            decimals={2}
            suffix="×"
            onChange={onRate}
          />

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="text-xs uppercase tracking-wider text-muted-foreground">Region Gain</label>
              <span className="text-xs font-mono tabular-nums">
                {clip.regionGain > 0 ? `+${clip.regionGain.toFixed(1)}` : clip.regionGain.toFixed(1)} dB
              </span>
            </div>
            <input
              type="range"
              min={-24}
              max={12}
              step={0.5}
              value={clip.regionGain}
              onChange={(e) => onRegionGain(Number(e.target.value))}
              className="w-full accent-foreground"
            />
          </div>

          <button
            onClick={onReverse}
            className={cn(
              "w-full h-9 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer border flex items-center justify-center gap-2",
              clip.reversed
                ? "bg-primary text-primary-foreground border-primary"
                : "border-border hover:bg-accent",
            )}
          >
            <FlipHorizontal2 className="h-3.5 w-3.5" />
            {clip.reversed ? "reversed" : "reverse"}
          </button>

          <p className="text-[10px] text-muted-foreground font-mono leading-tight pt-1 border-t border-border/50">
            note: pitch & speed are coupled via BufferSource.detune / playbackRate — true pitch-preserving shift needs PSOLA (planned)
          </p>
        </div>

        {/* right: zoomed waveform + autotune */}
        <div className="p-4 space-y-3">
          <div
            className="rounded overflow-hidden border border-border"
            style={{ background: `${clip.color}22` }}
          >
            <Waveform buffer={clip.buffer} width={920} height={140} color={clip.color} />
          </div>

          <AutotunePanel
            clipColor={clip.color}
            current={clip.autotune}
            onApply={onApplyAutotune}
            onToggle={onToggleAutotune}
          />
        </div>
      </div>
    </div>
  );
}

const NOTE_ROOTS = [
  { midi: 60, name: "C" },
  { midi: 61, name: "C#" },
  { midi: 62, name: "D" },
  { midi: 63, name: "D#" },
  { midi: 64, name: "E" },
  { midi: 65, name: "F" },
  { midi: 66, name: "F#" },
  { midi: 67, name: "G" },
  { midi: 68, name: "G#" },
  { midi: 69, name: "A" },
  { midi: 70, name: "A#" },
  { midi: 71, name: "B" },
];

function AutotunePanel({
  clipColor, current, onApply, onToggle,
}: {
  clipColor: string;
  current?: AudioClipUI["autotune"];
  onApply: (opts: AutotuneOpts, onProgress?: (p: number) => void) => Promise<void>;
  onToggle: (enabled: boolean) => void;
}) {
  const [rootMidi, setRootMidi] = useState(current?.rootMidi ?? 60);
  const [scaleId, setScaleId] = useState<ScaleId>(current?.scaleId ?? "minor");
  const [strength, setStrength] = useState(current?.strength ?? 1);
  const [mode, setMode] = useState<AutotuneMode>(current?.mode ?? "classic");
  const [analyzing, setAnalyzing] = useState(false);
  const [progress, setProgress] = useState(0);

  // keep local UI synced when the current clip's autotune state arrives from engine
  useEffect(() => {
    if (current) {
      setRootMidi(current.rootMidi);
      setScaleId(current.scaleId);
      setStrength(current.strength);
      setMode(current.mode);
    }
  }, [current]);

  async function handleApply() {
    setAnalyzing(true);
    setProgress(0);
    try {
      await onApply({ rootMidi, scaleId, strength, mode }, (p) => setProgress(p));
    } finally {
      setAnalyzing(false);
      setProgress(1);
    }
  }

  return (
    <div className="rounded-md border border-border p-3 space-y-3" style={{ background: `${clipColor}11` }}>
      <div className="flex items-center gap-2">
        <span className="text-xs font-bold uppercase tracking-widest" style={{ color: clipColor }}>
          autotune
        </span>
        <span className="text-[10px] text-muted-foreground font-mono">
          {current ? `${current.pointCount} points · ${autotuneMidiToName(current.rootMidi)} ${SCALE_LABEL[current.scaleId]}` : "not analyzed yet"}
        </span>
        {current && (
          <label className="ml-auto flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={current.enabled}
              onChange={(e) => onToggle(e.target.checked)}
              className="accent-foreground"
            />
            <span className="text-xs font-mono">{current.enabled ? "on" : "off"}</span>
          </label>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {/* mode */}
        <div className="space-y-1">
          <label className="text-[10px] uppercase tracking-wider text-muted-foreground">mode</label>
          <div className="flex">
            {(["classic", "ai"] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={cn(
                  "h-7 flex-1 text-[10px] font-mono uppercase tracking-wider border first:rounded-l-md last:rounded-r-md -ml-px first:ml-0 cursor-pointer",
                  mode === m
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-transparent border-border hover:bg-accent",
                )}
                title={m === "ai" ? "multi-window YIN + median (more robust on noisy vocals)" : "single-pass YIN"}
              >
                {m}
              </button>
            ))}
          </div>
        </div>

        {/* root */}
        <div className="space-y-1">
          <label className="text-[10px] uppercase tracking-wider text-muted-foreground">key</label>
          <select
            value={rootMidi}
            onChange={(e) => setRootMidi(Number(e.target.value))}
            className="h-7 w-full px-2 rounded-md bg-input border border-border text-xs font-mono cursor-pointer"
          >
            {NOTE_ROOTS.map((n) => (
              <option key={n.midi} value={n.midi}>
                {n.name}
              </option>
            ))}
          </select>
        </div>

        {/* scale */}
        <div className="space-y-1">
          <label className="text-[10px] uppercase tracking-wider text-muted-foreground">scale</label>
          <select
            value={scaleId}
            onChange={(e) => setScaleId(e.target.value as ScaleId)}
            className="h-7 w-full px-2 rounded-md bg-input border border-border text-xs font-mono cursor-pointer"
          >
            {(Object.keys(SCALES) as ScaleId[]).map((s) => (
              <option key={s} value={s}>
                {SCALE_LABEL[s]}
              </option>
            ))}
          </select>
        </div>

        {/* strength */}
        <div className="space-y-1">
          <label className="text-[10px] uppercase tracking-wider text-muted-foreground">
            strength <span className="font-mono text-foreground">{Math.round(strength * 100)}%</span>
          </label>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={strength}
            onChange={(e) => setStrength(Number(e.target.value))}
            className="w-full accent-foreground"
          />
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          onClick={handleApply}
          disabled={analyzing}
          className={cn(
            "h-8 px-4 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer",
            analyzing
              ? "bg-muted text-muted-foreground cursor-wait"
              : "bg-primary text-primary-foreground hover:opacity-90",
          )}
        >
          {analyzing
            ? `analyzing ${Math.round(progress * 100)}%`
            : current
              ? "re-analyze"
              : "apply autotune"}
        </button>
        {analyzing && (
          <div className="flex-1 h-2 bg-muted rounded overflow-hidden">
            <div
              className="h-full transition-[width]"
              style={{ width: `${progress * 100}%`, background: clipColor }}
            />
          </div>
        )}
        <span className="text-[10px] text-muted-foreground font-mono ml-auto">
          {mode === "ai" ? "ai: enhanced detector (offline)" : "classic: yin"} · cents schedule via setTargetAtTime
        </span>
      </div>

      <p className="text-[10px] text-muted-foreground font-mono leading-tight">
        v1: pitch and speed are coupled via BufferSource.detune (T-Pain hard-tune feel).
        For pitch-preserving correction (true BandLab-style smooth tune), a PSOLA AudioWorklet
        is needed — that lands in v2. Real ML pitch (CREPE / SPICE) needs TF.js weights — also v2.
      </p>
    </div>
  );
}

function NumStepper({ label, value, min, max, step, decimals = 0, suffix = "", onChange }: {
  label: string; value: number; min: number; max: number; step: number;
  decimals?: number; suffix?: string; onChange: (v: number) => void;
}) {
  const display = decimals > 0 ? value.toFixed(decimals) : String(value);
  function clamp(v: number) {
    return Math.max(min, Math.min(max, v));
  }
  return (
    <div className="space-y-1">
      <label className="text-xs uppercase tracking-wider text-muted-foreground">{label}</label>
      <div className="flex items-center gap-1">
        <button
          onClick={() => onChange(clamp(value - step))}
          className="h-9 w-9 rounded-md border border-border hover:bg-accent cursor-pointer flex items-center justify-center"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <div className="flex-1 h-9 px-2 rounded-md bg-input border border-border flex items-center justify-center font-mono text-sm tabular-nums">
          {display}{suffix}
        </div>
        <button
          onClick={() => onChange(clamp(value + step))}
          className="h-9 w-9 rounded-md border border-border hover:bg-accent cursor-pointer flex items-center justify-center"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

function formatTimeLong(sec: number) {
  if (!isFinite(sec) || sec < 0) return "0:00.0";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

function formatTime(sec: number) {
  if (!isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function SliderField({ label, value, min, max, step, onChange, format }: {
  label: string; value: number; min: number; max: number; step: number;
  onChange: (v: number) => void; format?: (v: number) => string;
}) {
  return (
    <div className="flex items-center gap-2">
      <label className="text-xs text-muted-foreground uppercase tracking-wider w-20">{label}</label>
      <input
        type="range"
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-32 accent-foreground"
      />
      <span className="text-xs font-mono tabular-nums text-muted-foreground w-20">
        {format ? format(value) : value.toFixed(2)}
      </span>
    </div>
  );
}
