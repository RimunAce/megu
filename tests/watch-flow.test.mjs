import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const source = (await readFile('src/lib/watchFlow.ts', 'utf8')).replace(/^import .*;\r?\n/gm, '');
const js = stripTypeScriptTypes(source);
const { WatchFlow, isSameEpisodeNumber } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function probe(provider, numbers, { mediaId = 1, audio = 'sub' } = {}) {
  return {
    provider,
    mediaId,
    audio,
    episodes: numbers.map((number) => ({
      id: `watch/${provider}/${mediaId}/${audio}/${provider}-${number}`,
      number,
      title: `${provider} ${number}`,
    })),
  };
}

function option(provider, label, kind = 'hls') {
  return { url: `https://cdn.example/${provider}/${encodeURIComponent(label)}.m3u8`, label, kind };
}

function resolved(provider, number, options, { mediaId = 1, audio = 'sub' } = {}) {
  return {
    provider,
    episode: { id: `watch/${provider}/${mediaId}/${audio}/${provider}-${number}`, number, title: `${provider} ${number}` },
    options,
  };
}

function playback(overrides = {}) {
  return {
    mediaId: 1,
    title: 'Test Show',
    episodeId: 'watch/anikoto/1/sub/anikoto-1',
    episode: 1,
    provider: 'anikoto',
    audio: 'sub',
    server: 'Direct HLS',
    position: 0,
    duration: 0,
    updatedAt: 1,
    ...overrides,
  };
}

function makeFlow({
  scan,
  findSource,
  preferred = null,
  playbackRecords = [],
  health = [{ provider: 'anikoto', server_host: 'cdn.example', success_count: 1, failure_count: 0, consecutive_failures: 0, avg_ttff_ms: null, last_success_at: null, last_failure_at: null }],
  initialAudio = 'sub',
  mediaId = 1,
  getHealth,
  healthTimeoutMs,
} = {}) {
  const calls = { scans: [], sources: [], merges: [], health: 0, cleared: 0 };
  const flow = new WatchFlow({
    mediaId,
    title: 'Test Show',
    cover: 'https://img.example/cover.jpg',
    durationMinutes: 24,
    expectedEpisodes: 12,
    initialAudio,
    healthTimeoutMs,
    getViewerId: () => 5,
    getHealth: async () => {
      calls.health++;
      if (getHealth) return getHealth(calls.health);
      return health;
    },
    getPreferred: () => preferred,
    getPlayback: () => playbackRecords,
    isValidEpisodeLink: (id, provider, audio, episodeId) => {
      if (typeof episodeId !== 'string') return false;
      if (episodeId.startsWith(`watch/${provider}/${id}/${audio}/${provider}-`)) return true;
      return provider === 'anikoto' && new RegExp(`^download/${id}/[0-9]+/${audio}$`).test(episodeId);
    },
    scan: (params) => {
      calls.scans.push(params);
      return scan(params);
    },
    merge: (probes) => {
      calls.merges.push(probes);
      const byNumber = new Map();
      for (const entry of probes) {
        for (const episode of entry.episodes) {
          if (!byNumber.has(episode.number)) byNumber.set(episode.number, episode);
        }
      }
      return [...byNumber.values()].sort((a, b) => a.number - b.number);
    },
    findSource: (params) => {
      calls.sources.push(params);
      return findSource(params);
    },
    clearRequest: () => { calls.cleared++; },
  });
  return { flow, calls };
}

test('progressive scan merges episodes and starts the preferred provider without waiting for slowest probes', async () => {
  const scanGate = deferred();
  const findGate = deferred();
  let scanParams;
  const { flow, calls } = makeFlow({
    preferred: 'reanime',
    scan: (params) => {
      scanParams = params;
      params.onUpdate([probe('anikoto', [1, 2])]);
      return scanGate.promise;
    },
    findSource: () => findGate.promise,
  });
  flow.activate();
  await tick();
  assert.equal(calls.scans.length, 1);
  assert.equal(scanParams.mediaId, 1);
  assert.equal(scanParams.audio, 'sub');
  assert.equal(scanParams.expectedEpisodes, 12);
  assert.ok(Array.isArray(scanParams.health));
  assert.equal(scanParams.signal.aborted, false);
  assert.equal(calls.health, 1);
  let state = flow.getSnapshot();
  assert.equal(state.scanning, true);
  assert.equal(state.scanFinished, false);
  assert.deepEqual(state.episodes.map((episode) => episode.number), [1, 2]);
  assert.deepEqual(state.episodes.map((episode) => episode.id), [
    'watch/anikoto/1/sub/anikoto-1',
    'watch/anikoto/1/sub/anikoto-2',
  ]);
  assert.equal(calls.merges.length, 1);

  flow.watchEpisode(2);
  state = flow.getSnapshot();
  assert.equal(state.resolving, true);
  assert.equal(state.selectedNumber, 2);
  assert.equal(calls.sources.length, 1);
  const firstSource = calls.sources[0];
  assert.equal(firstSource.mediaId, 1);
  assert.equal(firstSource.episodeNumber, 2);
  assert.equal(firstSource.audio, 'sub');
  assert.equal(firstSource.preferredProvider, 'reanime');
  assert.deepEqual([...firstSource.excludeProviders], []);
  assert.deepEqual(firstSource.probes.map((entry) => entry.provider), ['anikoto']);

  scanParams.onUpdate([probe('anikoto', [1, 2]), probe('reanime', [2, 3])]);
  assert.deepEqual(flow.getSnapshot().episodes.map((episode) => episode.number), [1, 2, 3]);
  assert.equal(calls.sources.length, 1, 'later probes must not restart source selection');

  findGate.resolve(resolved('reanime', 2, [option('reanime', 'Direct HLS')]));
  await tick();
  state = flow.getSnapshot();
  assert.equal(state.resolving, false);
  assert.equal(state.activeProvider, 'reanime');
  assert.equal(state.playing.record.provider, 'reanime');
  assert.equal(state.playing.record.episodeId, 'watch/reanime/1/sub/reanime-2');
  assert.equal(state.playing.record.episode, 2);
  assert.equal(state.playing.record.audio, 'sub');
  assert.equal(state.playing.option.url, option('reanime', 'Direct HLS').url);
  assert.equal(state.playing.record.server, 'Direct HLS');
  assert.equal(state.playing.resume, 0);
  const playingBefore = state.playing;

  scanParams.onUpdate([probe('anikoto', [1, 2]), probe('reanime', [2, 3]), probe('mkissa', [4])]);
  state = flow.getSnapshot();
  assert.deepEqual(state.episodes.map((episode) => episode.number), [1, 2, 3, 4]);
  assert.equal(state.playing, playingBefore, 'later probes must not interrupt playback');
  assert.equal(calls.sources.length, 1);

  scanGate.resolve([probe('anikoto', [1, 2]), probe('reanime', [2, 3]), probe('mkissa', [4])]);
  await tick();
  state = flow.getSnapshot();
  assert.equal(state.scanFinished, true);
  assert.equal(state.scanning, false);
  assert.equal(state.playing, playingBefore);
  assert.equal(calls.scans.length, 1);
});

test('episode and audio changes cancel in-flight work and ignore stale results', async () => {
  const scanCalls = [];
  const sourceCalls = [];
  const { flow, calls } = makeFlow({
    scan: (params) => {
      const gate = deferred();
      scanCalls.push({ params, gate });
      params.onUpdate([probe('anikoto', [1, 2], { audio: params.audio })]);
      return gate.promise;
    },
    findSource: (params) => {
      const gate = deferred();
      sourceCalls.push({ params, gate });
      return gate.promise;
    },
  });
  flow.activate();
  await tick();
  flow.watchEpisode(1);
  assert.equal(calls.sources.length, 1);
  flow.watchEpisode(1);
  assert.equal(calls.sources.length, 1, 'clicking the resolving episode again must not duplicate the request');
  flow.watchEpisode(2);
  assert.equal(calls.sources.length, 2);
  assert.equal(sourceCalls[0].params.signal.aborted, true, 'changing episode aborts the previous selection');
  assert.equal(flow.getSnapshot().selectedNumber, 2);

  sourceCalls[0].gate.resolve(resolved('anikoto', 1, [option('anikoto', 'Stale')]));
  await tick();
  assert.equal(flow.getSnapshot().resolving, true, 'stale selection result is ignored');
  assert.equal(flow.getSnapshot().playing, null);

  sourceCalls[1].gate.resolve(resolved('anikoto', 2, [option('anikoto', 'Fresh')]));
  await tick();
  assert.equal(flow.getSnapshot().playing.record.episode, 2);
  assert.equal(flow.getSnapshot().playing.option.label, 'Fresh');

  flow.setAudio('dub');
  let state = flow.getSnapshot();
  assert.equal(state.audio, 'dub');
  assert.equal(state.playing, null);
  assert.equal(state.selectedNumber, null);
  assert.deepEqual(state.episodes.map((episode) => episode.number), [1, 2]);
  assert.ok(state.episodes.every((episode) => episode.id.includes('/dub/')), 'new audio scan replaces the old episode list');
  assert.equal(scanCalls[0].params.signal.aborted, true);
  assert.equal(calls.scans.length, 2);
  assert.equal(calls.scans[1].audio, 'dub');

  flow.watchEpisode(1);
  assert.equal(calls.sources.length, 3);
  assert.equal(calls.sources[2].audio, 'dub');
  flow.setAudio('sub');
  assert.equal(calls.sources[2].signal.aborted, true);
  assert.equal(calls.scans[1].signal.aborted, true);
  assert.equal(calls.scans.length, 3);
  assert.equal(calls.scans[2].audio, 'sub');

  scanCalls[1].params.onUpdate([probe('anikoto', [9], { audio: 'dub' })]);
  assert.deepEqual(flow.getSnapshot().episodes.map((episode) => episode.number), [1, 2], 'updates from an aborted scan are ignored');
  assert.ok(flow.getSnapshot().episodes.every((episode) => episode.id.includes('/sub/')));
  sourceCalls[2].gate.resolve(resolved('anikoto', 1, [option('anikoto', 'Stale dub')], { audio: 'dub' }));
  await tick();
  assert.equal(flow.getSnapshot().playing, null);
  assert.equal(flow.getSnapshot().audio, 'sub');
});

test('scan empty state and all-failed source selection both recover through explicit retry', async () => {
  let scanAttempt = 0;
  let sourceAttempt = 0;
  const { flow, calls } = makeFlow({
    preferred: 'reanime',
    scan: async (params) => {
      scanAttempt++;
      if (scanAttempt === 1) return [];
      params.onUpdate([probe('reanime', [1])]);
      return [probe('reanime', [1])];
    },
    findSource: async () => {
      sourceAttempt++;
      return sourceAttempt === 1 ? null : resolved('reanime', 1, [option('reanime', 'Direct HLS')]);
    },
  });
  flow.activate();
  await tick();
  assert.equal(flow.getSnapshot().scanFinished, true);
  assert.equal(flow.getSnapshot().episodes.length, 0);
  assert.match(flow.getSnapshot().sourceError ?? '', /^$/);

  flow.retryScan();
  flow.retryScan();
  await tick();
  assert.equal(calls.scans.length, 2, 'a scan already in flight is not duplicated by a double retry');
  assert.deepEqual(flow.getSnapshot().episodes.map((episode) => episode.number), [1]);
  assert.equal(flow.getSnapshot().scanFinished, true);

  flow.watchEpisode(1);
  await tick();
  assert.equal(calls.sources.length, 1);
  assert.equal(calls.sources[0].preferredProvider, 'reanime');
  assert.equal(flow.getSnapshot().playing, null);
  assert.equal(flow.getSnapshot().resolving, false);
  assert.match(flow.getSnapshot().sourceError, /No working source was found for Episode 1/);

  flow.retrySelection();
  await tick();
  assert.equal(calls.sources.length, 2);
  assert.equal(calls.sources[1].preferredProvider, 'reanime');
  assert.equal(flow.getSnapshot().sourceError, null);
  assert.equal(flow.getSnapshot().playing.record.provider, 'reanime');
  assert.equal(flow.getSnapshot().playing.option.label, 'Direct HLS');
});

test('failover tries another player on the same provider before ranked providers, then allows manual retry', async () => {
  const sourceGates = [];
  const { flow, calls } = makeFlow({
    preferred: 'anikoto',
    scan: async (params) => {
      params.onUpdate([probe('anikoto', [2]), probe('reanime', [2])]);
      return [probe('anikoto', [2]), probe('reanime', [2])];
    },
    findSource: (params) => {
      if (calls.sources.length === 1) return Promise.resolve(resolved('anikoto', 2, [option('anikoto', 'Player A'), option('anikoto', 'Player B', 'embed')]));
      const gate = deferred();
      sourceGates.push({ params, gate });
      return gate.promise;
    },
  });
  flow.activate();
  await tick();
  flow.watchEpisode(2);
  await tick();
  assert.equal(flow.getSnapshot().playing.record.provider, 'anikoto');
  assert.equal(flow.getSnapshot().playing.option.label, 'Player A');

  flow.handleTryNextSource('decode failed', 42, true);
  let state = flow.getSnapshot();
  assert.equal(state.playing.option.label, 'Player B');
  assert.equal(state.playing.record.server, 'Player B');
  assert.equal(state.playing.record.position, 42);
  assert.equal(state.playing.resume, 42);
  assert.match(state.failoverMessage, /Switched to anikoto · Player B/);
  assert.equal(calls.sources.length, 1, 'same-provider alternative does not query other providers');

  flow.handleTryNextSource('embed dead', 55, true);
  state = flow.getSnapshot();
  assert.equal(state.switchingSource, true);
  await tick();
  assert.equal(calls.sources.length, 2);
  const firstFailover = sourceGates[0].params;
  assert.equal(firstFailover.episodeNumber, 2);
  assert.equal(firstFailover.audio, 'sub');
  assert.deepEqual([...firstFailover.excludeProviders], ['anikoto']);
  assert.equal(firstFailover.preferredProvider, undefined);
  assert.deepEqual(firstFailover.probes.map((entry) => entry.provider), ['anikoto', 'reanime']);
  assert.ok(calls.health >= 2, 'failover refreshes provider health');
  flow.handleTryNextSource('ignored duplicate', 55, true);
  assert.equal(calls.sources.length, 2, 'a failover already in flight is not duplicated');

  sourceGates[0].gate.resolve(resolved('reanime', 2, [option('reanime', 'Direct HLS')]));
  await tick();
  state = flow.getSnapshot();
  assert.equal(state.switchingSource, false);
  assert.equal(state.playing.record.provider, 'reanime');
  assert.equal(state.playing.record.episodeId, 'watch/reanime/1/sub/reanime-2');
  assert.equal(state.playing.option.label, 'Direct HLS');
  assert.equal(state.playing.record.server, 'Direct HLS');
  assert.equal(state.playing.record.position, 55);
  assert.equal(state.playing.resume, 55);
  assert.equal(state.activeProvider, 'reanime');
  assert.match(state.failoverMessage, /Switched provider to reanime/);

  flow.handleTryNextSource('all dead', 60, true);
  await tick();
  assert.equal(calls.sources.length, 3);
  assert.deepEqual([...sourceGates[1].params.excludeProviders].sort(), ['anikoto', 'reanime']);
  sourceGates[1].gate.resolve(null);
  await tick();
  state = flow.getSnapshot();
  assert.equal(state.switchingSource, false);
  assert.match(state.failoverMessage, /No other working provider was found/);
  assert.equal(state.playing.record.provider, 'reanime', 'player stays open so the user can retry or open in browser');

  flow.handleTryNextSource('retry manually', 61, false);
  await tick();
  assert.equal(calls.sources.length, 4);
  assert.deepEqual([...sourceGates[2].params.excludeProviders], ['reanime'], 'manual retry allows previously failed providers to be checked again');
  sourceGates[2].gate.resolve(resolved('anikoto', 2, [option('anikoto', 'Player C')]));
  await tick();
  state = flow.getSnapshot();
  assert.equal(state.playing.record.provider, 'anikoto');
  assert.equal(state.playing.record.episodeId, 'watch/anikoto/1/sub/anikoto-2');
  assert.equal(state.playing.option.label, 'Player C');
  assert.equal(state.playing.record.position, 61);
});

test('continue-watching request resumes the saved provider and player, then falls back with a notice', async () => {
  const request = playback({ episode: 3, episodeId: 'watch/anikoto/1/sub/anikoto-3', provider: 'anikoto', server: 'Direct HLS', position: 600, duration: 1400 });
  const { flow, calls } = makeFlow({
    preferred: 'reanime',
    initialAudio: 'sub',
    scan: async (params) => {
      params.onUpdate([probe('anikoto', [3])]);
      return [probe('anikoto', [3])];
    },
    findSource: async () => {
      if (calls.sources.length === 1) return resolved('anikoto', 3, [option('anikoto', 'Direct HLS'), option('anikoto', 'Backup')]);
      return resolved('reanime', 3, [option('reanime', 'Direct HLS')]);
    },
  });
  flow.activate();
  flow.queueRequest(request);
  assert.equal(calls.sources.length, 1, 'resume request starts without waiting for the scan');
  assert.equal(calls.sources[0].preferredProvider, 'anikoto', 'resume request prefers the saved provider');
  assert.equal(calls.sources[0].episodeNumber, 3);
  assert.equal(calls.sources[0].probes[0].provider, 'anikoto');
  assert.equal(calls.sources[0].probes[0].mediaId, 1);
  assert.equal(calls.sources[0].probes[0].audio, 'sub');
  assert.equal(calls.sources[0].probes[0].episodes[0].id, 'watch/anikoto/1/sub/anikoto-3');
  assert.equal(calls.sources[0].probes[0].episodes[0].number, 3);
  assert.equal(calls.cleared, 1);
  flow.queueRequest(request);
  assert.equal(calls.sources.length, 1, 'the same playback request is consumed once');
  assert.equal(calls.cleared, 1);
  await tick();
  let state = flow.getSnapshot();
  assert.equal(state.playing, null, 'saved progress asks before resuming');
  assert.equal(state.prompt.record.provider, 'anikoto');
  assert.equal(state.prompt.record.episodeId, 'watch/anikoto/1/sub/anikoto-3');
  assert.equal(state.prompt.record.server, 'Direct HLS');
  assert.equal(state.prompt.record.position, 600);
  assert.equal(state.prompt.option.label, 'Direct HLS');
  assert.equal(state.notice, null);

  flow.confirmResume(true);
  state = flow.getSnapshot();
  assert.equal(state.prompt, null);
  assert.equal(state.playing.resume, 600);
  assert.equal(state.playing.record.provider, 'anikoto');
  assert.equal(state.playing.record.episodeId, 'watch/anikoto/1/sub/anikoto-3');
  assert.equal(state.playing.record.position, 600);
  assert.equal(state.playing.record.expectedDuration, 24 * 60);

  const fallbackRequest = playback({ episode: 3, episodeId: 'watch/anikoto/1/sub/anikoto-3', provider: 'anikoto', server: 'Old Server', position: 300, duration: 1400 });
  const fallback = makeFlow({
    preferred: 'reanime',
    initialAudio: 'sub',
    scan: async (params) => {
      params.onUpdate([probe('reanime', [3])]);
      return [probe('reanime', [3])];
    },
    findSource: async () => resolved('reanime', 3, [option('reanime', 'Direct HLS')]),
  });
  fallback.flow.activate();
  fallback.flow.queueRequest(fallbackRequest);
  await tick();
  await tick();
  state = fallback.flow.getSnapshot();
  assert.equal(state.prompt.record.provider, 'reanime');
  assert.equal(state.prompt.record.episodeId, 'watch/reanime/1/sub/reanime-3');
  assert.equal(state.prompt.record.server, 'Direct HLS');
  assert.equal(state.prompt.record.position, 300);
  assert.match(state.notice, /Previous source anikoto · Old Server is unavailable; using reanime · Direct HLS\./);
  fallback.flow.confirmResume(false);
  assert.equal(fallback.flow.getSnapshot().playing.resume, 0);
  assert.equal(fallback.flow.getSnapshot().playing.record.provider, 'reanime');
});

test('a playback request for an unavailable episode clears the request and reports the failure', async () => {
  const request = playback({ episode: 5, episodeId: 'watch/anikoto/1/sub/anikoto-5', provider: 'anikoto', position: 120, duration: 1400 });
  let scanAttempt = 0;
  const { flow, calls } = makeFlow({
    scan: async () => {
      scanAttempt++;
      return [];
    },
    findSource: async () => null,
  });
  flow.activate();
  flow.queueRequest(request);
  assert.equal(calls.sources.length, 1, 'validated saved episode is tried directly even when the scan is empty');
  assert.equal(calls.cleared, 1);
  await tick();
  let state = flow.getSnapshot();
  assert.equal(state.selectedNumber, 5);
  assert.equal(state.resolving, false);
  assert.equal(state.playing, null);
  assert.equal(state.sourceError, 'No working source was found for Episode 5.');
  await tick();
  assert.equal(scanAttempt, 1);
  assert.equal(calls.scans.length, 1);

  flow.retryScan();
  await tick();
  assert.equal(scanAttempt, 2);
  assert.equal(calls.scans.length, 2);
  state = flow.getSnapshot();
  assert.equal(state.scanFinished, true);
  assert.equal(state.episodes.length, 0);
  assert.equal(state.selectedNumber, null, 'stale selection is cleared when a new scan starts');
  assert.equal(state.sourceError, null, 'stale error is cleared when a new scan starts');
});

test('invalid saved resume links wait for the scan, and a retry scan clears stale errors and selection', async () => {
  const request = playback({ episode: 5, episodeId: 'watch/reanime/1/sub/anikoto-5', provider: 'anikoto', position: 120, duration: 1400 });
  let scanAttempt = 0;
  const { flow, calls } = makeFlow({
    scan: async (params) => {
      scanAttempt++;
      if (scanAttempt === 1) return [];
      const probes = [probe('anikoto', [5])];
      params.onUpdate(probes);
      return probes;
    },
    findSource: async () => resolved('anikoto', 5, [option('anikoto', 'Direct HLS')]),
  });
  flow.activate();
  flow.queueRequest(request);
  await tick();
  await tick();
  let state = flow.getSnapshot();
  assert.equal(calls.sources.length, 0, 'invalid saved episode links are not passed as probes');
  assert.equal(calls.cleared, 1);
  assert.equal(state.selectedNumber, 5);
  assert.equal(state.sourceError, 'Episode 5 is not available in sub.');

  flow.retryScan();
  await tick();
  state = flow.getSnapshot();
  assert.equal(calls.scans.length, 2);
  assert.equal(state.scanFinished, true);
  assert.deepEqual(state.episodes.map((episode) => episode.number), [5]);
  assert.equal(state.sourceError, null, 'stale error is cleared when a new scan starts');
  assert.equal(state.selectedNumber, null, 'stale selection is cleared when a new scan starts');
  assert.equal(state.playing, null);
});

test('retry after a failed validated resume reuses the saved probe even when the scan is empty', async () => {
  const request = playback({ episode: 5, episodeId: 'watch/anikoto/1/sub/anikoto-5', provider: 'anikoto', server: 'Direct HLS', position: 120, duration: 1400 });
  let sourceAttempt = 0;
  const { flow, calls } = makeFlow({
    scan: async () => [],
    findSource: async () => {
      sourceAttempt++;
      return sourceAttempt === 1 ? null : resolved('anikoto', 5, [option('anikoto', 'Direct HLS')]);
    },
  });
  flow.activate();
  flow.queueRequest(request);
  await tick();
  await tick();
  assert.equal(calls.sources.length, 1);
  assert.equal(calls.scans.length, 1);
  assert.equal(flow.getSnapshot().sourceError, 'No working source was found for Episode 5.');
  flow.retry();
  assert.equal(calls.sources.length, 2, 'retry reruns the saved resume instead of only rescanning');
  assert.equal(calls.sources[1].probes[0].episodes[0].id, 'watch/anikoto/1/sub/anikoto-5');
  assert.equal(calls.sources[1].preferredProvider, 'anikoto');
  await tick();
  assert.equal(flow.getSnapshot().sourceError, null);
  assert.equal(flow.getSnapshot().prompt.record.episode, 5);
  assert.equal(flow.getSnapshot().prompt.record.position, 120);
});

test('validated resume request starts without waiting for health or scan and keeps follow-up episodes', async () => {
  const healthGate = deferred();
  const scanGate = deferred();
  const findGate = deferred();
  const request = playback({ episode: 3, episodeId: 'watch/anikoto/1/sub/anikoto-3', provider: 'anikoto', server: 'Direct HLS', position: 600, duration: 1400 });
  const { flow, calls } = makeFlow({
    preferred: 'reanime',
    healthTimeoutMs: 25,
    getHealth: () => healthGate.promise,
    scan: () => scanGate.promise,
    findSource: (params) => calls.sources.length === 1
      ? findGate.promise
      : Promise.resolve(resolved('anikoto', params.episodeNumber, [option('anikoto', 'Direct HLS')])),
  });
  flow.activate();
  flow.queueRequest(request);
  assert.equal(calls.sources.length, 1, 'request resolves immediately without health or scan');
  assert.equal(calls.sources[0].preferredProvider, 'anikoto');
  assert.equal(calls.sources[0].probes[0].episodes[0].id, 'watch/anikoto/1/sub/anikoto-3');
  flow.queueRequest(request);
  assert.equal(calls.sources.length, 1, 'duplicate StrictMode request is ignored');
  assert.equal(calls.cleared, 1);
  findGate.resolve(resolved('anikoto', 3, [option('anikoto', 'Direct HLS')]));
  await tick();
  assert.equal(flow.getSnapshot().prompt.record.episode, 3);
  assert.equal(flow.getSnapshot().prompt.record.position, 600);

  healthGate.resolve([{ provider: 'anikoto' }]);
  await tick();
  assert.equal(calls.scans.length, 1);
  scanGate.resolve([probe('anikoto', [3, 4])]);
  await tick();
  let state = flow.getSnapshot();
  assert.equal(state.scanFinished, true);
  assert.deepEqual(state.episodes.map((episode) => episode.number), [3, 4]);
  assert.equal(state.prompt.record.episode, 3, 'scan completion does not disturb the resume prompt');
  flow.confirmResume(true);
  flow.closePlayer();
  flow.watchEpisode(4);
  await tick();
  assert.equal(calls.sources.length, 2);
  assert.equal(calls.sources[1].episodeNumber, 4);
  assert.equal(calls.sources[1].preferredProvider, 'reanime');
  assert.equal(flow.getSnapshot().playing.record.episode, 4);
});

test('cancelling the resume prompt cleanly deselects the episode', async () => {
  const request = playback({ episode: 1, episodeId: 'watch/anikoto/1/sub/anikoto-1', provider: 'anikoto', server: 'Direct HLS', position: 600, duration: 1400 });
  const { flow } = makeFlow({
    scan: async () => [],
    findSource: async () => resolved('anikoto', 1, [option('anikoto', 'Direct HLS')]),
  });
  flow.activate();
  flow.queueRequest(request);
  await tick();
  assert.equal(flow.getSnapshot().prompt.record.episode, 1);
  flow.cancelPrompt();
  const state = flow.getSnapshot();
  assert.equal(state.prompt, null);
  assert.equal(state.selectedNumber, null);
  assert.equal(state.sourceError, null);
  assert.equal(state.activeProvider, null);
  assert.equal(state.downloads.length, 0);
  assert.equal(state.playing, null);
});

test('download-only fallback exposes sanitized download links as secondary and clears them on retry', async () => {
  const { flow, calls } = makeFlow({
    scan: async (params) => {
      params.onUpdate([probe('anikoto', [1])]);
      return [probe('anikoto', [1])];
    },
    findSource: async (params) => {
      if (calls.sources.length === 1) {
        params.onDownloads?.([
          { url: 'https://dl.example/page', label: 'Download page', kind: 'download' },
          { url: 'http://insecure.example/page', label: 'Insecure', kind: 'download' },
          { url: 'https://cdn.example/video.m3u8', label: 'Not a download', kind: 'hls' },
          { url: 'https://dl.example/page', label: 'Duplicate', kind: 'download' },
          { url: 'https://user:pass@dl.example/private', label: 'Credentials', kind: 'download' },
        ]);
        return null;
      }
      return resolved('anikoto', 1, [option('anikoto', 'Direct HLS'), option('anikoto', 'Download page', 'download')]);
    },
  });
  flow.activate();
  await tick();
  flow.watchEpisode(1);
  await tick();
  let state = flow.getSnapshot();
  assert.equal(state.playing, null);
  assert.equal(state.sourceError, 'No working source was found for Episode 1.');
  assert.deepEqual(state.downloads.map((item) => ({ url: item.url, label: item.label, kind: item.kind })), [
    { url: 'https://dl.example/page', label: 'Download page', kind: 'download' },
  ]);
  flow.retrySelection();
  await tick();
  state = flow.getSnapshot();
  assert.equal(state.downloads.length, 0);
  assert.equal(state.playing.record.provider, 'anikoto');
  assert.deepEqual(state.playing.options.map((item) => item.kind), ['hls'], 'download options never reach the player');
});

test('a hanging health request cannot block scan or failover', async () => {
  const { flow, calls } = makeFlow({
    healthTimeoutMs: 15,
    getHealth: () => new Promise(() => {}),
    scan: async (params) => {
      params.onUpdate([probe('anikoto', [1])]);
      return [probe('anikoto', [1])];
    },
    findSource: async () => calls.sources.length === 1
      ? resolved('anikoto', 1, [option('anikoto', 'Player A')])
      : resolved('reanime', 1, [option('reanime', 'Direct HLS')]),
  });
  flow.activate();
  assert.equal(calls.scans.length, 1, 'scan starts without waiting for health');
  await new Promise((resolve) => setTimeout(resolve, 35));
  flow.watchEpisode(1);
  await tick();
  assert.equal(flow.getSnapshot().playing.record.provider, 'anikoto');
  flow.handleTryNextSource('dead', 10, true);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(calls.sources.length, 2, 'failover does not hang on health');
  assert.equal(flow.getSnapshot().playing.record.provider, 'reanime');
});

test('failover can retry a preferred provider that lost the initial race', async () => {
  const { flow, calls } = makeFlow({
    preferred: 'reanime',
    scan: async (params) => {
      params.onUpdate([probe('anikoto', [1]), probe('reanime', [1])]);
      return [probe('anikoto', [1]), probe('reanime', [1])];
    },
    findSource: async () => calls.sources.length === 1
      ? resolved('anikoto', 1, [option('anikoto', 'Player A')])
      : resolved('reanime', 1, [option('reanime', 'Direct HLS')]),
  });
  flow.activate();
  await tick();
  flow.watchEpisode(1);
  await tick();
  assert.equal(flow.getSnapshot().playing.record.provider, 'anikoto');
  flow.handleTryNextSource('dead', 20, true);
  await tick();
  assert.equal(calls.sources.length, 2);
  assert.deepEqual([...calls.sources[1].excludeProviders], ['anikoto'], 'preferred provider is not permanently excluded after falling back');
  assert.equal(flow.getSnapshot().playing.record.provider, 'reanime');
});

test('clicking an episode while an invalid resume request is waiting cancels the pending request', async () => {
  const scanGate = deferred();
  const request = playback({ episode: 5, episodeId: 'watch/reanime/1/sub/anikoto-5', provider: 'anikoto', position: 120, duration: 1400 });
  const { flow, calls } = makeFlow({
    scan: (params) => {
      params.onUpdate([probe('anikoto', [1])]);
      return scanGate.promise;
    },
    findSource: async (params) => resolved('anikoto', params.episodeNumber, [option('anikoto', 'Direct HLS')]),
  });
  flow.activate();
  await tick();
  flow.queueRequest(request);
  assert.equal(calls.sources.length, 0, 'invalid saved link request waits for its episode to appear');
  flow.watchEpisode(1);
  await tick();
  assert.equal(calls.cleared, 1);
  assert.equal(calls.sources.length, 1);
  assert.equal(calls.sources[0].episodeNumber, 1);
  assert.equal(flow.getSnapshot().playing.record.episode, 1);

  scanGate.resolve([probe('anikoto', [1, 5])]);
  await tick();
  assert.equal(calls.sources.length, 1, 'the cancelled request must not hijack playback later');
  assert.equal(calls.cleared, 1);
  assert.equal(flow.getSnapshot().playing.record.episode, 1);
});

test('closing the player aborts failover and a late fallback result cannot reopen playback', async () => {
  const gates = [];
  const { flow, calls } = makeFlow({
    scan: async (params) => {
      params.onUpdate([probe('anikoto', [1]), probe('reanime', [1])]);
      return [probe('anikoto', [1]), probe('reanime', [1])];
    },
    findSource: (params) => {
      if (calls.sources.length === 1) return Promise.resolve(resolved('anikoto', 1, [option('anikoto', 'Player A'), option('anikoto', 'Player B')]));
      const gate = deferred();
      gates.push({ params, gate });
      return gate.promise;
    },
  });
  flow.activate();
  await tick();
  flow.watchEpisode(1);
  await tick();
  flow.handleSelectOptionInPlayer(option('anikoto', 'Player B'), 30);
  let state = flow.getSnapshot();
  assert.equal(state.playing.option.label, 'Player B');
  assert.equal(state.playing.record.server, 'Player B');
  assert.equal(state.playing.resume, 30);
  assert.equal(state.playing.record.position, 30);
  assert.match(state.failoverMessage, /Switched to Player B/);
  flow.clearFailoverMessage();
  assert.equal(flow.getSnapshot().failoverMessage, null);

  flow.handleTryNextSource('Player B failed', 45, true);
  await tick();
  assert.equal(calls.sources.length, 2);
  const pending = gates[0];
  assert.equal(flow.getSnapshot().switchingSource, true);
  flow.closePlayer();
  state = flow.getSnapshot();
  assert.equal(state.playing, null);
  assert.equal(state.switchingSource, false);
  assert.equal(pending.params.signal.aborted, true);
  pending.gate.resolve(resolved('reanime', 1, [option('reanime', 'Direct HLS')]));
  await tick();
  state = flow.getSnapshot();
  assert.equal(state.playing, null);
  assert.equal(state.failoverMessage, null);
});

test('activation survives a strict-mode deactivate before health resolves without duplicate scans', async () => {
  const healthGate = deferred();
  const { flow, calls } = makeFlow({
    getHealth: () => healthGate.promise,
    scan: async (params) => {
      params.onUpdate([probe('anikoto', [1])]);
      return [probe('anikoto', [1])];
    },
    findSource: async () => resolved('anikoto', 1, [option('anikoto', 'Direct HLS')]),
  });
  flow.activate();
  flow.deactivate();
  flow.activate();
  healthGate.resolve([{ provider: 'anikoto' }]);
  await tick();
  await tick();
  assert.equal(calls.health, 1);
  assert.equal(calls.scans.length, 1);
  assert.equal(flow.getSnapshot().scanFinished, true);
  assert.deepEqual(flow.getSnapshot().episodes.map((episode) => episode.number), [1]);
});

test('strict-mode activate, deactivate, activate keeps a validated resume request alive without duplicating it', async () => {
  const findGate = deferred();
  const request = playback({ episode: 3, episodeId: 'watch/anikoto/1/sub/anikoto-3', provider: 'anikoto', server: 'Direct HLS', position: 600, duration: 1400 });
  const { flow, calls } = makeFlow({
    scan: async () => [],
    findSource: () => findGate.promise,
  });
  flow.activate();
  flow.queueRequest(request);
  assert.equal(calls.sources.length, 1);
  flow.deactivate();
  flow.activate();
  assert.equal(calls.sources.length, 1, 'strict-mode reactivation does not start a second request');
  assert.equal(calls.sources[0].signal.aborted, false, 'strict-mode cleanup does not abort the pending request');
  assert.equal(calls.cleared, 1);
  findGate.resolve(resolved('anikoto', 3, [option('anikoto', 'Direct HLS')]));
  await tick();
  assert.equal(flow.getSnapshot().prompt.record.episode, 3);
  assert.equal(flow.getSnapshot().prompt.record.position, 600);
});

test('episode number matching uses the resolver tolerance', () => {
  assert.equal(isSameEpisodeNumber(2, 2.0005), true);
  assert.equal(isSameEpisodeNumber(2, 2.01), false);
});
