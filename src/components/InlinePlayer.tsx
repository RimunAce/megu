import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { cursorPosition, getCurrentWindow } from "@tauri-apps/api/window";
import { queueAutoSync } from "../lib/autoSync";
import { formatTime, savePlayback, type PlaybackRecord } from "../lib/playback";
import { useAuthStore } from "../store/app";
import DirectHlsPlayer, { type DirectPlayerHandle } from "./DirectHlsPlayer";
import type { PlayerOption } from "../lib/anivexa";
import { recordProviderOutcome } from "../lib/providerHealth";
import { openStreamUrl } from "../lib/tauri";

// Serialize lifecycle operations so a slow WebView2 creation cannot outlive
// its component or race a subsequent player selection.
let playerOperations: Promise<void> = Promise.resolve();
function enqueue(operation: () => Promise<void>) {
  const next = playerOperations.catch(() => {}).then(operation);
  playerOperations = next;
  return next;
}

export interface InlinePlayerProps {
  option: PlayerOption;
  options: PlayerOption[];
  onSelectOption: (option: PlayerOption, currentPosition: number) => void;
  onTryNextSource: (reason: string, currentPosition: number, automatic: boolean) => void;
  switchingSource?: boolean;
  failoverMessage?: string | null;
  onClose: () => void;
  record: PlaybackRecord;
  resume: number;
  onWatching?: () => void;
}

export default function InlinePlayer({
  option,
  options,
  onSelectOption,
  onTryNextSource,
  switchingSource = false,
  failoverMessage = null,
  onClose,
  record,
  resume,
  onWatching,
}: InlinePlayerProps) {
  const area = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const session = useRef(crypto.randomUUID());
  const startedAt = useRef(0);
  const recordedOutcome = useRef(false);
  const latestPosition = useRef(resume);
  const failoverFired = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ message: string; kind: string } | null>(null);
  const [tracking, setTracking] = useState(false);
  const [trackingSlow, setTrackingSlow] = useState(false);
  const [timeline, setTimeline] = useState({ time: resume, duration: 0, paused: true });
  const [challengeDetected, setChallengeDetected] = useState(false);
  const [ignoreDurationHint, setIgnoreDurationHint] = useState(false);
  const embed = option.kind === "embed";
  const [active, setActive] = useState(!embed);
  const [fullscreen, setFullscreen] = useState(false);
  const [edgeFallback, setEdgeFallback] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const token = useAuthStore((s) => s.token);
  const viewer = useAuthStore((s) => s.viewer);
  const progressHandler = useRef<(progress: { time: number; duration: number; paused: boolean }) => void>(() => {});
  const audioTrack = useRef(record.audioTrack);
  const subtitleTrack = useRef(record.subtitleTrack);
  const [optionKey, setOptionKey] = useState(option.url);
  if (optionKey !== option.url) {
    setOptionKey(option.url);
    setTimeline({ time: resume, duration: 0, paused: true });
    setIgnoreDurationHint(false);
    setActive(!embed);
    setError(null);
    setTracking(false);
    setTrackingSlow(false);
    setChallengeDetected(false);
  }

  useEffect(() => {
    startedAt.current = Date.now();
    recordedOutcome.current = false;
    failoverFired.current = false;
    latestPosition.current = resume;
  }, [option, resume]);

  const onWatchingRef = useRef(onWatching);
  useEffect(() => { onWatchingRef.current = onWatching; }, [onWatching]);

  const markSuccess = useCallback(() => {
    if (recordedOutcome.current) return;
    recordedOutcome.current = true;
    onWatchingRef.current?.();
    void recordProviderOutcome(record.provider, option.url, true, Date.now() - startedAt.current);
  }, [record.provider, option.url]);

  const triggerFailover = useCallback((reason: string, automatic: boolean) => {
    if (automatic && failoverFired.current) return;
    failoverFired.current = true;
    if (automatic && !recordedOutcome.current) {
      recordedOutcome.current = true;
      void recordProviderOutcome(record.provider, option.url, false);
    }
    onTryNextSource(reason, latestPosition.current, automatic);
  }, [record.provider, option.url, onTryNextSource]);

  const onDirectProgress = useCallback((progress: { time: number; duration: number; paused: boolean }) => progressHandler.current(progress), []);
  const onAudioChange = useCallback((track: string) => { audioTrack.current = track; }, []);
  const onSubtitleChange = useCallback((track: string) => { subtitleTrack.current = track; }, []);
  const onDirectError = useCallback((message: string) => {
    setError(message);
    triggerFailover(message, true);
  }, [triggerFailover]);

  useEffect(() => {
    const previousFullscreen: { value: boolean | null } = { value: null };
    const player = dialog.current;
    let disposed = false;
    if (isTauri()) void enqueue(async () => {
      previousFullscreen.value = await invoke<boolean>("player_fullscreen_state");
      if (!disposed) setFullscreen(previousFullscreen.value);
    }).catch(() => {});
    const sync = () => setFullscreen(document.fullscreenElement === player);
    if (!isTauri()) document.addEventListener("fullscreenchange", sync);
    return () => {
      disposed = true;
      document.removeEventListener("fullscreenchange", sync);
      const exitFullscreen = async () => {
        if (document.fullscreenElement && player?.contains(document.fullscreenElement)) await document.exitFullscreen();
      };
      if (!isTauri()) { void exitFullscreen().catch(() => {}); return; }
      if (isTauri()) void enqueue(async () => {
        await exitFullscreen().catch(() => {});
        await invoke("close_inline_player").catch(() => {});
        if (previousFullscreen.value !== null) await invoke("restore_player_fullscreen", { wasFullscreen: previousFullscreen.value });
      }).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(id);
  }, [notice]);

  useEffect(() => {
    const onNotice = (event: Event) => setNotice((event as CustomEvent<{ message: string; kind: string }>).detail);
    window.addEventListener("megu-sync-notice", onNotice);
    return () => window.removeEventListener("megu-sync-notice", onNotice);
  }, []);

  useEffect(() => {
    if (!isTauri() || option.kind !== "embed") return;
    const controller = new AbortController();
    const playerSession = crypto.randomUUID();
    session.current = playerSession;
    const bounds = () => {
      const rect = area.current?.getBoundingClientRect();
      return rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    };
    const initial = bounds();
    if (!initial) return;
    void enqueue(async () => {
      if (!controller.signal.aborted) await invoke("show_inline_player", { url: option.url, bounds: initial, resume, session: playerSession, expectedDuration: ignoreDurationHint ? null : (record.expectedDuration ?? null) });
    }).catch((e: unknown) => {
      if (!controller.signal.aborted) {
        const msg = String(e);
        setError(msg);
        triggerFailover(msg, true);
      }
    });
    const resize = () => {
      const current = bounds();
      if (current) void enqueue(async () => { if (!controller.signal.aborted) await invoke("resize_inline_player", { bounds: current }); }).catch(() => {});
    };
    const observer = new ResizeObserver(resize);
    if (area.current) observer.observe(area.current);
    window.addEventListener("resize", resize);
    return () => {
      controller.abort();
      observer.disconnect();
      window.removeEventListener("resize", resize);
      void enqueue(() => invoke("close_inline_player")).catch(() => {});
    };
  }, [option, resume, record.expectedDuration, ignoreDurationHint, triggerFailover]);

  useEffect(() => {
    const controller = new AbortController();
    let unlistenProgress: (() => void) | undefined;
    let unlistenHealth: (() => void) | undefined;
    let syncStarted = false;
    let lastTime = -1;
    let lastWall = 0;
    let watched = 0;
    const timer = window.setTimeout(() => setTrackingSlow(true), 12000);
    const handle = ({ time, duration, paused }: { time: number; duration: number; paused: boolean }) => {
      if (controller.signal.aborted || !Number.isFinite(time) || !Number.isFinite(duration) || typeof paused !== "boolean" || duration < 1 || duration > 86400 || time < 0 || time > duration + 1) return;
      setTracking(true);
      setChallengeDetected(false);
      setTimeline({ time, duration, paused });
      latestPosition.current = time;
      // Merely opening a paused player should not create a watch-history item.
      if (time <= 0 && paused) return;
      markSuccess();
      const now = Date.now();
      const elapsed = (now - lastWall) / 1000;
      if (!paused && lastTime >= 0 && time > lastTime && elapsed > 0.2 && elapsed < 8 && time - lastTime <= elapsed * 2 + 0.5) watched += Math.min(time - lastTime, elapsed);
      lastTime = time;
      lastWall = now;
      try { savePlayback(viewer?.id ?? null, { ...record, audioTrack: audioTrack.current, subtitleTrack: subtitleTrack.current, position: time, duration, updatedAt: Date.now() }); }
      catch { setError("Could not save playback position on this device."); }
      const enoughPlayback = watched >= Math.min(2, duration * 0.01) || (time >= duration - 1 && watched > 0);
      if (syncStarted || (paused && time < duration - 1) || !enoughPlayback || time / duration < 0.9 || !Number.isSafeInteger(record.episode) || record.episode < 1 || localStorage.getItem("megu.autoSync") === "false") return;
      if (!token || !viewer) {
        syncStarted = true;
        setNotice({ message: "Sign in to AniList to sync future episode progress.", kind: "error" });
        return;
      }
      try {
        queueAutoSync(viewer.id, { mediaId: record.mediaId, episode: record.episode, title: record.title });
        syncStarted = true;
      } catch { setError("Could not queue the AniList update on this device."); }
    };
    progressHandler.current = handle;
    if (isTauri() && option.kind === "embed") {
      void listen<{ session: string; time: number; duration: number; paused: boolean }>("player-progress", (event) => {
        if (event.payload?.session === session.current) handle(event.payload);
      }).then((dispose) => { if (!controller.signal.aborted) unlistenProgress = dispose; else dispose(); }).catch((e: unknown) => { if (!controller.signal.aborted) setError(String(e)); });

      void listen<{ session: string; state: string; detail?: string }>("player-health", (event) => {
        if (controller.signal.aborted || event.payload?.session !== session.current) return;
        if (event.payload.state === "challenge") {
          setChallengeDetected(true);
        } else if (event.payload.state === "dead") {
          const reason = event.payload.detail || "Embed player failed to load";
          setError(reason);
          triggerFailover(reason, true);
        }
      }).then((dispose) => { if (!controller.signal.aborted) unlistenHealth = dispose; else dispose(); }).catch(() => {});
    }
    return () => {
      controller.abort();
      progressHandler.current = () => {};
      clearTimeout(timer);
      unlistenProgress?.();
      unlistenHealth?.();
    };
  }, [record, token, viewer, ignoreDurationHint, option.kind, markSuccess, triggerFailover]);

  const direct = useRef<DirectPlayerHandle>(null);
  const controls = active || !!error || switchingSource || (!embed && timeline.paused);
  const hideTimer = useRef<number | undefined>(undefined);

  const flashControls = useCallback(() => {
    setActive(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      const player = dialog.current;
      if (!player || player.querySelector("select:focus, button:focus-visible, input:focus-visible, input:active")) return;
      if (player.contains(document.activeElement)) player.focus({ preventScroll: true });
      setActive(false);
    }, 2800);
  }, []);

  const setPlayerFullscreen = useCallback(async (next: boolean) => {
    try {
      if (isTauri()) await enqueue(() => invoke("set_player_fullscreen", { fullscreen: next }));
      else if (next) await dialog.current?.requestFullscreen();
      else if (document.fullscreenElement) await document.exitFullscreen();
      setFullscreen(next);
    } catch (e) { setError(String(e)); }
  }, []);
  const toggleFullscreen = useCallback(() => setPlayerFullscreen(!fullscreen), [fullscreen, setPlayerFullscreen]);

  useEffect(() => {
    const root = document.getElementById("root");
    const previous = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (root) root.inert = true;
    dialog.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      if (root) root.inert = false;
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const frame = requestAnimationFrame(flashControls);
    return () => { cancelAnimationFrame(frame); clearTimeout(hideTimer.current); };
  }, [option.url, timeline.paused, flashControls]);

  useEffect(() => {
    // The native child consumes pointer events even at the top of the screen.
    if (!embed || !isTauri() || controls || edgeFallback) return;
    const host = getCurrentWindow();
    let disposed = false;
    let timer: number;
    const checkEdge = async () => {
      try {
        const [cursor, origin, size, scale] = await Promise.all([
          cursorPosition(), host.innerPosition(), host.innerSize(), host.scaleFactor(),
        ]);
        if (disposed) return;
        const x = cursor.x - origin.x;
        const y = cursor.y - origin.y;
        if (x >= 0 && x < size.width && y >= 0 && y < 8 * scale) flashControls();
        else timer = window.setTimeout(checkEdge, 200);
      } catch { if (!disposed) setEdgeFallback(true); }
    };
    void checkEdge();
    return () => { disposed = true; clearTimeout(timer); };
  }, [embed, controls, edgeFallback, flashControls]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "Tab") {
        flashControls();
        const items = [...(dialog.current?.querySelectorAll<HTMLElement>("button:enabled, input:enabled, select:enabled, iframe") ?? [])];
        const first = items[0], last = items.at(-1);
        if (target === dialog.current || (event.shiftKey ? target === first : target === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
        return;
      }
      if (event.key === "Escape") { event.preventDefault(); if (fullscreen) void setPlayerFullscreen(false); else onClose(); return; }
      if (target?.matches("select, textarea") || (event.key === " " && target?.matches("button"))) return;
      if (event.key === "f") { event.preventDefault(); if (!event.repeat) void setPlayerFullscreen(!fullscreen); return; }
      if (option.kind === "embed") return;
      if (target?.matches("input") && event.key.startsWith("Arrow")) return;
      if (event.key === " " || event.key === "k") { event.preventDefault(); direct.current?.togglePaused(); flashControls(); }
      else if (event.key === "ArrowRight") { event.preventDefault(); direct.current?.seekBy(5); flashControls(); }
      else if (event.key === "ArrowLeft") { event.preventDefault(); direct.current?.seekBy(-5); flashControls(); }
      else if (event.key === "m") { event.preventDefault(); setMuted((value) => !value); flashControls(); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [fullscreen, onClose, option.kind, setPlayerFullscreen, flashControls]);

  useEffect(() => {
    if (option.kind !== "embed" || !isTauri()) return;
    const id = window.requestAnimationFrame(() => {
      const rect = area.current?.getBoundingClientRect();
      if (rect) void enqueue(() => invoke("resize_inline_player", { bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } })).catch(() => {});
    });
    return () => window.cancelAnimationFrame(id);
  }, [fullscreen, option.kind, controls]);

  const kindLabel = option.kind === "hls" ? "Direct HLS" : option.kind === "mp4" ? "Direct MP4" : option.kind === "download" ? "Download page" : "Embed";
  const statuses = <>{failoverMessage && <span role="status" className="text-sky-300">{failoverMessage}</span>}
    {notice && <span role="status" className={notice.kind === "error" ? "text-amber-300" : "text-emerald-300"}>{notice.message}</span>}
    {challengeDetected && !tracking && <span role="status" className="text-amber-300">Complete verification in the player or try another source.</span>}
    {error && <span role="alert" className="text-red-300">{error}</span>}
    {trackingSlow && !tracking && !error && !challengeDetected && <span role="status" className="text-amber-300">No playback detected yet. Try next source if it looks stuck.
      {embed && !ignoreDurationHint && !!record.expectedDuration && <button className="ml-2 inline-flex min-h-11 cursor-pointer items-center rounded underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white" onClick={() => { setIgnoreDurationHint(true); setTrackingSlow(false); }}>Retry without duration check</button>}
    </span>}</>;
  const serverSelect = options.length > 1 && <select aria-label="Switch player server" value={option.url} disabled={switchingSource} onChange={(e) => { const next = options.find((item) => item.url === e.target.value); if (next) onSelectOption(next, latestPosition.current); }} className="max-w-48 cursor-pointer rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs text-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-50">{options.map((item) => <option key={item.url} value={item.url}>{item.label}</option>)}</select>;
  const player = <div ref={dialog} tabIndex={-1} className="episode-player fixed inset-0 z-[130] flex flex-col bg-black outline-none" role="dialog" aria-modal="true" aria-label="Episode player"
    onPointerMove={flashControls} onPointerDown={flashControls} onFocus={(event) => { if (event.target !== event.currentTarget) flashControls(); }}
    onClick={(event) => { if (event.target instanceof HTMLVideoElement) direct.current?.togglePaused(); }}>
    {embed && (controls
      ? <div className="flex shrink-0 items-center gap-2 overflow-x-auto bg-zinc-950 px-3 py-1.5">
        <span className="min-w-0 shrink truncate text-sm font-medium">{record.title} · Ep {record.episode}</span>
        <span className="hidden rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300 sm:inline">{record.provider} · {kindLabel}</span>
        {serverSelect}
        <button disabled={switchingSource} onClick={() => triggerFailover("Switched manually", false)} className="shrink-0 cursor-pointer rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs text-zinc-100 hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-50">{switchingSource ? "Finding source…" : "Try next"}</button>
        <button onClick={() => void toggleFullscreen()} className="shrink-0 cursor-pointer rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs text-zinc-100 hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">{fullscreen ? "Exit fullscreen" : "Fullscreen"}</button>
        <button onClick={() => void openStreamUrl(option.url).catch((e: unknown) => setError(String(e)))} className="shrink-0 cursor-pointer rounded text-xs underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">Open in browser</button>
        <button onClick={onClose} aria-label="Close player" className="ml-auto shrink-0 cursor-pointer rounded bg-zinc-700 px-3 py-1 text-xs text-white hover:bg-zinc-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">Close</button>
      </div>
      : (!isTauri() || edgeFallback) && <div className="h-1 shrink-0 bg-black" onPointerEnter={flashControls} />)}
    {embed && controls && (error || notice || failoverMessage || challengeDetected || (trackingSlow && !tracking)) &&
      <div className="flex max-h-24 shrink-0 flex-wrap gap-2 overflow-auto bg-black px-4 py-2 text-xs">{statuses}</div>}
    <div ref={area} className="relative min-h-0 flex-1 bg-black">
      {embed && !isTauri() && <iframe src={option.url} title="Episode player" allow="autoplay; fullscreen; picture-in-picture" allowFullScreen className="size-full border-0" />}
      {!embed && <DirectHlsPlayer ref={direct} key={`${option.url}:${resume}`} option={option} resume={resume} audio={record.audio} savedAudioTrack={record.audioTrack} savedSubtitleTrack={record.subtitleTrack} controlsVisible={controls} volume={volume} muted={muted} onAudioChange={onAudioChange} onSubtitleChange={onSubtitleChange} onProgress={onDirectProgress} onError={onDirectError} />}
      {!embed && <div className={`absolute inset-x-0 bottom-0 z-10 transition-opacity duration-200 ${controls ? "opacity-100" : "pointer-events-none opacity-0"}`}>
        <div data-transport className="bg-linear-to-t from-black/95 via-black/80 to-transparent px-4 pb-3 pt-4">
          <input type="range" min={0} max={Math.max(1, Math.floor(timeline.duration))} step={1} value={Math.min(timeline.time, timeline.duration || 0)} onChange={(e) => { const time = Number(e.target.value); direct.current?.seekTo(time); setTimeline((prev) => ({ ...prev, time })); }} aria-label="Seek" className="w-full cursor-pointer accent-[--color-accent] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white" />
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-300">
            <button onClick={() => direct.current?.togglePaused()} aria-label={timeline.paused ? "Play" : "Pause"} className="cursor-pointer rounded bg-white/15 px-3 py-1.5 text-sm text-white hover:bg-white/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">{timeline.paused ? "Play" : "Pause"}</button>
            <span className="tabular-nums">{formatTime(timeline.time)} / {timeline.duration ? formatTime(timeline.duration) : "--:--"}</span>
            <button onClick={() => setMuted(!muted)} className="cursor-pointer rounded bg-white/10 px-2 py-1 hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">{muted ? "Unmute" : "Mute"}</button>
            <input aria-label="Volume" type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} className="w-20 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white" onChange={(e) => { setVolume(Number(e.target.value)); setMuted(false); }} />
            <span className="hidden sm:inline">{record.provider} · {kindLabel}</span>
            {serverSelect}
            <button disabled={switchingSource} onClick={() => triggerFailover("Switched manually", false)} className="cursor-pointer rounded border border-zinc-600 px-2 py-1 hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-50">{switchingSource ? "Finding source…" : "Try next"}</button>
            <button onClick={() => void toggleFullscreen()} className="cursor-pointer rounded border border-zinc-600 px-2 py-1 hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">{fullscreen ? "Exit fullscreen" : "Fullscreen"}</button>
            <button onClick={() => void openStreamUrl(option.url).catch((e: unknown) => setError(String(e)))} className="cursor-pointer rounded underline hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">Open in browser ↗</button>
            <button onClick={onClose} className="ml-auto cursor-pointer rounded bg-zinc-700 px-3 py-1.5 text-white hover:bg-zinc-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">Close</button>
          </div>
          {(error || notice || failoverMessage || challengeDetected || (trackingSlow && !tracking)) && <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">{statuses}</div>}
        </div>
      </div>}
    </div>
  </div>;
  return createPortal(player, document.body);
}
