# Changelog

All notable changes to MEGU are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2027-01-02

### Added

- Click an episode to start watching. MEGU combines results from all 12 providers for your
  selected audio track. You can start playback while the scan is still running.
- Choose a preferred server in **Settings → Playback server** or leave it on **Automatic**.
  If a server fails, MEGU tries another one.

### Fixed

- Continue Watching can resume from a saved episode link even when episode lists are offline.
- Switching between sub and dub discards results for the previous audio track.
- Keyboard focus stays visible as you scroll through long episode lists.

## [0.4.0] - 2026-12-18

### Added

- Watch episodes across the full MEGU window or switch to fullscreen. Direct playback controls
  hide while watching. For embedded players, move the pointer to the top edge to show MEGU controls.
- During direct playback, press Space or K to pause, Left or Right to seek five seconds,
  M to mute, and F to toggle fullscreen. Escape leaves fullscreen before closing the player.

### Fixed

- Direct streams take priority over familiar embeds unless the stream host has recently failed.
  Source switching gives direct streams a short head start without waiting for every provider.
- Download pages open in the browser and no longer count as playable sources.
- Subtitles stay above the controls during direct playback. Keyboard focus returns to the app
  when the player closes.

## [0.3.4] - 2026-12-13

### Added

- Forge-based Windows Rust build and release pipeline with an explicit debuginfo workaround for the current Forge codegen backend.

### Fixed

- Migrated legacy Croutonflix databases from the correct Windows roaming application-data directory.
- Stabilized login modal and playback-request state transitions without render-time ref mutation.
- Added signed updater artifacts and documented the updater key configuration.

## [0.3.3] - 2026-12-09

### Added

- Multi-server episode service: requests now fall back from `anivexa.respire.my` to a public
  Anivexa mirror when the primary host is unreachable, times out, or returns an invalid response, and
  remember the working server for the rest of the session. Anikoto download-format links from
  mirrors are accepted and ranked as labelled download-page options behind playable streams.
- An "Open AnimePahe fallback" action in the episode-service error state, next to Retry.

### Fixed

- Episode-list auto-failover no longer skips users who previously picked a provider when the
  episode request itself fails, and Retry re-runs the fallback probe instead of being one-shot.
- Episode-service errors now name the servers that were tried instead of blaming the user's
  connection for every failure.

## [0.3.2] - 2026-12-09

### Security

- Updated the Tauri/Wry stack (Tauri 2.13, Wry 0.58) and raised `rust-version` to 1.92, moving
  `glib` 0.18.5 â†’ 0.22.11 in the Linux dependency graph (GHSA-wrw7-89jp-8q8g; `cookie` was already
  fixed to 0.18.3). `glib` is not part of the Windows build graph.
- Narrowed the main webview capabilities: removed the unused `opener:default` grant and limited
  notification and updater to the specific permissions the frontend calls.

### Changed

- Merged Dependabot updates #23â€“#25: `cookie` 0.18.3 security fix, `url` 2.5.9, and the npm-minor
  group; Dependabot no longer tries to bump `dtolnay/rust-toolchain`, whose ref is the pinned
  MSRV toolchain rather than an action release.
- Bumped GitHub Actions to v7 in CI/release workflows, stopped ignoring action major versions in
  Dependabot, pinned the Rust toolchain to 1.92 (`rust-toolchain.toml`), added CI concurrency
  cancellation and job timeouts.
- Corrected the Node `engines` range to what the locked build tools require and added `.nvmrc` (22).
- Updated the remaining in-range npm dependencies (hls.js, vite, lucide-react, oxlint,
  @tanstack/react-query).

## [0.3.1] - 2026-11-21

### Added

- Loopback HTTP stream proxy (`127.0.0.1` ephemeral port): HLS and direct MP4 streams now play over
  local HTTP with real `Range` requests, playlist rewriting, DNS-rebinding/Origin guards, connection
  and per-session concurrency limits, idle timeouts, and immediate cancellation on player close.
- Direct MP4/WebM playback inside the in-app player (ranked below HLS and above embeds), unblocking
  MP4-only providers.
- Official streaming links from AniList (`externalLinks` of type `STREAMING`) under "Where to watch".

### Changed

- Provider fallback now probes health-ranked candidates concurrently (up to 4 at once) with a 12s
  per-request timeout and prefers providers matching AniList's expected episode count over fast
  partial episode lists.
- Updated npm and Cargo minor dependencies (Dependabot PRs #14 and #15).

### Fixed

- Canonicalized stream hostnames in URL validation so trailing-dot hostnames cannot bypass DNS
  pinning.
- Preserved bounded `200` â†’ `206` byte-range slicing when a CDN ignores `Range` headers.
- Stale auto-fallback probes are aborted on selection change, empty player results are retryable,
  and `DirectHlsPlayer` rechecks disposal after awaiting the proxy URL.

## [0.2.0] - 2026-11-20

### Added

- Provider health scoring: tracks success and failure streaks per server and decays penalties after
  20 minutes so failed providers can be retried.
- Automatic failover: when a player fails, MEGU automatically tries the next ranked provider or
  fallback player without losing your place. Manual "Try next source" button available in the player.
- Safe CDN redirect handling: stream proxy now allows redirects within public HTTPS and validates
  CDN hosts referenced by playlists so HLS streams work reliably across CDN failovers.
- Embed hardening: WebView pop-ups are blocked, navigation is restricted to the initial provider
  domain or explicit human-verification hosts (Cloudflare, hCaptcha, reCAPTCHA, DDoS-Guard).
- Enhanced player health detection: probe distinguishes verification challenges, loading delays,
  and fatal errors so false failovers are avoided.

### Changed

- Direct HLS streams now rank above embeds. Direct MP4 support deferred pending ranged-read
  implementation (was limited to 16 MiB buffering).

### Fixed

- Embed navigation no longer uses registrable-domain matching, which was too broad (all `.co.uk`
  sites appeared same-site). Now uses strict subdomain-only checks.
- False-positive `dead` health detection no longer fires on pages titled "Episode 404" or on pre-roll
  videos; only confirmed error pages with short bodies trigger failover.
- Fallback provider probes are no longer cancelled by health updates that arrive mid-search.
- Sub/Dub cache no longer drops the other audio track when switching tracks on the same provider.

### Known limitations

- MP4 playback currently unavailable (deferred to next release pending ranged-read support).
- Fallback provider selection is automatic and silent; users cannot currently preview alternatives
  before switching.

## [0.1.2] - 2026-11-13

### Changed

- Updated frontend runtime dependencies and build tooling.

## [0.1.1] - 2026-11-05

### Added

- Update settings with automatic or manual checks, optional background downloads, and signed
  in-app installation for NSIS builds.
- Signed updater artifacts in the Windows release workflow.

### Fixed

- Restore the previous window fullscreen state when closing the episode player.

### Known limitations

- Existing 0.1.0 users need to install this version manually before they can use in-app updates.
- MSI installations must update manually from GitHub Releases.
- Installers are not Windows code-signed, so SmartScreen may show a warning.

## [0.1.0] - 2026-11-04

First public beta release.

### Added

- AniList catalogue browsing: trending, top rated, seasonal, popular, search and detail pages.
- Netflix-style dark interface with hero carousel, animated cards and shared-element detail
  transitions.
- AniList OAuth through a loopback redirect, with the token stored in Windows Credential Manager.
- Full list editor: status, episodes, score in the account's preferred format, advanced scores,
  rewatches, notes, privacy, custom lists, hide-from-status-lists, favourites and partial start and
  finish dates.
- Offline list snapshot per account, queued progress edits with automatic retry, and a sync review
  centre that compares local, base and remote values before overwriting anything.
- Continue Watching with per-account, per-provider playback positions, a resume prompt and 90%
  AniList progress updates that never lower existing progress.
- Direct HLS playback through hls.js and provider players in an isolated child webview, including
  nested-frame playback tracking.
- Weekly airing schedule with per-day navigation, local broadcast times and a clear note that
  airing does not guarantee streaming availability.
- Episode countdowns on list cards and optional Windows airing reminders.
- Discovery filters for genre, season, year and format, with pagination.
- Provider diagnostics explaining missing episodes, unavailable players, verification and
  untrackable playback.
- Bounded offline artwork cache for AniList covers and banners.
- NSIS installer with a **MEGU** Start menu entry, the MEGU icon for the setup and uninstaller, and
  an optional desktop shortcut; the installed binary is `MEGU.exe`, so it no longer appears as a
  stray `megu.exe`.
- Unit tests for list mutations, sync queues, playback tracking, provider parsing and artwork host
  validation.

### Known limitations

- Windows notifications require the app to be open, online and signed in.
- Streaming availability and playback tracking depend on third-party providers.
- Builds are unsigned, so Windows SmartScreen may warn on first launch.

[Unreleased]: ../../compare/v0.1.2...HEAD
[0.1.2]: ../../compare/v0.1.1...v0.1.2
[0.1.1]: ../../compare/v0.1.0...v0.1.1
[0.1.0]: ../../releases/tag/v0.1.0
