import { embedOptions, getEpisodes, getStreams, isValidEpisodeLink, PROVIDERS, type Audio, type Episode, type PlayerOption, type Provider } from "./anivexa";
import { rankPlayerOptions, rankProviders, type ProviderHealthEntry } from "./providerHealth";

export interface ResolvedSource {
  provider: Provider;
  episode: Episode;
  option: PlayerOption;
}

export interface ProviderEpisodeProbe {
  provider: Provider;
  episodes: Episode[];
  mediaId?: number;
  audio?: Audio;
}

type FoundSource = { provider: Provider; episode: Episode; options: PlayerOption[] };

// Probe several providers at once: one stalled or unmapped provider must not
// delay reaching a provider that actually has the episode. The first probe to
// return a usable result wins and the remaining in-flight probes are aborted.
const PROBE_CONCURRENCY = 4;
// Keep an embed backup without waiting for every mirror timeout.
const EMBED_FALLBACK_TIMEOUT_MS = 1500;
// Bound each provider network attempt so an outage cannot stall discovery or
// source resolution indefinitely (12 providers / concurrency 4 = 3 waves).
const PROVIDER_PROBE_TIMEOUT_MS = 4_000;

function watchAbort(signal: AbortSignal | undefined): { promise: Promise<"abort">; dispose: () => void } {
  if (!signal) return { promise: new Promise<"abort">(() => {}), dispose: () => {} };
  if (signal.aborted) return { promise: Promise.resolve("abort"), dispose: () => {} };
  let onAbort: (() => void) | undefined;
  const promise = new Promise<"abort">((resolve) => {
    onAbort = () => resolve("abort");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    dispose: () => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
}

async function runWithTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<T | null> {
  if (parentSignal?.aborted) return null;
  const deadline = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline.signal]) : deadline.signal;
  const watcher = watchAbort(parentSignal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let work: Promise<T | null>;
    try {
      work = task(signal).catch(() => null);
    } catch {
      return null;
    }
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        deadline.abort();
        resolve(null);
      }, timeoutMs);
    });
    const cancelled = watcher.promise.then(() => {
      deadline.abort();
      return null;
    });
    return await Promise.race([work, timeout, cancelled]);
  } finally {
    clearTimeout(timer);
    watcher.dispose();
  }
}

function isBasicEpisode(episode: unknown): episode is Episode {
  if (!episode || typeof episode !== "object") return false;
  const candidate = episode as { id?: unknown; number?: unknown };
  return typeof candidate.id === "string" && typeof candidate.number === "number" && Number.isFinite(candidate.number);
}

function basicEpisodes(list: unknown): Episode[] {
  return Array.isArray(list) ? list.filter(isBasicEpisode) : [];
}

function providerEpisodes(mediaId: number, provider: Provider, audio: Audio, list: unknown): Episode[] {
  return basicEpisodes(list).filter((episode) => isValidEpisodeLink(mediaId, provider, audio, episode.id));
}

function sameEpisodeNumber(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.001;
}

function findEpisode(list: readonly Episode[], episodeNumber: number): Episode | undefined {
  return list.find((episode) => sameEpisodeNumber(episode.number, episodeNumber));
}

function dedupeEpisodes(episodes: readonly Episode[]): Episode[] {
  const buckets = new Map<number, Episode>();
  for (const episode of episodes) {
    const bucket = Math.floor(episode.number * 1000);
    let duplicate = false;
    for (let offset = -1; offset <= 1; offset++) {
      const existing = buckets.get(bucket + offset);
      if (existing && sameEpisodeNumber(existing.number, episode.number)) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) buckets.set(bucket, episode);
  }
  return [...buckets.values()].sort((a, b) => a.number - b.number);
}

function indexProbeEpisodes(
  probes: ProviderEpisodeProbe[] | undefined,
  mediaId: number,
  audio: Audio,
): Map<Provider, Episode[]> {
  const collected = new Map<Provider, Episode[]>();
  if (!Array.isArray(probes)) return collected;
  for (const probe of probes) {
    if (!probe || !PROVIDERS.includes(probe.provider)) continue;
    if (probe.mediaId !== undefined && probe.mediaId !== mediaId) continue;
    if (probe.audio !== undefined && probe.audio !== audio) continue;
    const episodes = providerEpisodes(mediaId, probe.provider, audio, probe.episodes);
    if (episodes.length === 0) continue;
    const existing = collected.get(probe.provider);
    if (existing) existing.push(...episodes);
    else collected.set(probe.provider, [...episodes]);
  }
  const byProvider = new Map<Provider, Episode[]>();
  for (const [provider, episodes] of collected) {
    byProvider.set(provider, dedupeEpisodes(episodes));
  }
  return byProvider;
}

/**
 * Scan every configured provider for one media ID and audio track. Results are
 * cumulative and delivered through onUpdate as each provider responds, so a
 * slow or failing provider never hides episodes already discovered.
 * expectedEpisodes is accepted for API parity, but does not truncate the
 * union: every configured provider is still probed.
 */
export async function scanProviderEpisodes(params: {
  mediaId: number;
  audio: Audio;
  health: ProviderHealthEntry[];
  expectedEpisodes?: number | null;
  signal?: AbortSignal;
  onUpdate?: (probes: ProviderEpisodeProbe[]) => void;
}): Promise<ProviderEpisodeProbe[]> {
  const { mediaId, audio, health, signal, onUpdate } = params;
  const candidates = rankProviders(PROVIDERS, health);
  const linked = signal ?? new AbortController().signal;
  const probes: ProviderEpisodeProbe[] = [];
  let next = 0;
  const snapshot = (): ProviderEpisodeProbe[] =>
    probes.map((probe) => ({
      provider: probe.provider,
      episodes: [...probe.episodes],
      mediaId: probe.mediaId,
      audio: probe.audio,
    }));
  const worker = async (): Promise<void> => {
    while (!linked.aborted) {
      const index = next++;
      if (index >= candidates.length) return;
      const provider = candidates[index];
      const probe = await runWithTimeout(async (probeSignal) => {
        const epResp = await getEpisodes(mediaId, provider, probeSignal);
        if (probeSignal.aborted) return null;
        const episodes = providerEpisodes(mediaId, provider, audio, epResp?.episodes?.[audio]);
        return episodes.length > 0 ? { provider, episodes, mediaId, audio } : null;
      }, PROVIDER_PROBE_TIMEOUT_MS, linked);
      if (linked.aborted) return;
      if (probe) {
        probes.push(probe);
        onUpdate?.(snapshot());
      }
    }
  };
  const count = Math.max(1, Math.min(PROBE_CONCURRENCY, candidates.length));
  await Promise.all(Array.from({ length: count }, () => worker()));
  if (signal?.aborted) return [];
  return snapshot();
}

function episodeLinkBelongsToProbe(probe: ProviderEpisodeProbe, episode: Episode): boolean {
  if (probe.mediaId === undefined || probe.audio === undefined) return true;
  return isValidEpisodeLink(probe.mediaId, probe.provider, probe.audio, episode.id);
}

/**
 * Merge provider episode lists into one sorted list with one entry per episode
 * number. Invalid entries are dropped and the first provider's metadata wins.
 */
export function mergeProviderEpisodes(probes: ProviderEpisodeProbe[]): Episode[] {
  const episodes: Episode[] = [];
  for (const probe of Array.isArray(probes) ? probes : []) {
    if (!probe) continue;
    for (const episode of basicEpisodes(probe.episodes)) {
      if (episodeLinkBelongsToProbe(probe, episode)) episodes.push(episode);
    }
  }
  return dedupeEpisodes(episodes);
}

async function raceFirst<T, R>(
  items: readonly T[],
  probe: (item: T, signal: AbortSignal) => Promise<R | null>,
  signal?: AbortSignal,
  timeoutMs = PROVIDER_PROBE_TIMEOUT_MS,
): Promise<R | null> {
  const internal = new AbortController();
  const linked = signal ? AbortSignal.any([signal, internal.signal]) : internal.signal;
  let next = 0;
  let winner: R | null = null;
  const worker = async (): Promise<void> => {
    while (winner === null && !linked.aborted) {
      const index = next++;
      if (index >= items.length) return;
      let result: R | null = null;
      try {
        result = await runWithTimeout((itemSignal) => probe(items[index], itemSignal), timeoutMs, linked);
      } catch {
        if (linked.aborted) return;
        result = null;
      }
      if (result !== null && winner === null) {
        winner = result;
        internal.abort();
      }
    }
  };
  const count = Math.max(1, Math.min(PROBE_CONCURRENCY, items.length));
  await Promise.all(Array.from({ length: count }, () => worker()));
  if (signal?.aborted) return null;
  return winner;
}

/**
 * Find the best next source for an episode across other providers when the
 * current provider's players have all failed or when the user asks to switch.
 */
export async function findFallbackProviderSources(params: {
  mediaId: number;
  episodeNumber: number;
  audio: Audio;
  excludeProviders: Iterable<Provider>;
  health: ProviderHealthEntry[];
  maxAttempts?: number;
  signal?: AbortSignal;
  probes?: ProviderEpisodeProbe[];
  preferredProvider?: Provider | null;
  onDownloads?: (options: PlayerOption[]) => void;
}): Promise<FoundSource | null> {
  const {
    mediaId,
    episodeNumber,
    audio,
    excludeProviders,
    health,
    maxAttempts = PROVIDERS.length,
    signal,
    probes,
    preferredProvider,
    onDownloads,
  } = params;
  if (signal?.aborted) return null;
  const excluded = new Set(excludeProviders);
  const rankedProviders = rankProviders(
    PROVIDERS.filter((p) => !excluded.has(p)),
    health,
  );
  const totalAttempts = Math.max(0, maxAttempts);
  const preferred = preferredProvider && PROVIDERS.includes(preferredProvider) && !excluded.has(preferredProvider)
    ? preferredProvider
    : null;
  const probedEpisodes = indexProbeEpisodes(probes, mediaId, audio);
  const downloads = new Map<string, PlayerOption>();

  const probeProvider = async (provider: Provider, probeSignal: AbortSignal): Promise<FoundSource | null> => {
    const known = probedEpisodes.get(provider);
    let match: Episode | undefined;
    if (known) {
      match = findEpisode(known, episodeNumber);
      if (!match) return null;
    } else {
      const epResp = await getEpisodes(mediaId, provider, probeSignal);
      const list = providerEpisodes(mediaId, provider, audio, epResp.episodes?.[audio]);
      if (list.length === 0) return null;
      match = findEpisode(list, episodeNumber);
      if (!match) return null;
    }
    const streams = await getStreams(mediaId, provider, audio, match, probeSignal);
    if (probeSignal.aborted) return null;
    const options = rankPlayerOptions(provider, embedOptions(streams), health);
    for (const option of options) {
      if (option.kind === "download" && !downloads.has(option.url)) downloads.set(option.url, option);
    }
    const playable = options.filter((option) => option.kind !== "download");
    if (playable.length === 0) return null;
    return { provider, episode: match, options: playable };
  };

  const finish = (result: FoundSource | null): FoundSource | null => {
    if (signal?.aborted) return null;
    if (!result && downloads.size > 0) onDownloads?.([...downloads.values()]);
    return result;
  };

  const preferredAttempts = preferred && totalAttempts > 0 ? 1 : 0;
  const autoCandidates = (preferred
    ? rankedProviders.filter((provider) => provider !== preferred)
    : rankedProviders
  ).slice(0, Math.max(0, totalAttempts - preferredAttempts));

  const runAuto = (): Promise<FoundSource | null> => {
    if (signal?.aborted) return Promise.resolve(null);
    let embedFallback: FoundSource | null = null;
    const deadline = new AbortController();
    const probeBudget = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return raceFirst(autoCandidates, async (provider, probeSignal) => {
      const found = await probeProvider(provider, probeSignal);
      if (!found) return null;
      if (found.options[0].kind !== "embed") return found;
      if (!embedFallback) {
        embedFallback = found;
        timer = setTimeout(() => deadline.abort(), EMBED_FALLBACK_TIMEOUT_MS);
      }
      return null;
    }, probeBudget).finally(() => clearTimeout(timer)).then((direct) => direct ?? embedFallback).catch(() => null);
  };

  // A manual preference is exclusive until it succeeds, fails, or uses its
  // whole per-provider budget; then Auto runs without retrying it.
  if (preferred && totalAttempts > 0) {
    const result = await runWithTimeout(
      (attemptSignal) => probeProvider(preferred, attemptSignal),
      PROVIDER_PROBE_TIMEOUT_MS,
      signal,
    );
    if (signal?.aborted) return finish(null);
    if (result) return finish(result);
  }

  return finish(await runAuto());
}

/**
 * Probe providers until one returns an episode list for the requested audio
 * track. Used when the currently selected provider returns empty or errors so
 * the user gets episodes automatically.
 */
export async function findAvailableProviderForEpisodes(params: {
  mediaId: number;
  audio: Audio;
  excludeProviders: Iterable<Provider>;
  health: ProviderHealthEntry[];
  expectedEpisodes?: number | null;
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<ProviderEpisodeProbe | null> {
  const { mediaId, audio, excludeProviders, health, expectedEpisodes, maxAttempts = PROVIDERS.length, signal } = params;
  const excluded = new Set(excludeProviders);
  const candidates = rankProviders(
    PROVIDERS.filter((p) => !excluded.has(p)),
    health,
  ).slice(0, maxAttempts);

  const targetCount = typeof expectedEpisodes === "number" && expectedEpisodes > 0 ? expectedEpisodes : null;
  if (!targetCount) {
    return raceFirst(candidates, async (provider, probeSignal) => {
      const epResp = await getEpisodes(mediaId, provider, probeSignal);
      const list = epResp.episodes?.[audio];
      if (Array.isArray(list) && list.length > 0) {
        return { provider, episodes: list };
      }
      return null;
    }, signal);
  }

  // When total episode count is known, avoid settling on a fast partial list
  // (e.g. 2/10 episodes). Return immediately once a provider meets or exceeds
  // targetCount; otherwise finish probing and pick the highest-coverage list.
  const internal = new AbortController();
  const linked = signal ? AbortSignal.any([signal, internal.signal]) : internal.signal;
  let next = 0;
  let best: ProviderEpisodeProbe | null = null;
  const worker = async (): Promise<void> => {
    while (!linked.aborted) {
      const index = next++;
      if (index >= candidates.length) return;
      const provider = candidates[index];
      try {
        const epResp = await runWithTimeout(
          (probeSignal) => getEpisodes(mediaId, provider, probeSignal),
          PROVIDER_PROBE_TIMEOUT_MS,
          linked,
        );
        if (linked.aborted) return;
        if (!epResp) continue;
        const list = epResp.episodes?.[audio];
        if (!Array.isArray(list) || list.length === 0) continue;
        if (!best || list.length > best.episodes.length) {
          best = { provider, episodes: list };
        }
        if (list.length >= targetCount) {
          internal.abort();
          return;
        }
      } catch {
        if (linked.aborted) return;
      }
    }
  };
  const count = Math.max(1, Math.min(PROBE_CONCURRENCY, candidates.length));
  await Promise.all(Array.from({ length: count }, () => worker()));
  if (signal?.aborted) return null;
  return best;
}
