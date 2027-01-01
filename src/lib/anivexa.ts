// MEGU's own Anivexa instance first, then a public mirror running the same
// upstream API. One host dying must never take every provider down with it.
export const API_BASES = ["https://anivexa.respire.my", "https://bashapi.tech"] as const;
let preferredBaseIndex = 0;
export function getActiveApiBase(): string {
  return API_BASES[preferredBaseIndex];
}
function baseHost(base: string): string {
  try { return new URL(base).hostname; } catch { return base; }
}
function orderedBases(): string[] {
  const preferred = API_BASES[preferredBaseIndex];
  return [preferred, ...API_BASES.filter((base) => base !== preferred)];
}
// Per-base timeout: a cold healthy primary can take up to 2s, while a stalled
// or failed base still leaves the healthy mirror room inside the resolver's 4s
// per-provider budget (an upper bound covering both getEpisodes and getStreams).
export const REQUEST_TIMEOUT_MS = 2_000;
export const PROVIDERS = ["anikoto", "reanime", "mkissa", "animegg", "animenosub", "anizone", "aniwaves", "senshi", "kaa", "animedunya", "animeonsen", "anipm"] as const;
export type Provider = typeof PROVIDERS[number];
export type Audio = "sub" | "dub";
export interface Episode { id: string; number: number; title: string | null }
export interface ProviderResponse { episodes?: Partial<Record<Audio, Episode[]>>; error?: string }
export interface Stream { url?: string; embedUrl?: string; embed?: string; type?: string; server?: string; referer?: string; headers?: Record<string, string>; subtitles?: { url?: string; label?: string; language?: string; srclang?: string; format?: string; default?: boolean }[] }
export interface SubtitleTrack { url: string; label: string; language: string; format: "srt" | "vtt"; default: boolean }
export interface PlayerOption {
  url: string;
  label: string;
  kind: "embed" | "hls" | "mp4" | "download";
  referer?: string;
  origin?: string;
  userAgent?: string;
  subtitles?: SubtitleTrack[];
}

function timeoutError(): Error {
  return new Error("The episode service took too long to respond. Try again or choose another provider.");
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const tried: string[] = [];
  let lastError: Error | null = null;
  for (const base of orderedBases()) {
    if (signal?.aborted) throw signal.reason ?? new Error("Request aborted.");
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    // An already-aborted timeout (never resolve) would hang fetch forever.
    if (timeout.aborted) throw timeoutError();
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    tried.push(baseHost(base));
    let response: Response;
    try { response = await fetch(`${base}${path}`, { signal: requestSignal, headers: { Accept: "application/json" } }); }
    catch (error) {
      if (signal?.aborted) throw error;
      lastError = timeout.aborted
        ? timeoutError()
        : new Error(`Could not reach the episode service (${tried.join(", ")}).`);
      continue;
    }
    if (!response.ok) {
      // Mirrors differ in coverage, so any HTTP failure tries the next base.
      lastError = new Error(`Episode service request failed (${response.status} from ${baseHost(base)}).`);
      continue;
    }
    try {
      const parsed = await response.json() as T;
      preferredBaseIndex = Math.max(0, API_BASES.findIndex((candidate) => candidate === base));
      return parsed;
    }
    catch (error) {
      if (signal?.aborted) throw error;
      lastError = timeout.aborted
        ? timeoutError()
        : new Error(`Episode service returned an invalid response (${baseHost(base)}).`);
      continue;
    }
  }
  throw lastError ?? new Error("Could not reach the episode service.");
}

export async function getEpisodes(mediaId: number, provider: Provider, signal?: AbortSignal): Promise<ProviderResponse> {
  if (!Number.isSafeInteger(mediaId) || mediaId < 1 || !PROVIDERS.includes(provider)) throw new Error("Invalid title or provider.");
  const response = await getJson<Record<string, unknown>>(`/episodes/${provider}/${mediaId}?map=false`, signal);
  const result = response[provider];
  if (!result || typeof result !== "object") throw new Error(typeof response.error === "string" ? response.error : "This provider did not return an episode list.");
  return result as ProviderResponse;
}

function episodeLinkKind(mediaId: number, provider: Provider, audio: Audio, episodeId: unknown): "stream" | "download" | null {
  if (!Number.isSafeInteger(mediaId) || mediaId < 1 || !PROVIDERS.includes(provider) || !["sub", "dub"].includes(audio)) return null;
  if (typeof episodeId !== "string") return null;
  if (new RegExp(`^watch/${provider}/${mediaId}/${audio}/${provider}-[0-9]+$`).test(episodeId)) return "stream";
  // Older public mirrors expose anikoto as download/<id>/<episode>/<audio>
  // with download links instead of playable streams; accept and label them.
  if (provider === "anikoto" && new RegExp(`^download/${mediaId}/[0-9]+/${audio}$`).test(episodeId)) return "download";
  return null;
}

/** Validate an episode link against the exact selected title, provider and audio track. */
export function isValidEpisodeLink(mediaId: number, provider: Provider, audio: Audio, episodeId: unknown): boolean {
  return episodeLinkKind(mediaId, provider, audio, episodeId) !== null;
}

/** Only request an episode path which exactly matches the selected title and provider. */
export async function getStreams(mediaId: number, provider: Provider, audio: Audio, episode: Episode, signal?: AbortSignal): Promise<Stream[]> {
  if (!Number.isSafeInteger(mediaId) || mediaId < 1 || !PROVIDERS.includes(provider) || !["sub", "dub"].includes(audio)) throw new Error("Invalid episode selection.");
  const linkKind = episodeLinkKind(mediaId, provider, audio, episode.id);
  if (!linkKind) throw new Error("The provider returned an invalid episode link.");
  const isDownload = linkKind === "download";
  const result = await getJson<{ streams?: unknown; downloads?: unknown; error?: string }>(`/${episode.id}`, signal);
  if (Array.isArray(result.streams)) return result.streams.filter((s): s is Stream => !!s && typeof s === "object");
  if (isDownload && Array.isArray(result.downloads)) {
    return result.downloads
      .filter((entry): entry is Stream => !!entry && typeof entry === "object")
      .map((entry) => ({
        url: typeof entry.url === "string" ? entry.url : undefined,
        type: "download",
        server: typeof entry.server === "string" && entry.server.trim()
          ? `${entry.server.trim()} (download page)`
          : typeof (entry as { label?: unknown }).label === "string" && ((entry as { label: string }).label).trim()
            ? `${((entry as { label: string }).label).trim()} (download page)`
            : "Download page",
      }));
  }
  throw new Error(result.error || "No streams were returned for this episode.");
}

/** Remote content is untrusted. Never allow local files, network hosts, or credentials. */
export function safeEmbedUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password || url.port || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.includes(":") || /^\d+(\.\d+)*$/.test(host)) return null;
    return url.href;
  } catch { return null; }
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function parseSubtitles(stream: Stream): SubtitleTrack[] {
  if (!Array.isArray(stream.subtitles)) return [];
  const seen = new Set<string>();
  return stream.subtitles.flatMap((track) => {
    const link = safeEmbedUrl(track?.url);
    if (!link || seen.has(link)) return [];
    const rawFormat = typeof track?.format === "string" ? track.format.toLowerCase() : "";
    const pathname = new URL(link).pathname.toLowerCase();
    const format = rawFormat === "srt" || rawFormat === "vtt"
      ? rawFormat
      : pathname.endsWith(".vtt") ? "vtt" : pathname.endsWith(".srt") ? "srt" : "";
    if (!format) return [];
    seen.add(link);
    const label = typeof track.label === "string" && track.label.trim()
      ? track.label.trim()
      : typeof track.language === "string" && track.language.trim()
        ? track.language.trim()
        : "Subtitles";
    const language = typeof track.srclang === "string" && track.srclang.trim()
      ? track.srclang.trim()
      : typeof track.language === "string" && /^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(track.language.trim())
        ? track.language.trim()
        : "en";
    return [{ url: link, label, language, format: format as "srt" | "vtt", default: track.default === true }];
  });
}

export function optionHost(url: string): string {
  try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return "unknown"; }
}

export function embedOptions(streams: Stream[]): PlayerOption[] {
  const seen = new Set<string>();
  const labels = new Map<string, number>();
  const direct: PlayerOption[] = [];
  const embeds: PlayerOption[] = [];
  const downloads: PlayerOption[] = [];

  for (const stream of streams) {
    const type = typeof stream.type === "string" ? stream.type.toLowerCase() : "";
    if (type === "download") continue;
    const rawDirect = safeEmbedUrl(stream.url);
    const path = rawDirect ? new URL(rawDirect).pathname.toLowerCase() : "";
    const isHls = type === "hls" || type === "m3u8" || (type !== "embed" && path.endsWith(".m3u8"));
    const isMp4 = type === "mp4" || type === "webm" || path.endsWith(".mp4") || path.endsWith(".webm");
    if (rawDirect && (isHls || isMp4) && !seen.has(rawDirect)) {
      seen.add(rawDirect);
      const serverName = typeof stream.server === "string" && stream.server.trim() ? stream.server.trim() : "Player";
      const kind = isHls ? ("hls" as const) : ("mp4" as const);
      const base = `${serverName} · ${isHls ? "Direct HLS" : "Direct MP4"}`;
      const count = (labels.get(base) ?? 0) + 1;
      labels.set(base, count);
      const referer = safeEmbedUrl(stream.referer ?? headerValue(stream.headers, "referer")) ?? undefined;
      const rawOrigin = safeEmbedUrl(headerValue(stream.headers, "origin"));
      const origin = rawOrigin ? new URL(rawOrigin).origin : undefined;
      const userAgent = headerValue(stream.headers, "user-agent");
      direct.push({
        url: rawDirect,
        label: count === 1 ? base : `${base} #${count}`,
        kind,
        referer,
        origin,
        userAgent,
        subtitles: parseSubtitles(stream),
      });
    }
  }

  for (const stream of streams) {
    const streamType = typeof stream.type === "string" ? stream.type.toLowerCase() : "";
    const isDownloadPage = streamType === "download";
    const url = safeEmbedUrl(isDownloadPage ? stream.url : stream.embedUrl ?? stream.embed ?? (streamType === "embed" ? stream.url : null));
    if (!url || seen.has(url)) continue;
    const pathname = new URL(url).pathname.toLowerCase();
    if (!isDownloadPage && /\.(m3u8|mp4|webm)$/.test(pathname)) continue;
    seen.add(url);
    const rawName = typeof stream.server === "string" && stream.server.trim() ? stream.server.trim() : `Player ${seen.size}`;
    const name = isDownloadPage && !rawName.includes("(download page)") ? `${rawName} (download page)` : rawName;
    const count = (labels.get(name) ?? 0) + 1;
    labels.set(name, count);
    const option: PlayerOption = { url, label: count === 1 ? name : `${name} #${count}`, kind: isDownloadPage ? "download" : "embed" };
    // Download pages open in the browser. They are not in-app players.
    (isDownloadPage ? downloads : embeds).push(option);
  }

  // The provider's plain /stream pages often rely on parent iframe context;
  // /videojs/ variants tend to work reliably in a top-level MEGU player webview.
  embeds.sort((a, b) => Number(!a.url.includes("/videojs/")) - Number(!b.url.includes("/videojs/")));

  // Prefer ad-free native streams before third-party embeds. Direct HLS and
  // direct MP4 both play in-app: the desktop app streams them through its
  // loopback proxy with real HTTP Range requests, so MP4 is no longer buffered whole.
  return [...direct, ...embeds, ...downloads];
}
