import type { Audio, Episode, PlayerOption, Provider } from "./anivexa";
import type { PlaybackRecord } from "./playback";
import type { ProviderHealthEntry } from "./providerHealth";
import type { ProviderEpisodeProbe } from "./sourceResolver";

export interface WatchSourceResult {
  provider: Provider;
  episode: Episode;
  options: PlayerOption[];
}

export interface WatchPlayingState {
  option: PlayerOption;
  options: PlayerOption[];
  record: PlaybackRecord;
  resume: number;
}

export interface WatchPromptState {
  option: PlayerOption;
  options: PlayerOption[];
  record: PlaybackRecord;
}

export interface WatchFlowState {
  audio: Audio;
  probes: ProviderEpisodeProbe[];
  episodes: Episode[];
  scanning: boolean;
  scanFinished: boolean;
  selectedNumber: number | null;
  resolving: boolean;
  sourceError: string | null;
  activeProvider: Provider | null;
  downloads: PlayerOption[];
  prompt: WatchPromptState | null;
  playing: WatchPlayingState | null;
  switchingSource: boolean;
  failoverMessage: string | null;
  notice: string | null;
}

export interface WatchFlowDeps {
  mediaId: number;
  title: string;
  cover?: string | null;
  durationMinutes?: number | null;
  expectedEpisodes?: number | null;
  initialAudio: Audio;
  healthTimeoutMs?: number;
  getViewerId: () => number | null;
  getHealth: () => Promise<ProviderHealthEntry[]>;
  getPreferred: () => Provider | null;
  getPlayback: (viewerId: number | null) => PlaybackRecord[];
  isValidEpisodeLink: (mediaId: number, provider: Provider, audio: Audio, episodeId: unknown) => boolean;
  scan: (params: {
    mediaId: number;
    audio: Audio;
    health: ProviderHealthEntry[];
    expectedEpisodes?: number | null;
    signal?: AbortSignal;
    onUpdate?: (probes: ProviderEpisodeProbe[]) => void;
  }) => Promise<ProviderEpisodeProbe[]>;
  merge: (probes: ProviderEpisodeProbe[]) => Episode[];
  findSource: (params: {
    mediaId: number;
    episodeNumber: number;
    audio: Audio;
    excludeProviders: Iterable<Provider>;
    health: ProviderHealthEntry[];
    signal?: AbortSignal;
    probes?: ProviderEpisodeProbe[];
    preferredProvider?: Provider | null;
    onDownloads?: (options: PlayerOption[]) => void;
  }) => Promise<WatchSourceResult | null>;
  clearRequest?: () => void;
}

const HEALTH_TIMEOUT_MS = 2000;

export function isSameEpisodeNumber(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.001;
}

function optionForServer(options: PlayerOption[], server?: string): PlayerOption {
  if (server) {
    const topKind = options[0].kind;
    const sameKind = options.find((option) => option.kind === topKind && option.label === server);
    if (sameKind) return sameKind;
    const anyKind = options.find((option) => option.label === server);
    if (anyKind) return anyKind;
  }
  return options[0];
}

function isSafeDownloadUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function sanitizeDownloads(options: unknown): PlayerOption[] {
  if (!Array.isArray(options)) return [];
  const seen = new Set<string>();
  const downloads: PlayerOption[] = [];
  for (const option of options) {
    if (!option || typeof option !== "object") continue;
    const candidate = option as Partial<PlayerOption>;
    if (candidate.kind !== "download") continue;
    if (!isSafeDownloadUrl(candidate.url)) continue;
    if (typeof candidate.label !== "string" || !candidate.label.trim()) continue;
    if (seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    downloads.push({ url: candidate.url, label: candidate.label.trim(), kind: "download" });
  }
  return downloads;
}

export class WatchFlow {
  private deps: WatchFlowDeps;
  private state: WatchFlowState;
  private listeners = new Set<() => void>();
  private active = false;
  private deactivateTimer: ReturnType<typeof setTimeout> | null = null;
  private health: ProviderHealthEntry[] = [];
  private healthLoaded = false;
  private healthPromise: Promise<void> | null = null;
  private needsScan = true;
  private scanController: AbortController | null = null;
  private scanId = 0;
  private selectionController: AbortController | null = null;
  private selectionId = 0;
  private failoverController: AbortController | null = null;
  private triedUrls = new Set<string>();
  private triedProviders = new Set<Provider>();
  private pendingRequest: PlaybackRecord | null = null;
  private handledRequest: PlaybackRecord | null = null;
  private lastPreferred: Provider | null = null;
  private lastRequest: PlaybackRecord | null = null;

  constructor(deps: WatchFlowDeps) {
    this.deps = deps;
    this.state = {
      audio: deps.initialAudio,
      probes: [],
      episodes: [],
      scanning: false,
      scanFinished: false,
      selectedNumber: null,
      resolving: false,
      sourceError: null,
      activeProvider: null,
      downloads: [],
      prompt: null,
      playing: null,
      switchingSource: false,
      failoverMessage: null,
      notice: null,
    };
  }

  getSnapshot = (): WatchFlowState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<WatchFlowState> | ((state: WatchFlowState) => Partial<WatchFlowState>)): void {
    const next = typeof patch === "function" ? patch(this.state) : patch;
    this.state = { ...this.state, ...next };
    for (const listener of [...this.listeners]) listener();
  }

  private fetchHealthBounded(signal?: AbortSignal): Promise<ProviderHealthEntry[]> {
    const timeoutMs = this.deps.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const finish = (rows: ProviderHealthEntry[]) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        resolve(rows);
      };
      onAbort = () => finish(this.health);
      if (signal) {
        if (signal.aborted) {
          finish(this.health);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => finish(this.health), timeoutMs);
      Promise.resolve()
        .then(() => this.deps.getHealth())
        .then((rows) => finish(rows))
        .catch(() => finish(this.health));
    });
  }

  private loadHealth(): Promise<void> {
    if (this.healthPromise) return this.healthPromise;
    this.healthPromise = this.fetchHealthBounded().then((rows) => {
      this.health = rows;
      this.healthLoaded = true;
      if (this.active && this.needsScan) this.startScan(this.state.audio);
    });
    return this.healthPromise;
  }

  activate = (): void => {
    if (this.deactivateTimer) {
      clearTimeout(this.deactivateTimer);
      this.deactivateTimer = null;
    }
    if (!this.active) this.active = true;
    this.maybeHandleRequest();
    if (!this.healthLoaded) void this.loadHealth();
    if (this.needsScan) this.startScan(this.state.audio);
  };

  private abortActiveWork(): void {
    this.deactivateTimer = null;
    if (this.scanController) {
      this.scanController.abort();
      this.scanController = null;
      this.scanId++;
      this.needsScan = true;
    }
    if (this.selectionController) {
      this.selectionController.abort();
      this.selectionController = null;
      this.selectionId++;
    }
    if (this.failoverController) {
      this.failoverController.abort();
      this.failoverController = null;
    }
  }

  deactivate = (): void => {
    if (!this.active) return;
    this.active = false;
    if (!this.deactivateTimer) this.deactivateTimer = setTimeout(() => this.abortActiveWork(), 0);
  };

  private startScan(audio: Audio): void {
    if (!this.active) {
      this.needsScan = true;
      return;
    }
    this.scanController?.abort();
    const controller = new AbortController();
    this.scanController = controller;
    const id = ++this.scanId;
    this.needsScan = false;
    this.update({ scanning: true, scanFinished: false, probes: [], episodes: [] });
    const applyProbes = (probes: ProviderEpisodeProbe[], finished: boolean) => {
      if (!this.active || controller.signal.aborted || id !== this.scanId) return;
      const copy = probes.map((probe) => ({ ...probe, episodes: [...probe.episodes] }));
      const episodes = this.deps.merge(copy);
      this.update(finished
        ? { probes: copy, episodes, scanning: false, scanFinished: true }
        : { probes: copy, episodes });
      this.maybeHandleRequest();
    };
    void this.deps.scan({
      mediaId: this.deps.mediaId,
      audio,
      health: this.health,
      expectedEpisodes: this.deps.expectedEpisodes ?? null,
      signal: controller.signal,
      onUpdate: (probes) => applyProbes(probes, false),
    }).then((probes) => {
      if (controller.signal.aborted || id !== this.scanId) return;
      this.scanController = null;
      applyProbes(probes, true);
    }).catch(() => {
      if (controller.signal.aborted || id !== this.scanId) return;
      this.scanController = null;
      if (!this.active) return;
      this.update({ scanning: false, scanFinished: true });
      this.maybeHandleRequest();
    });
  }

  retryScan = (): void => {
    if (this.state.scanning && this.scanController) return;
    if (!this.healthLoaded) void this.loadHealth();
    const keepSelection = this.state.resolving || !!this.state.playing || !!this.state.prompt;
    if (!keepSelection) {
      this.update({
        selectedNumber: null,
        sourceError: null,
        activeProvider: null,
        downloads: [],
        notice: null,
      });
    }
    this.startScan(this.state.audio);
  };

  setAudio = (audio: Audio): void => {
    if (audio === this.state.audio) return;
    if (this.pendingRequest && this.pendingRequest.audio !== audio) {
      this.handledRequest = this.pendingRequest;
      this.pendingRequest = null;
      this.deps.clearRequest?.();
    }
    this.scanController?.abort();
    this.scanController = null;
    this.scanId++;
    this.selectionController?.abort();
    this.selectionController = null;
    this.selectionId++;
    this.failoverController?.abort();
    this.failoverController = null;
    this.triedUrls.clear();
    this.triedProviders.clear();
    this.lastPreferred = null;
    this.lastRequest = null;
    this.needsScan = true;
    this.update({
      audio,
      probes: [],
      episodes: [],
      scanning: false,
      scanFinished: false,
      selectedNumber: null,
      resolving: false,
      sourceError: null,
      activeProvider: null,
      downloads: [],
      prompt: null,
      playing: null,
      switchingSource: false,
      failoverMessage: null,
      notice: null,
    });
    if (this.healthLoaded && this.active) this.startScan(audio);
  };

  private requestProbe(request: PlaybackRecord): ProviderEpisodeProbe | null {
    if (!Number.isFinite(request.episode)) return null;
    let valid = false;
    try {
      valid = this.deps.isValidEpisodeLink(this.deps.mediaId, request.provider, request.audio, request.episodeId);
    } catch {
      valid = false;
    }
    if (!valid) return null;
    return {
      provider: request.provider,
      mediaId: this.deps.mediaId,
      audio: request.audio,
      episodes: [{ id: request.episodeId, number: request.episode, title: null }],
    };
  }

  queueRequest = (request: PlaybackRecord): void => {
    if (request.mediaId !== this.deps.mediaId) return;
    if (this.pendingRequest === request || this.handledRequest === request) return;
    if (request.audio !== this.state.audio) this.setAudio(request.audio);
    this.pendingRequest = request;
    this.maybeHandleRequest();
  };

  private maybeHandleRequest(): void {
    const request = this.pendingRequest;
    if (!request || !this.active) return;
    if (request.mediaId !== this.deps.mediaId) {
      this.pendingRequest = null;
      return;
    }
    if (request.audio !== this.state.audio) return;
    const hasSavedProbe = !!this.requestProbe(request);
    const available = this.state.episodes.some((episode) => isSameEpisodeNumber(episode.number, request.episode));
    if (hasSavedProbe || available) {
      this.pendingRequest = null;
      this.handledRequest = request;
      this.deps.clearRequest?.();
      this.selectEpisodeNumber(request.episode, { request });
      return;
    }
    if (this.state.scanFinished && !this.state.scanning) {
      this.pendingRequest = null;
      this.handledRequest = request;
      this.deps.clearRequest?.();
      this.update({
        selectedNumber: request.episode,
        sourceError: `Episode ${request.episode} is not available in ${request.audio}.`,
        resolving: false,
        prompt: null,
        activeProvider: null,
        downloads: [],
      });
    }
  }

  watchEpisode = (episodeNumber: number): void => {
    if (this.state.resolving && this.state.selectedNumber !== null && isSameEpisodeNumber(this.state.selectedNumber, episodeNumber)) return;
    if (this.pendingRequest) {
      this.handledRequest = this.pendingRequest;
      this.pendingRequest = null;
      this.deps.clearRequest?.();
    }
    this.lastPreferred = this.deps.getPreferred();
    this.lastRequest = null;
    this.selectEpisodeNumber(episodeNumber, { preferredProvider: this.lastPreferred });
  };

  private selectEpisodeNumber(
    episodeNumber: number,
    options: { request?: PlaybackRecord | null; preferredProvider?: Provider | null },
  ): void {
    const request = options.request ?? null;
    const preferred = request ? request.provider : options.preferredProvider ?? this.deps.getPreferred();
    this.selectionController?.abort();
    this.failoverController?.abort();
    this.failoverController = null;
    const controller = new AbortController();
    this.selectionController = controller;
    const id = ++this.selectionId;
    this.triedUrls.clear();
    this.triedProviders.clear();
    this.lastPreferred = preferred;
    this.lastRequest = request;
    this.update({
      selectedNumber: episodeNumber,
      resolving: true,
      sourceError: null,
      activeProvider: null,
      downloads: [],
      prompt: null,
      playing: null,
      switchingSource: false,
      failoverMessage: null,
      notice: null,
    });
    const requestProbe = request ? this.requestProbe(request) : null;
    const probes = requestProbe ? [requestProbe, ...this.state.probes] : this.state.probes;
    const onDownloads = (downloads: PlayerOption[]) => {
      if (!this.active || controller.signal.aborted || id !== this.selectionId) return;
      const sanitized = sanitizeDownloads(downloads);
      if (sanitized.length > 0) this.update({ downloads: sanitized });
    };
    void this.deps.findSource({
      mediaId: this.deps.mediaId,
      episodeNumber,
      audio: this.state.audio,
      excludeProviders: [],
      health: this.health,
      signal: controller.signal,
      probes,
      preferredProvider: preferred,
      onDownloads,
    }).then((result) => {
      if (!this.active || controller.signal.aborted || id !== this.selectionId) return;
      this.selectionController = null;
      const playable = result ? result.options.filter((option) => option.kind !== "download") : [];
      if (!result || playable.length === 0) {
        this.update({
          resolving: false,
          sourceError: `No working source was found for Episode ${episodeNumber}.`,
        });
        return;
      }
      this.applyResolvedSource({ ...result, options: playable }, episodeNumber, request);
    }).catch(() => {
      if (!this.active || controller.signal.aborted || id !== this.selectionId) return;
      this.selectionController = null;
      this.update({
        resolving: false,
        sourceError: `Could not check sources for Episode ${episodeNumber}.`,
      });
    });
  }

  private applyResolvedSource(result: WatchSourceResult, episodeNumber: number, request: PlaybackRecord | null): void {
    const options = result.options;
    const saved = this.deps.getPlayback(this.deps.getViewerId()).find((record) =>
      record.mediaId === this.deps.mediaId
      && record.audio === this.state.audio
      && isSameEpisodeNumber(record.episode, episodeNumber));
    const base = request ?? saved;
    let serverName: string | undefined;
    if (request && request.provider === result.provider) serverName = request.server;
    else if (saved && saved.provider === result.provider) serverName = saved.server;
    const option = optionForServer(options, serverName);
    const now = Date.now();
    const record: PlaybackRecord = {
      ...(base ?? {
        mediaId: this.deps.mediaId,
        title: this.deps.title,
        episodeId: result.episode.id,
        episode: result.episode.number,
        provider: result.provider,
        audio: this.state.audio,
        server: option.label,
        position: 0,
        duration: 0,
        updatedAt: now,
      }),
      mediaId: this.deps.mediaId,
      title: this.deps.title,
      episodeId: result.episode.id,
      episode: result.episode.number,
      provider: result.provider,
      audio: this.state.audio,
      server: option.label,
      cover: this.deps.cover ?? base?.cover,
      expectedDuration: this.deps.durationMinutes ? this.deps.durationMinutes * 60 : base?.expectedDuration,
    };
    const notice = request && (request.provider !== result.provider || request.server !== option.label)
      ? `Previous source ${request.provider} · ${request.server} is unavailable; using ${result.provider} · ${option.label}.`
      : null;
    this.update({
      activeProvider: result.provider,
      selectedNumber: episodeNumber,
      resolving: false,
      sourceError: null,
      downloads: [],
      notice,
      prompt: null,
    });
    if (record.position > 0.5) {
      this.update({ prompt: { option, options, record } });
      return;
    }
    this.beginPlayback(option, options, record, 0);
  }

  private beginPlayback(option: PlayerOption, options: PlayerOption[], record: PlaybackRecord, resume: number): void {
    this.triedUrls = new Set([option.url]);
    this.triedProviders = new Set([record.provider]);
    this.update({
      prompt: null,
      playing: { option, options, record, resume },
      switchingSource: false,
      failoverMessage: null,
      sourceError: null,
      downloads: [],
    });
  }

  confirmResume = (resume: boolean): void => {
    const prompt = this.state.prompt;
    if (!prompt) return;
    this.beginPlayback(prompt.option, prompt.options, prompt.record, resume ? prompt.record.position : 0);
  };

  cancelPrompt = (): void => {
    if (!this.state.prompt) return;
    this.update({
      prompt: null,
      selectedNumber: null,
      sourceError: null,
      activeProvider: null,
      downloads: [],
      notice: null,
    });
  };

  retrySelection = (): void => {
    if (this.state.resolving) return;
    const episodeNumber = this.state.selectedNumber;
    if (episodeNumber === null) return;
    this.selectEpisodeNumber(episodeNumber, { request: this.lastRequest, preferredProvider: this.lastPreferred });
  };

  retry = (): void => {
    if (this.state.resolving) return;
    const selected = this.state.selectedNumber;
    if (this.state.sourceError && selected !== null
      && (this.lastRequest !== null || this.state.episodes.some((episode) => isSameEpisodeNumber(episode.number, selected)))) {
      this.retrySelection();
      return;
    }
    this.retryScan();
  };

  handleSelectOptionInPlayer = (nextOption: PlayerOption, currentPosition: number): void => {
    const playing = this.state.playing;
    if (!playing) return;
    this.triedUrls.add(nextOption.url);
    this.update({
      failoverMessage: `Switched to ${nextOption.label}.`,
      playing: {
        ...playing,
        option: nextOption,
        resume: currentPosition > 0.5 ? currentPosition : playing.resume,
        record: { ...playing.record, server: nextOption.label, position: currentPosition, updatedAt: Date.now() },
      },
    });
  };

  handleTryNextSource = (reason: string, currentPosition: number, automatic: boolean): void => {
    const current = this.state.playing;
    if (!current || this.state.switchingSource) return;
    this.triedUrls.add(current.option.url);
    this.triedProviders.add(current.record.provider);
    const nextSameProvider = current.options.find((option) => !this.triedUrls.has(option.url));
    if (nextSameProvider) {
      this.triedUrls.add(nextSameProvider.url);
      this.update({
        failoverMessage: automatic
          ? `Previous player failed (${reason}). Switched to ${current.record.provider} · ${nextSameProvider.label}.`
          : `Switched to ${current.record.provider} · ${nextSameProvider.label}.`,
        playing: {
          ...current,
          option: nextSameProvider,
          resume: currentPosition > 0.5 ? currentPosition : current.resume,
          record: { ...current.record, server: nextSameProvider.label, position: currentPosition, updatedAt: Date.now() },
        },
      });
      return;
    }
    this.failoverController?.abort();
    const controller = new AbortController();
    this.failoverController = controller;
    this.update({
      switchingSource: true,
      failoverMessage: automatic
        ? `All players on ${current.record.provider} failed (${reason}). Trying another provider...`
        : `Checking another provider for Episode ${current.record.episode}...`,
    });
    const probes = this.state.probes;
    void this.fetchHealthBounded(controller.signal).then((latestHealth) => {
      if (this.active) this.health = latestHealth;
    });
    void this.deps.findSource({
      mediaId: this.deps.mediaId,
      episodeNumber: current.record.episode,
      audio: current.record.audio,
      excludeProviders: [...this.triedProviders],
      health: this.health,
      signal: controller.signal,
      probes,
    }).then((fallback) => {
      if (!this.active || controller.signal.aborted || this.failoverController !== controller) return;
      this.failoverController = null;
      const playable = fallback ? fallback.options.filter((option) => option.kind !== "download") : [];
      if (!fallback || playable.length === 0) {
        this.triedProviders = new Set([current.record.provider]);
        this.update({
          switchingSource: false,
          failoverMessage: "No other working provider was found for this episode. Use Try next to retry or open in browser.",
        });
        return;
      }
      const nextOption = playable[0];
      this.triedProviders.add(fallback.provider);
      this.triedUrls.add(nextOption.url);
      const latest = this.state.playing;
      if (!latest) {
        this.update({ switchingSource: false });
        return;
      }
      this.update({
        switchingSource: false,
        activeProvider: fallback.provider,
        selectedNumber: fallback.episode.number,
        failoverMessage: `Switched provider to ${fallback.provider} · ${nextOption.label}.`,
        playing: {
          ...latest,
          option: nextOption,
          options: playable,
          resume: currentPosition > 0.5 ? currentPosition : latest.resume,
          record: {
            ...latest.record,
            provider: fallback.provider,
            episodeId: fallback.episode.id,
            server: nextOption.label,
            position: currentPosition,
            updatedAt: Date.now(),
          },
        },
      });
    }).catch(() => {
      if (!this.active || controller.signal.aborted || this.failoverController !== controller) return;
      this.failoverController = null;
      this.triedProviders = new Set([current.record.provider]);
      this.update({
        switchingSource: false,
        failoverMessage: "Could not reach fallback providers. Use Try next to retry or open in browser.",
      });
    });
  };

  closePlayer = (): void => {
    this.failoverController?.abort();
    this.failoverController = null;
    this.triedUrls.clear();
    this.triedProviders.clear();
    this.update({
      playing: null,
      prompt: null,
      switchingSource: false,
      failoverMessage: null,
      downloads: [],
    });
    void this.fetchHealthBounded().then((rows) => {
      if (this.active) this.health = rows;
    });
  };

  clearFailoverMessage = (): void => {
    if (this.state.failoverMessage) this.update({ failoverMessage: null });
  };
}
