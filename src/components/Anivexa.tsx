import { useEffect, useState, useSyncExternalStore } from "react";
import { isTauri, openAnimePahe, openStreamUrl } from "../lib/tauri";
import InlinePlayer from "./InlinePlayer";
import { getPlayback } from "../lib/playback";
import { useAppStore, useAuthStore } from "../store/app";
import ResumePrompt from "./ResumePrompt";
import { getProviderHealth } from "../lib/providerHealth";
import { findFallbackProviderSources, mergeProviderEpisodes, scanProviderEpisodes } from "../lib/sourceResolver";
import { getPreferredProvider } from "../lib/settings";
import { isSameEpisodeNumber, WatchFlow } from "../lib/watchFlow";
import { isValidEpisodeLink, type Audio } from "../lib/anivexa";

export default function Anivexa({ mediaId, title, cover, durationMinutes, expectedEpisodes }: { mediaId: number; title: string; cover?: string | null; durationMinutes?: number | null; expectedEpisodes?: number | null }) {
  const request = useAppStore((s) => s.playbackRequest);
  const [openError, setOpenError] = useState<string | null>(null);
  const [controller] = useState(() => {
    const viewerId = useAuthStore.getState().viewer?.id ?? null;
    const prior = request?.mediaId === mediaId ? request : getPlayback(viewerId).find((record) => record.mediaId === mediaId);
    return new WatchFlow({
      mediaId,
      title,
      cover,
      durationMinutes,
      expectedEpisodes,
      initialAudio: prior?.audio ?? "sub",
      getViewerId: () => useAuthStore.getState().viewer?.id ?? null,
      getHealth: getProviderHealth,
      getPreferred: getPreferredProvider,
      getPlayback,
      isValidEpisodeLink,
      scan: scanProviderEpisodes,
      merge: mergeProviderEpisodes,
      findSource: findFallbackProviderSources,
      clearRequest: () => useAppStore.setState({ playbackRequest: null }),
    });
  });
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  useEffect(() => {
    controller.activate();
    return () => controller.deactivate();
  }, [controller]);

  useEffect(() => {
    if (request && request.mediaId === mediaId) controller.queueRequest(request);
  }, [request, mediaId, controller]);

  const preferredProvider = getPreferredProvider();
  const episodeCount = state.episodes.length;
  const needsRetry = !state.resolving && !state.playing && !state.prompt && ((state.scanFinished && episodeCount === 0) || !!state.sourceError);
  let status: string;
  if (!state.scanFinished && !state.scanning && episodeCount === 0) {
    status = "Checking providers...";
  } else if (state.scanning && episodeCount === 0) {
    status = `Scanning providers for ${state.audio} episodes...`;
  } else if (state.scanning) {
    status = `${episodeCount} ${state.audio} episode${episodeCount === 1 ? "" : "s"} ready, still scanning...`;
  } else if (state.resolving && state.selectedNumber !== null) {
    status = `Finding a source for Episode ${state.selectedNumber}...`;
  } else if (state.sourceError) {
    status = state.sourceError;
  } else if (state.playing) {
    status = `Playing Episode ${state.playing.record.episode} on ${state.playing.record.provider}.`;
  } else if (state.prompt) {
    status = `Episode ${state.prompt.record.episode} ready on ${state.prompt.record.provider}.`;
  } else if (episodeCount === 0) {
    status = `No ${state.audio} episodes found.`;
  } else {
    status = `${episodeCount} ${state.audio} episode${episodeCount === 1 ? "" : "s"} ready. Select one to play.`;
  }

  const openPahe = () => {
    setOpenError(null);
    void openAnimePahe().catch((error: unknown) => setOpenError(String(error)));
  };
  const openDownload = (url: string) => {
    setOpenError(null);
    void openStreamUrl(url).catch((error: unknown) => setOpenError(String(error)));
  };
  const retry = () => {
    setOpenError(null);
    controller.retry();
  };

  return <div className="mb-6 rounded-lg border border-zinc-700 bg-zinc-900 p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 className="text-lg font-semibold">Episodes</h3>
      <label className="flex items-center gap-2 text-sm">Audio <select value={state.audio} onChange={(event) => { setOpenError(null); controller.setAudio(event.target.value as Audio); }} className="min-h-11 cursor-pointer rounded border border-zinc-500 bg-zinc-800 px-3 py-2 text-sm text-zinc-100 [color-scheme:dark] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"><option value="sub">Sub</option><option value="dub">Dub</option></select></label>
    </div>
    <p className="mt-2 text-sm text-zinc-400" role={state.sourceError ? "alert" : "status"} aria-live="polite">{status}</p>
    {state.notice && <p className="mt-1 text-sm text-sky-300">{state.notice}</p>}
    {openError && <p role="alert" className="mt-1 text-sm text-red-300">{openError}</p>}
    {needsRetry && <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
      <button className="inline-flex min-h-11 cursor-pointer items-center rounded underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white" onClick={retry}>Retry</button>
      <button className="inline-flex min-h-11 cursor-pointer items-center rounded text-zinc-200 underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-40" disabled={!isTauri} onClick={openPahe}>Open AnimePahe fallback ↗</button>
    </div>}
    {state.sourceError && state.downloads.length > 0 && <div className="mt-2 text-sm text-zinc-400">
      <p>Download pages:</p>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
        {state.downloads.map((option) => <button key={option.url} className="inline-flex min-h-11 cursor-pointer items-center rounded underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white" onClick={() => openDownload(option.url)}>{option.label} ↗</button>)}
      </div>
    </div>}
    {episodeCount > 0 && <div className="mt-4 grid max-h-80 grid-cols-2 gap-2 overflow-y-auto p-1.5 [scroll-padding-block:12px] sm:grid-cols-3">{state.episodes.map((episode) => <button key={episode.id} onClick={() => { setOpenError(null); controller.watchEpisode(episode.number); }} className={`min-h-11 cursor-pointer rounded p-3 text-left text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white ${state.selectedNumber !== null && isSameEpisodeNumber(state.selectedNumber, episode.number) ? "bg-zinc-600" : "bg-zinc-800 hover:bg-zinc-700"}`}>Episode {episode.number}{episode.title && !/^episode\s*\d+$/i.test(episode.title.trim()) ? ` · ${episode.title}` : ""}</button>)}</div>}
    <details className="mt-3 text-xs text-zinc-400">
      <summary className="inline-flex min-h-11 cursor-pointer items-center rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">Scan details</summary>
      <p className="mt-1">Preferred server: {preferredProvider ?? "automatic"}. Providers are tried by recent playback reliability on this device.</p>
    </details>
    {state.prompt && <ResumePrompt record={state.prompt.record} onYes={() => controller.confirmResume(true)} onNo={() => controller.confirmResume(false)} onCancel={() => controller.cancelPrompt()} />}
    {state.playing && <InlinePlayer option={state.playing.option} options={state.playing.options} onSelectOption={controller.handleSelectOptionInPlayer} onTryNextSource={controller.handleTryNextSource} switchingSource={state.switchingSource} failoverMessage={state.failoverMessage} record={state.playing.record} resume={state.playing.resume} onWatching={controller.clearFailoverMessage} onClose={controller.closePlayer} />}
  </div>;
}
