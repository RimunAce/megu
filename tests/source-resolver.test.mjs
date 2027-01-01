import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const realAnivexaSource = await readFile('src/lib/anivexa.ts', 'utf8');
const realAnivexa = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(realAnivexaSource)).toString('base64')}`);
globalThis.__testRealAnivexa = realAnivexa;
const raw = `${(await readFile('src/lib/sourceResolver.ts', 'utf8'))
  .replace(/^import .*;\r?\n/gm, '')}
const isValidEpisodeLink = globalThis.__testRealAnivexa.isValidEpisodeLink;
`;
const preamble = `
const PROVIDERS = ['anikoto', 'reanime', 'anipm', 'animegg'];
async function getEpisodes(mediaId, provider) {
  if (provider === 'animegg') return { episodes: { sub: [{ id: 'watch/animegg/1/sub/animegg-1', number: 1, title: 'Ep 1' }] } };
  throw new Error('Provider unavailable');
}
async function getStreams(mediaId, provider, audio, episode) {
  if (provider === 'animegg') return [{ type: 'hls', url: 'https://cdn.example/master.m3u8' }];
  throw new Error('Stream unavailable');
}
function embedOptions(streams) {
  return streams.map((s) => ({ url: s.url, label: 'Direct HLS', kind: 'hls' }));
}
function rankPlayerOptions(provider, options, health) {
  return options;
}
function rankProviders(providers, health) {
  return providers;
}
`;
const js = stripTypeScriptTypes(`${preamble}\n${raw}`);
const { findFallbackProviderSources } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

test('fallback probe resolves the next provider', async () => {
  const result = await findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: ['anikoto'],
    health: [],
    maxAttempts: 4,
  });
  assert.ok(result, 'probe should find a fallback provider');
  assert.equal(result.provider, 'animegg');
  assert.equal(result.options.length, 1);
});

test('a stalled provider does not block fallback to a later provider', async () => {
  const preamble2 = `
const PROVIDERS = ['anikoto', 'reanime'];
async function getEpisodes(mediaId, provider, signal) {
  if (provider === 'anikoto') return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
  if (provider === 'reanime') return { episodes: { sub: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Ep 1' }] } };
  throw new Error('Provider unavailable');
}
async function getStreams(mediaId, provider, audio, episode) {
  if (provider === 'reanime') return [{ type: 'hls', url: 'https://cdn.example/master.m3u8' }];
  throw new Error('Stream unavailable');
}
function embedOptions(streams) {
  return streams.map((s) => ({ url: s.url, label: 'Direct HLS', kind: 'hls' }));
}
function rankPlayerOptions(provider, options, health) {
  return options;
}
function rankProviders(providers, health) {
  return providers;
}
`;
  const js2 = stripTypeScriptTypes(`${preamble2}\n${raw}`);
  const mod = await import(`data:text/javascript;base64,${Buffer.from(js2).toString('base64')}`);
  const result = await Promise.race([
    mod.findFallbackProviderSources({ mediaId: 1, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [] }),
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('fallback probe hung on the stalled provider')), 5000)),
  ]);
  assert.equal(result.provider, 'reanime');
});

test('prefers full episode coverage over a fast partial episode list when expectedEpisodes is known', async () => {
  const preamble3 = `
const PROVIDERS = ['partial', 'complete'];
async function getEpisodes(mediaId, provider) {
  if (provider === 'partial') {
    return { episodes: { sub: [{ id: 'p-1', number: 1, title: 'Ep 1' }, { id: 'p-2', number: 2, title: 'Ep 2' }] } };
  }
  if (provider === 'complete') {
    await new Promise((r) => setTimeout(r, 25));
    return { episodes: { sub: Array.from({ length: 10 }, (_, i) => ({ id: 'c-' + (i + 1), number: i + 1, title: 'Ep ' + (i + 1) })) } };
  }
  throw new Error('Provider unavailable');
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_p, options) { return options; }
function rankProviders(providers) { return providers; }
`;
  const js3 = stripTypeScriptTypes(`${preamble3}\n${raw}`);
  const mod = await import(`data:text/javascript;base64,${Buffer.from(js3).toString('base64')}`);
  const result = await mod.findAvailableProviderForEpisodes({
    mediaId: 195539,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    expectedEpisodes: 10,
  });
  assert.ok(result);
  assert.equal(result.provider, 'complete');
  assert.equal(result.episodes.length, 10);
});

test('fallback does not stop at a fast embed when a later provider has a direct file', async () => {
  const preambleDirect = `
const PROVIDERS = ['anikoto', 'reanime'];
async function getEpisodes(mediaId, provider) {
  if (provider === 'anikoto') return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Ep 1' }] } };
  await new Promise((resolve) => setTimeout(resolve, 40));
  return { episodes: { sub: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Ep 1' }] } };
}
async function getStreams(mediaId, provider) {
  if (provider === 'anikoto') return [{ type: 'embed', url: 'https://embed.example/e/1' }];
  return [{ type: 'hls', url: 'https://cdn.example/master.m3u8' }];
}
function embedOptions(streams) {
  return streams.map((s) => ({ url: s.url, label: s.type, kind: s.type === 'hls' ? 'hls' : 'embed' }));
}
function rankPlayerOptions(provider, options) { return options; }
function rankProviders(providers) { return providers; }
`;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(preambleDirect + '\n' + raw)).toString('base64')}`);
  const result = await mod.findFallbackProviderSources({ mediaId: 1, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [] });
  assert.equal(result.provider, 'reanime');
  assert.equal(result.options[0].kind, 'hls');
});

test('fallback still uses an embed when no provider has a direct file', async () => {
  const preambleEmbed = `
const PROVIDERS = ['anikoto'];
async function getEpisodes() {
  return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Ep 1' }] } };
}
async function getStreams() {
  return [{ type: 'embed', url: 'https://embed.example/e/1' }];
}
function embedOptions(streams) {
  return streams.map((s) => ({ url: s.url, label: 'Embed', kind: 'embed' }));
}
function rankPlayerOptions(provider, options) { return options; }
function rankProviders(providers) { return providers; }
`;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(preambleEmbed + '\n' + raw)).toString('base64')}`);
  const result = await mod.findFallbackProviderSources({ mediaId: 1, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [] });
  assert.equal(result.provider, 'anikoto');
  assert.equal(result.options[0].kind, 'embed');
});

test('a ready embed survives a stalled direct probe, but not caller cancellation', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = p => p;
const rankPlayerOptions = (_, options) => options;
const embedOptions = s => s;
const getStreams = async () => [{kind:'embed', url:'https://example.org/e'}];
const getEpisodes = async (_, provider, signal) => provider === 'anikoto'
  ? {episodes:{sub:[{id:'watch/anikoto/1/sub/anikoto-1', number:1, title:'Ep 1'}]}}
  : new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
`;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(fixture + raw)).toString('base64')}`);
  const params = {mediaId:1, episodeNumber:1, audio:'sub', excludeProviders:[], health:[]};
  const result = await mod.findFallbackProviderSources({...params, signal:AbortSignal.timeout(3000)});
  assert.equal(result?.provider, 'anikoto');
  assert.equal(await mod.findFallbackProviderSources({...params, signal:AbortSignal.timeout(50)}), null);
});

async function loadResolver(fixture) {
  const js = stripTypeScriptTypes(`${fixture}\n${raw}`);
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
}

const timeoutAfter = (ms, label) => new Promise((_, reject) => {
  setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
});

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test('scanProviderEpisodes reports cumulative usable results progressively and merges their union', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime', 'mkissa', 'animegg', 'animenosub'];
const rankProviders = (providers) => providers;
let releaseSlow;
const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
globalThis.__releaseSlow = () => releaseSlow();
async function getEpisodes(mediaId, provider) {
  if (provider === 'anikoto') return { episodes: { sub: [
    { id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Fast 1' },
    { id: 'watch/anikoto/1/sub/anikoto-2', number: 2, title: 'Fast 2' },
  ] } };
  if (provider === 'reanime') {
    await slowGate;
    return { episodes: { sub: [
      { id: 'watch/reanime/1/sub/reanime-2', number: 2, title: 'Slow 2' },
      { id: 'watch/reanime/1/sub/reanime-3', number: 3, title: 'Slow 3' },
      { id: 'watch/reanime/1/sub/bad-number', number: Number.NaN, title: 'Bad' },
      { id: 42, number: 4, title: 'Bad id' },
    ] } };
  }
  if (provider === 'mkissa') return { episodes: { sub: [] } };
  if (provider === 'animenosub') return { episodes: { dub: [{ id: 'watch/animenosub/1/dub/animenosub-1', number: 1, title: 'Dub 1' }] } };
  throw new Error('Provider unavailable');
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
`;
  const mod = await loadResolver(fixture);
  let resolveFirst;
  const firstUpdate = new Promise((resolve) => { resolveFirst = resolve; });
  const updates = [];
  const scanPromise = mod.scanProviderEpisodes({
    mediaId: 1,
    audio: 'sub',
    health: [],
    expectedEpisodes: 3,
    onUpdate: (probes) => {
      updates.push(probes);
      if (updates.length === 1) resolveFirst(probes);
    },
  });
  let first;
  try {
    first = await Promise.race([firstUpdate, timeoutAfter(500, 'first progressive update')]);
    assert.deepEqual(first.map((probe) => probe.provider), ['anikoto']);
    assert.deepEqual(first[0].episodes.map((episode) => episode.number), [1, 2]);
  } finally {
    globalThis.__releaseSlow();
  }
  delete globalThis.__releaseSlow;
  const probes = await Promise.race([scanPromise, timeoutAfter(1000, 'scan completion')]);
  assert.deepEqual(probes.map((probe) => probe.provider).sort(), ['anikoto', 'reanime']);
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[0].map((probe) => probe.provider), ['anikoto'], 'earlier snapshot must not be mutated later');
  assert.deepEqual(updates[1].map((probe) => probe.provider).sort(), ['anikoto', 'reanime']);
  const slow = probes.find((probe) => probe.provider === 'reanime');
  assert.deepEqual(slow.episodes.map((episode) => episode.number), [2, 3], 'invalid episodes are filtered out');

  const merged = mod.mergeProviderEpisodes(probes);
  assert.deepEqual(merged.map((episode) => episode.number), [1, 2, 3]);
  assert.deepEqual(merged.map((episode) => episode.id), [
    'watch/anikoto/1/sub/anikoto-1',
    'watch/anikoto/1/sub/anikoto-2',
    'watch/reanime/1/sub/reanime-3',
  ], 'duplicate numbers keep the first provider metadata');

  const dubProbes = await mod.scanProviderEpisodes({ mediaId: 1, audio: 'dub', health: [] });
  assert.deepEqual(dubProbes.map((probe) => probe.provider), ['animenosub']);
  assert.deepEqual(dubProbes[0].episodes.map((episode) => episode.id), ['watch/animenosub/1/dub/animenosub-1']);
});

test('mergeProviderEpisodes drops invalid entries, dedupes near-equal numbers and sorts', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
async function getEpisodes() { return { episodes: {} }; }
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
`;
  const mod = await loadResolver(fixture);
  const merged = mod.mergeProviderEpisodes([
    { provider: 'reanime', episodes: [
      { id: 'b-3', number: 3, title: 'Three' },
      { id: 'b-1', number: 1, title: 'One' },
      { id: 'b-bad', number: Infinity, title: 'Bad' },
      null,
    ] },
    { provider: 'anikoto', episodes: [
      { id: 'a-1', number: 1.0000001, title: 'Duplicate One' },
      { id: 'a-2', number: 2, title: 'Two' },
      { id: 7, number: 4, title: 'Bad id' },
      { id: 'a-nan', number: Number.NaN, title: 'Bad number' },
    ] },
  ]);
  assert.deepEqual(merged.map((episode) => episode.id), ['b-1', 'a-2', 'b-3']);
  assert.deepEqual(merged.map((episode) => episode.number), [1, 2, 3]);
  assert.deepEqual(mod.mergeProviderEpisodes([]), []);
  const nearEqual = mod.mergeProviderEpisodes([
    { provider: 'anikoto', mediaId: 1, audio: 'sub', episodes: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1.0004, title: 'A' }] },
    { provider: 'reanime', mediaId: 1, audio: 'sub', episodes: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1.0006, title: 'B' }] },
  ]);
  assert.equal(nearEqual.length, 1, 'dedupe uses the same 0.001 matching tolerance');
  assert.equal(nearEqual[0].id, 'watch/anikoto/1/sub/anikoto-1');
  const wrongProvider = mod.mergeProviderEpisodes([
    { provider: 'anikoto', mediaId: 1, audio: 'sub', episodes: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Wrong provider' }] },
    { provider: 'reanime', mediaId: 1, audio: 'sub', episodes: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Right provider' }] },
  ]);
  assert.deepEqual(wrongProvider.map((episode) => episode.id), ['watch/reanime/1/sub/reanime-1']);
});

test('scanProviderEpisodes probes every configured provider even after expectedEpisodes is covered', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
async function getEpisodes(mediaId, provider) {
  if (provider === 'anikoto') return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Quick 1' }] } };
  return { episodes: { sub: [
    { id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Extra 1' },
    { id: 'watch/reanime/1/sub/reanime-2', number: 2, title: 'Extra 2' },
  ] } };
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
`;
  const mod = await loadResolver(fixture);
  const updates = [];
  const probes = await mod.scanProviderEpisodes({
    mediaId: 1,
    audio: 'sub',
    health: [],
    expectedEpisodes: 1,
    onUpdate: (current) => updates.push(current),
  });
  assert.deepEqual(probes.map((probe) => probe.provider).sort(), ['anikoto', 'reanime']);
  assert.equal(updates.length, 2);
  assert.equal(mod.mergeProviderEpisodes(probes).length, 2);
});

test('scanProviderEpisodes stops on caller cancellation without launching queued providers', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime', 'mkissa', 'animegg', 'animenosub', 'anizone', 'aniwaves', 'senshi'];
const rankProviders = (providers) => providers;
let active = 0;
let peak = 0;
let calls = 0;
let aborts = 0;
async function getEpisodes(mediaId, provider, signal) {
  calls++;
  active++;
  peak = Math.max(peak, active);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 20);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        aborts++;
        reject(signal.reason ?? new Error('aborted'));
      }, { once: true });
    });
    return { episodes: { sub: [{ id: 'watch/' + provider + '/1/sub/' + provider + '-1', number: 1, title: provider }] } };
  } finally {
    active--;
  }
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
`;
  const mod = await loadResolver(fixture);
  const updates = [];
  const probes = await Promise.race([
    mod.scanProviderEpisodes({ mediaId: 1, audio: 'sub', health: [], onUpdate: (current) => updates.push(current) }),
    timeoutAfter(1000, 'bounded scan'),
  ]);
  assert.equal(probes.length, 8);
  assert.equal(updates.length, 8);
  assert.equal(updates[0].length, 1, 'cumulative snapshots are independent arrays');
  assert.equal(updates[7].length, 8);
  assert.equal(mod.mergeProviderEpisodes(probes).length, 1, 'all fixtures share episode number 1');

  const cancellationFixture = `
const PROVIDERS = ['anikoto', 'reanime', 'mkissa', 'animegg', 'animenosub', 'anizone'];
const rankProviders = (providers) => providers;
let calls = 0;
let aborts = 0;
async function getEpisodes(mediaId, provider, signal) {
  calls++;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 200);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      aborts++;
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
  return { episodes: { sub: [{ id: 'watch/' + provider + '/1/sub/' + provider + '-1', number: 1, title: provider }] } };
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__cancelStats = () => ({ calls, aborts });
`;
  const cancelMod = await loadResolver(cancellationFixture);
  const controller = new AbortController();
  const started = Date.now();
  const cancelled = cancelMod.scanProviderEpisodes({ mediaId: 1, audio: 'sub', health: [], signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const result = await Promise.race([cancelled, timeoutAfter(500, 'cancelled scan')]);
  assert.deepEqual(result, []);
  assert.ok(Date.now() - started < 500);
  const cancelStats = globalThis.__cancelStats();
  assert.ok(cancelStats.calls <= 4, 'cancellation stops launching queued providers');
  assert.ok(cancelStats.aborts >= 1, 'in-flight provider requests are aborted');

  const preAborted = new AbortController();
  preAborted.abort();
  const callsBefore = globalThis.__cancelStats().calls;
  const preResult = await cancelMod.scanProviderEpisodes({ mediaId: 1, audio: 'sub', health: [], signal: preAborted.signal });
  assert.deepEqual(preResult, []);
  assert.equal(globalThis.__cancelStats().calls, callsBefore, 'pre-aborted scan makes no provider calls');
  delete globalThis.__cancelStats;
});

test('scanProviderEpisodes keeps concurrency bounded to four providers', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime', 'mkissa', 'animegg', 'animenosub', 'anizone', 'aniwaves', 'senshi'];
const rankProviders = (providers) => providers;
let active = 0;
let peak = 0;
async function getEpisodes(mediaId, provider, signal) {
  active++;
  peak = Math.max(peak, active);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 15);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')); }, { once: true });
    });
    return { episodes: { sub: [{ id: 'watch/' + provider + '/1/sub/' + provider + '-1', number: 1, title: provider }] } };
  } finally {
    active--;
  }
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__scanStats = () => ({ peak });
`;
  const mod = await loadResolver(fixture);
  const probes = await Promise.race([
    mod.scanProviderEpisodes({ mediaId: 1, audio: 'sub', health: [] }),
    timeoutAfter(1000, 'concurrency scan'),
  ]);
  assert.equal(probes.length, 8);
  assert.equal(globalThis.__scanStats().peak, 4);
  delete globalThis.__scanStats;
});

test('fallback reuses exact probe metadata, skips known-missing probes and probes absent providers', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime', 'mkissa', 'animegg'];
const rankProviders = (providers) => providers;
let episodeCalls = [];
let streamCalls = [];
async function getEpisodes(mediaId, provider) {
  episodeCalls.push(provider);
  if (provider === 'anikoto') throw new Error('probe metadata should be reused');
  if (provider === 'reanime') throw new Error('known-missing probe should be reused');
  if (provider === 'mkissa') {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { episodes: { sub: [{ id: 'watch/mkissa/1/sub/mkissa-7', number: 7, title: 'Other 7' }] } };
  }
  if (provider === 'animegg') return { episodes: { sub: [{ id: 'watch/animegg/1/sub/animegg-7', number: 7, title: 'DL 7' }] } };
  throw new Error('Provider unavailable');
}
async function getStreams(mediaId, provider, audio, episode) {
  streamCalls.push({ provider, audio, episode });
  if (provider === 'anikoto') return [{ type: 'hls', url: 'https://cdn.example/probed.m3u8' }];
  if (provider === 'mkissa') return [{ type: 'hls', url: 'https://cdn.example/other.m3u8' }];
  if (provider === 'animegg') return [{ type: 'download', url: 'https://cdn.example/dl.mp4' }];
  return [];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__fallbackCalls = () => ({ episodeCalls, streamCalls, reset: () => { episodeCalls = []; streamCalls = []; } });
`;
  const mod = await loadResolver(fixture);
  const probes = [
    { provider: 'anikoto', episodes: [{ id: 'watch/anikoto/1/sub/anikoto-7', number: 7, title: 'Probe Exact' }], mediaId: 1, audio: 'sub' },
    { provider: 'reanime', episodes: [{ id: 'watch/reanime/1/sub/reanime-2', number: 2, title: 'Missing 2' }], mediaId: 1, audio: 'sub' },
  ];
  const result = await Promise.race([
    mod.findFallbackProviderSources({
      mediaId: 1,
      episodeNumber: 7,
      audio: 'sub',
      excludeProviders: [],
      health: [],
      probes,
    }),
    timeoutAfter(500, 'probe fallback'),
  ]);
  assert.ok(result);
  assert.equal(result.provider, 'anikoto');
  assert.deepEqual(result.episode, { id: 'watch/anikoto/1/sub/anikoto-7', number: 7, title: 'Probe Exact' });
  assert.deepEqual(result.options.map((option) => option.kind), ['hls']);
  const calls = globalThis.__fallbackCalls();
  assert.ok(!calls.episodeCalls.includes('anikoto'), 'probed provider must not fetch episodes again');
  assert.ok(!calls.episodeCalls.includes('reanime'), 'provider whose probe lacks the episode is skipped');
  assert.deepEqual(calls.streamCalls.find((call) => call.provider === 'anikoto'), {
    provider: 'anikoto',
    audio: 'sub',
    episode: { id: 'watch/anikoto/1/sub/anikoto-7', number: 7, title: 'Probe Exact' },
  });

  calls.reset();
  const second = await Promise.race([
    mod.findFallbackProviderSources({
      mediaId: 1,
      episodeNumber: 7,
      audio: 'sub',
      excludeProviders: ['anikoto', 'animegg'],
      health: [],
      probes,
    }),
    timeoutAfter(500, 'remaining provider fallback'),
  ]);
  assert.ok(second);
  assert.equal(second.provider, 'mkissa');
  assert.equal(second.episode.id, 'watch/mkissa/1/sub/mkissa-7');
  assert.deepEqual(globalThis.__fallbackCalls().episodeCalls, ['mkissa']);
  delete globalThis.__fallbackCalls;
});

test('fallback tries preferredProvider first, ignores excluded preference and excludes downloads from probes', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let calls = [];
async function getEpisodes(mediaId, provider, signal) {
  calls.push(provider);
  if (provider === 'anikoto') {
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
    });
  }
  return { episodes: { sub: [{ id: 'watch/reanime/1/sub/reanime-4', number: 4, title: 'Preferred 4' }] } };
}
async function getStreams(mediaId, provider) {
  if (provider === 'reanime') return [{ type: 'hls', url: 'https://cdn.example/preferred.m3u8' }];
  return [];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__preferredCalls = () => calls;
globalThis.__resetPreferredCalls = () => { calls = []; };
`;
  const mod = await loadResolver(fixture);
  const result = await Promise.race([
    mod.findFallbackProviderSources({
      mediaId: 1,
      episodeNumber: 4,
      audio: 'sub',
      excludeProviders: [],
      health: [],
      preferredProvider: 'reanime',
    }),
    timeoutAfter(500, 'preferred provider fallback'),
  ]);
  assert.ok(result);
  assert.equal(result.provider, 'reanime');
  assert.equal(globalThis.__preferredCalls()[0], 'reanime');
  assert.equal(globalThis.__preferredCalls().filter((provider) => provider === 'reanime').length, 1);

  globalThis.__resetPreferredCalls();
  const excludedResult = await Promise.race([
    mod.findFallbackProviderSources({
      mediaId: 1,
      episodeNumber: 4,
      audio: 'sub',
      excludeProviders: ['reanime'],
      health: [],
      preferredProvider: 'reanime',
      signal: AbortSignal.timeout(40),
    }),
    timeoutAfter(500, 'excluded preferred fallback'),
  ]);
  assert.equal(excludedResult, null);
  assert.ok(!globalThis.__preferredCalls().includes('reanime'));
  delete globalThis.__preferredCalls;
  delete globalThis.__resetPreferredCalls;

  const downloadFixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
async function getEpisodes() { throw new Error('probes should cover both providers'); }
async function getStreams(mediaId, provider) {
  if (provider === 'anikoto') return [{ type: 'download', url: 'https://cdn.example/dl.mp4' }];
  return [{ type: 'hls', url: 'https://cdn.example/file.m3u8' }];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
`;
  const downloadMod = await loadResolver(downloadFixture);
  const downloadResult = await Promise.race([
    downloadMod.findFallbackProviderSources({
      mediaId: 1,
      episodeNumber: 1,
      audio: 'sub',
      excludeProviders: [],
      health: [],
      probes: [
        { provider: 'anikoto', episodes: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'DL 1' }] },
        { provider: 'reanime', episodes: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'File 1' }] },
      ],
    }),
    timeoutAfter(500, 'download exclusion fallback'),
  ]);
  assert.ok(downloadResult);
  assert.equal(downloadResult.provider, 'reanime');
  assert.deepEqual(downloadResult.options.map((option) => option.kind), ['hls']);
});

test('preferredProvider wins even when a faster automatic alternative is ready', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let calls = [];
let releasePreferred;
const gate = new Promise((resolve) => { releasePreferred = resolve; });
globalThis.__releasePreferred = () => releasePreferred();
async function getEpisodes(mediaId, provider) {
  calls.push(provider);
  if (provider === 'anikoto') return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Fast' }] } };
  await gate;
  return { episodes: { sub: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Preferred' }] } };
}
async function getStreams(mediaId, provider) {
  return [{ type: 'hls', url: 'https://cdn.example/' + provider + '.m3u8' }];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__preferredWinCalls = () => [...calls];
`;
  const mod = await loadResolver(fixture);
  const pending = mod.findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    preferredProvider: 'reanime',
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(globalThis.__preferredWinCalls(), ['reanime'], 'auto providers wait for the preferred attempt');
  } finally {
    globalThis.__releasePreferred();
  }
  const result = await Promise.race([pending, timeoutAfter(500, 'preferred win fallback')]);
  assert.ok(result);
  assert.equal(result.provider, 'reanime');
  assert.equal(result.episode.id, 'watch/reanime/1/sub/reanime-1');
  assert.deepEqual(result.options.map((option) => option.kind), ['hls']);
  assert.deepEqual(globalThis.__preferredWinCalls(), ['reanime'], 'faster alternative is never started after preference wins');
  delete globalThis.__releasePreferred;
  delete globalThis.__preferredWinCalls;
});

test('preferredProvider embed wins over a faster direct automatic alternative', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let calls = [];
async function getEpisodes(mediaId, provider) {
  calls.push(provider);
  if (provider === 'anikoto') return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Fast' }] } };
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { episodes: { sub: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Preferred' }] } };
}
async function getStreams(mediaId, provider) {
  if (provider === 'anikoto') return [{ type: 'hls', url: 'https://cdn.example/fast.m3u8' }];
  return [{ type: 'embed', url: 'https://embed.example/preferred' }];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__preferredEmbedCalls = () => [...calls];
`;
  const mod = await loadResolver(fixture);
  const result = await Promise.race([
    mod.findFallbackProviderSources({
      mediaId: 1,
      episodeNumber: 1,
      audio: 'sub',
      excludeProviders: [],
      health: [],
      preferredProvider: 'reanime',
    }),
    timeoutAfter(500, 'preferred embed fallback'),
  ]);
  assert.ok(result);
  assert.equal(result.provider, 'reanime');
  assert.deepEqual(result.options.map((option) => option.kind), ['embed']);
  assert.deepEqual(globalThis.__preferredEmbedCalls(), ['reanime']);
  delete globalThis.__preferredEmbedCalls;
});

test('preferredProvider missing, unusable or failed attempts fall back automatically without retrying preference', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let mode = 'missing';
let calls = [];
async function getEpisodes(mediaId, provider) {
  calls.push(provider);
  if (provider === 'anikoto') return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Auto' }] } };
  if (mode === 'missing') return { episodes: { sub: [{ id: 'watch/reanime/1/sub/reanime-2', number: 2, title: 'Ep 2' }] } };
  if (mode === 'download') return { episodes: { sub: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Preferred' }] } };
  throw new Error('preferred failed');
}
async function getStreams(mediaId, provider) {
  if (provider === 'anikoto') return [{ type: 'hls', url: 'https://cdn.example/auto.m3u8' }];
  if (mode === 'download') return [{ type: 'download', url: 'https://cdn.example/dl.mp4' }];
  return [{ type: 'embed', url: 'https://embed.example/preferred' }];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__preferredMode = (next) => { mode = next; calls = []; };
globalThis.__preferredStats = () => ({ calls: [...calls] });
`;
  const mod = await loadResolver(fixture);
  const params = {
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    preferredProvider: 'reanime',
  };
  for (const mode of ['missing', 'download', 'fail']) {
    globalThis.__preferredMode(mode);
    const result = await Promise.race([
      mod.findFallbackProviderSources(params),
      timeoutAfter(500, `${mode} preferred fallback`),
    ]);
    assert.ok(result, `${mode} should fall back`);
    assert.equal(result.provider, 'anikoto');
    assert.deepEqual(globalThis.__preferredStats().calls, ['reanime', 'anikoto'], `${mode} preference is not retried`);
  }
  delete globalThis.__preferredMode;
  delete globalThis.__preferredStats;
});

test('preferredProvider timeout uses its full budget then falls back to Auto', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let calls = [];
let aborts = 0;
async function getEpisodes(mediaId, provider, signal) {
  calls.push(provider);
  if (provider === 'anikoto') return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Auto' }] } };
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      aborts++;
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
}
async function getStreams(mediaId, provider) {
  if (provider === 'anikoto') return [{ type: 'hls', url: 'https://cdn.example/auto.m3u8' }];
  return [];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__preferredTimeoutStats = () => ({ calls: [...calls], aborts });
`;
  const mod = await loadResolver(fixture);
  const pending = mod.findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    preferredProvider: 'reanime',
  });
  await flushMicrotasks();
  t.mock.timers.tick(1500);
  await flushMicrotasks();
  assert.deepEqual(globalThis.__preferredTimeoutStats().calls, ['reanime'], 'Auto waits for the preferred provider');
  assert.equal(globalThis.__preferredTimeoutStats().aborts, 0);
  t.mock.timers.tick(2500);
  await flushMicrotasks();
  const result = await pending;
  assert.ok(result);
  assert.equal(result.provider, 'anikoto');
  assert.equal(result.episode.id, 'watch/anikoto/1/sub/anikoto-1');
  assert.deepEqual(globalThis.__preferredTimeoutStats().calls, ['reanime', 'anikoto']);
  assert.equal(globalThis.__preferredTimeoutStats().aborts, 1, 'timed-out preferred request is aborted');
  delete globalThis.__preferredTimeoutStats;
});

test('caller cancellation aborts a hanging preferredProvider without starting automatic fallback', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let calls = [];
let preferredAborts = 0;
async function getEpisodes(mediaId, provider, signal) {
  calls.push(provider);
  if (provider === 'anikoto') return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Auto' }] } };
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      preferredAborts++;
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
}
async function getStreams() {
  return [{ type: 'hls', url: 'https://cdn.example/auto.m3u8' }];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__preferredAbortStats = () => ({ calls: [...calls], preferredAborts });
`;
  const mod = await loadResolver(fixture);
  const controller = new AbortController();
  const started = Date.now();
  const pending = mod.findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    preferredProvider: 'reanime',
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 10);
  const result = await Promise.race([pending, timeoutAfter(500, 'cancelled preferred fallback')]);
  assert.equal(result, null);
  assert.ok(Date.now() - started < 500);
  assert.deepEqual(globalThis.__preferredAbortStats().calls, ['reanime']);
  assert.equal(globalThis.__preferredAbortStats().preferredAborts, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  const preResult = await Promise.race([
    mod.findFallbackProviderSources({
      mediaId: 1,
      episodeNumber: 1,
      audio: 'sub',
      excludeProviders: [],
      health: [],
      preferredProvider: 'reanime',
      signal: preAborted.signal,
    }),
    timeoutAfter(500, 'pre-aborted preferred fallback'),
  ]);
  assert.equal(preResult, null);
  assert.deepEqual(globalThis.__preferredAbortStats().calls, ['reanime'], 'pre-aborted call makes no new provider requests');
  delete globalThis.__preferredAbortStats;
});

test('scanProviderEpisodes keeps only links matching provider, mediaId, audio and valid numbers', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
async function getEpisodes(mediaId, provider) {
  if (provider === 'anikoto') return { episodes: { sub: [
    { id: 'watch/anikoto/5/sub/anikoto-1', number: 1, title: 'Valid 1' },
    { id: 'download/5/2/sub', number: 2, title: 'Valid download' },
    { id: 'watch/reanime/5/sub/anikoto-3', number: 3, title: 'Wrong provider id' },
    { id: 'watch/anikoto/6/sub/anikoto-4', number: 4, title: 'Wrong show' },
    { id: 'watch/anikoto/5/dub/anikoto-5', number: 5, title: 'Wrong audio' },
    { id: 'watch/anikoto/5/sub/anikoto-6', number: Number.NaN, title: 'Bad number' },
    { number: 7, title: 'Missing id' },
    { id: 'watch/anikoto/5/sub/anikoto-8', number: 8, title: 'Valid 8' },
  ] } };
  return { episodes: { sub: [{ id: 'watch/reanime/5/sub/reanime-1', number: 1, title: 'R1' }] } };
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
`;
  const mod = await loadResolver(fixture);
  const probes = await mod.scanProviderEpisodes({ mediaId: 5, audio: 'sub', health: [] });
  assert.deepEqual(probes.map((probe) => probe.provider).sort(), ['anikoto', 'reanime']);
  const anikoto = probes.find((probe) => probe.provider === 'anikoto');
  assert.deepEqual(anikoto.episodes.map((episode) => episode.number), [1, 2, 8]);
  assert.equal(anikoto.mediaId, 5);
  assert.equal(anikoto.audio, 'sub');
  const reanime = probes.find((probe) => probe.provider === 'reanime');
  assert.equal(reanime.mediaId, 5);
  assert.equal(reanime.audio, 'sub');
});

test('fallback skips mismatched or invalid probes and refetches for the requested mediaId and audio', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let episodeCalls = [];
let streamCalls = [];
async function getEpisodes(mediaId, provider) {
  episodeCalls.push({ mediaId, provider });
  if (provider === 'anikoto') return { episodes: {
    sub: [{ id: 'watch/anikoto/' + mediaId + '/sub/anikoto-1', number: 1, title: 'Sub ' + mediaId }],
    dub: [{ id: 'watch/anikoto/' + mediaId + '/dub/anikoto-1', number: 1, title: 'Dub ' + mediaId }],
  } };
  return { episodes: { sub: [], dub: [] } };
}
async function getStreams(mediaId, provider, audio, episode) {
  streamCalls.push({ mediaId, provider, audio, episodeId: episode.id });
  return [{ type: 'hls', url: 'https://cdn.example/' + provider + '.m3u8' }];
}
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__mismatchStats = () => ({ episodeCalls: [...episodeCalls], streamCalls: [...streamCalls], reset: () => { episodeCalls = []; streamCalls = []; } });
`;
  const mod = await loadResolver(fixture);
  const subProbes = [{ provider: 'anikoto', mediaId: 1, audio: 'sub', episodes: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Sub 1' }] }];
  const dub = await mod.findFallbackProviderSources({
    mediaId: 1, episodeNumber: 1, audio: 'dub', excludeProviders: [], health: [], probes: subProbes,
  });
  assert.ok(dub);
  assert.equal(dub.episode.id, 'watch/anikoto/1/dub/anikoto-1');
  assert.deepEqual(globalThis.__mismatchStats().episodeCalls.filter((call) => call.provider === 'anikoto'), [{ mediaId: 1, provider: 'anikoto' }]);

  globalThis.__mismatchStats().reset();
  const probes100 = [{ provider: 'anikoto', mediaId: 100, audio: 'sub', episodes: [{ id: 'watch/anikoto/100/sub/anikoto-1', number: 1, title: 'Old show' }] }];
  const show200 = await mod.findFallbackProviderSources({
    mediaId: 200, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [], probes: probes100,
  });
  assert.ok(show200);
  assert.equal(show200.episode.id, 'watch/anikoto/200/sub/anikoto-1');
  assert.deepEqual(globalThis.__mismatchStats().episodeCalls.filter((call) => call.provider === 'anikoto'), [{ mediaId: 200, provider: 'anikoto' }]);

  globalThis.__mismatchStats().reset();
  const invalidProbes = [{ provider: 'anikoto', mediaId: 1, audio: 'sub', episodes: [
    { id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Wrong provider' },
    { number: 1, title: 'Missing id' },
  ] }];
  const refetched = await mod.findFallbackProviderSources({
    mediaId: 1, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [], probes: invalidProbes,
  });
  assert.ok(refetched);
  assert.equal(refetched.episode.id, 'watch/anikoto/1/sub/anikoto-1');
  assert.deepEqual(globalThis.__mismatchStats().episodeCalls.filter((call) => call.provider === 'anikoto'), [{ mediaId: 1, provider: 'anikoto' }]);
  delete globalThis.__mismatchStats;
});

test('fallback validates episode links for auto and preferred without relying on getStreams', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let episodeCalls = [];
let streamCalls = [];
async function getEpisodes(mediaId, provider) {
  episodeCalls.push(provider);
  if (provider === 'anikoto') return { episodes: { sub: [
    { id: 'watch/reanime/1/sub/anikoto-1', number: 1, title: 'Wrong provider' },
    { id: 'watch/anikoto/2/sub/anikoto-1', number: 1, title: 'Wrong show' },
    { id: 'watch/anikoto/1/dub/anikoto-1', number: 1, title: 'Wrong audio' },
    { number: 1, title: 'Missing id' },
  ] } };
  return { episodes: { sub: [{ id: 'watch/reanime/1/sub/reanime-1', number: 1, title: 'Good' }] } };
}
async function getStreams(mediaId, provider, audio, episode) {
  streamCalls.push({ provider, audio, episodeId: episode.id });
  return [{ type: 'hls', url: 'https://cdn.example/' + provider + '.m3u8' }];
}
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__validationStats = () => ({ episodeCalls: [...episodeCalls], streamCalls: [...streamCalls], reset: () => { episodeCalls = []; streamCalls = []; } });
`;
  const mod = await loadResolver(fixture);
  const auto = await mod.findFallbackProviderSources({
    mediaId: 1, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [],
  });
  assert.ok(auto);
  assert.equal(auto.provider, 'reanime');
  assert.deepEqual(globalThis.__validationStats().streamCalls.map((call) => call.provider), ['reanime']);

  globalThis.__validationStats().reset();
  const preferred = await mod.findFallbackProviderSources({
    mediaId: 1, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [], preferredProvider: 'anikoto',
  });
  assert.ok(preferred);
  assert.equal(preferred.provider, 'reanime');
  assert.deepEqual(globalThis.__validationStats().episodeCalls, ['anikoto', 'reanime'], 'invalid preferred episodes are not retried');
  assert.deepEqual(globalThis.__validationStats().streamCalls.map((call) => call.provider), ['reanime']);
  delete globalThis.__validationStats;
});

test('fallback rejects invalid probe ids even when getStreams does not validate', async () => {
  const fixture = `
const PROVIDERS = ['anikoto'];
const rankProviders = (providers) => providers;
let streamCalled = false;
async function getEpisodes() { throw new Error('should refetch'); }
async function getStreams() {
  streamCalled = true;
  return [{ type: 'hls', url: 'https://cdn.example/loose.m3u8' }];
}
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__looseStreamCalled = () => streamCalled;
`;
  const mod = await loadResolver(fixture);
  const result = await mod.findFallbackProviderSources({
    mediaId: 1, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [],
    probes: [{ provider: 'anikoto', episodes: [{ number: 1, title: 'No id' }] }],
  });
  assert.equal(result, null);
  assert.equal(globalThis.__looseStreamCalled(), false);
  delete globalThis.__looseStreamCalled;
});

test('real anivexa link validation filters scan probes and refreshes stale mediaId/audio probes', async () => {
  const originalFetch = globalThis.fetch;
  const episodesFor = (mediaId, provider) => {
    if (provider !== 'anikoto') return null;
    const make = (audio) => [{ id: `watch/anikoto/${mediaId}/${audio}/anikoto-1`, number: 1, title: `Ep 1 ${audio}` }];
    return { anikoto: { episodes: { sub: make('sub'), dub: make('dub') } } };
  };
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const episodeMatch = url.pathname.match(/^\/episodes\/([^/]+)\/(\d+)$/);
    if (episodeMatch) {
      const [, provider, id] = episodeMatch;
      const payload = episodesFor(Number(id), provider);
      if (!payload) return { ok: false, status: 404, json: async () => ({ error: 'missing' }) };
      return { ok: true, status: 200, json: async () => payload };
    }
    const watchMatch = url.pathname.match(/^\/watch\/([^/]+)\/(\d+)\/(sub|dub)\/([^/]+)-(\d+)$/);
    if (watchMatch) {
      const [, provider, mediaId, audio, idProvider, num] = watchMatch;
      if (provider !== 'anikoto' || idProvider !== provider) return { ok: false, status: 404, json: async () => ({ error: 'missing' }) };
      return { ok: true, status: 200, json: async () => ({ streams: [{ type: 'hls', url: `https://cdn.example/${provider}/${mediaId}/${audio}/${num}.m3u8` }] }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'missing' }) };
  };
  try {
    const preamble = `
const { embedOptions, getEpisodes, getStreams, PROVIDERS } = globalThis.__testRealAnivexa;
function rankProviders(providers) { return [...providers]; }
function rankPlayerOptions(_provider, options) { return options; }
`;
    const mod = await loadResolver(preamble);
    const subProbes = await mod.scanProviderEpisodes({ mediaId: 1, audio: 'sub', health: [] });
    assert.equal(subProbes.length, 1);
    assert.equal(subProbes[0].mediaId, 1);
    assert.equal(subProbes[0].audio, 'sub');
    assert.deepEqual(subProbes[0].episodes.map((episode) => episode.id), ['watch/anikoto/1/sub/anikoto-1']);

    const dub = await mod.findFallbackProviderSources({
      mediaId: 1, episodeNumber: 1, audio: 'dub', excludeProviders: [], health: [], probes: subProbes,
    });
    assert.ok(dub);
    assert.equal(dub.episode.id, 'watch/anikoto/1/dub/anikoto-1');

    const probes100 = await mod.scanProviderEpisodes({ mediaId: 100, audio: 'sub', health: [] });
    const show200 = await mod.findFallbackProviderSources({
      mediaId: 200, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [], probes: probes100,
    });
    assert.ok(show200);
    assert.equal(show200.episode.id, 'watch/anikoto/200/sub/anikoto-1');

    const nearEqual = mod.mergeProviderEpisodes([
      { provider: 'anikoto', episodes: [
        { id: 'watch/anikoto/1/sub/anikoto-1', number: 1.0004, title: 'A' },
        { id: 'watch/anikoto/1/sub/anikoto-1', number: 1.0006, title: 'B' },
      ] },
    ]);
    assert.equal(nearEqual.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('preferredProvider slower than 1.5s wins over faster Auto within the per-provider budget', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let calls = [];
async function getEpisodes(mediaId, provider) {
  calls.push(provider);
  if (provider === 'reanime') await new Promise((resolve) => setTimeout(resolve, 1600));
  return { episodes: { sub: [{ id: 'watch/' + provider + '/1/sub/' + provider + '-1', number: 1, title: provider }] } };
}
async function getStreams(mediaId, provider) {
  return [{ type: 'hls', url: 'https://cdn.example/' + provider + '.m3u8' }];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__slowPreferredCalls = () => [...calls];
`;
  const mod = await loadResolver(fixture);
  const started = Date.now();
  const result = await Promise.race([
    mod.findFallbackProviderSources({
      mediaId: 1,
      episodeNumber: 1,
      audio: 'sub',
      excludeProviders: [],
      health: [],
      preferredProvider: 'reanime',
    }),
    timeoutAfter(3000, 'slow preferred win'),
  ]);
  assert.ok(result);
  assert.equal(result.provider, 'reanime');
  assert.equal(result.episode.id, 'watch/reanime/1/sub/reanime-1');
  assert.deepEqual(result.options.map((option) => option.kind), ['hls']);
  assert.ok(Date.now() - started >= 1500);
  assert.deepEqual(globalThis.__slowPreferredCalls(), ['reanime'], 'faster Auto is not started while preference succeeds');
  delete globalThis.__slowPreferredCalls;
});

test('hanging preferredProvider is bounded by the per-probe timeout when Auto is unavailable', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let preferredCalls = 0;
let preferredAborts = 0;
let autoCalls = 0;
async function getEpisodes(mediaId, provider, signal) {
  if (provider === 'anikoto') {
    autoCalls++;
    throw new Error('Auto unavailable');
  }
  preferredCalls++;
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      preferredAborts++;
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__preferredBoundStats = () => ({ preferredCalls, preferredAborts, autoCalls });
`;
  const mod = await loadResolver(fixture);
  const pending = mod.findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    preferredProvider: 'reanime',
  });
  await flushMicrotasks();
  t.mock.timers.tick(1500);
  await flushMicrotasks();
  assert.equal(globalThis.__preferredBoundStats().autoCalls, 0, 'Auto waits for the preferred provider');
  assert.equal(globalThis.__preferredBoundStats().preferredAborts, 0);
  t.mock.timers.tick(2500);
  await flushMicrotasks();
  const result = await pending;
  assert.equal(result, null);
  assert.equal(globalThis.__preferredBoundStats().preferredCalls, 1);
  assert.equal(globalThis.__preferredBoundStats().preferredAborts, 1);
  assert.equal(globalThis.__preferredBoundStats().autoCalls, 1);
  delete globalThis.__preferredBoundStats;
});

test('scanProviderEpisodes bounds a full outage and still attempts all configured providers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime', 'mkissa', 'animegg', 'animenosub', 'anizone', 'aniwaves', 'senshi', 'kaa', 'animedunya', 'animeonsen', 'anipm'];
const rankProviders = (providers) => providers;
let calls = 0;
let aborts = 0;
async function getEpisodes(mediaId, provider, signal) {
  calls++;
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      aborts++;
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__scanOutageStats = () => ({ calls, aborts });
`;
  const mod = await loadResolver(fixture);
  const pending = mod.scanProviderEpisodes({ mediaId: 1, audio: 'sub', health: [] });
  for (let wave = 0; wave < 3; wave++) {
    await flushMicrotasks();
    t.mock.timers.tick(4000);
  }
  await flushMicrotasks();
  const probes = await pending;
  assert.deepEqual(probes, []);
  assert.equal(globalThis.__scanOutageStats().calls, 12);
  assert.equal(globalThis.__scanOutageStats().aborts, 12);
  delete globalThis.__scanOutageStats;
});

test('findFallbackProviderSources bounds a full outage while attempting all configured providers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime', 'mkissa', 'animegg', 'animenosub', 'anizone', 'aniwaves', 'senshi', 'kaa', 'animedunya', 'animeonsen', 'anipm'];
const rankProviders = (providers) => providers;
let calls = 0;
let aborts = 0;
async function getEpisodes(mediaId, provider, signal) {
  calls++;
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      aborts++;
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
}
async function getStreams() { return []; }
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__fallbackOutageStats = () => ({ calls, aborts });
`;
  const mod = await loadResolver(fixture);
  const pending = mod.findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
  });
  for (let wave = 0; wave < 3; wave++) {
    await flushMicrotasks();
    t.mock.timers.tick(4000);
  }
  await flushMicrotasks();
  const result = await pending;
  assert.equal(result, null);
  assert.equal(globalThis.__fallbackOutageStats().calls, 12);
  assert.equal(globalThis.__fallbackOutageStats().aborts, 12);
  delete globalThis.__fallbackOutageStats;
});

test('onDownloads receives collected download options only when no playable source is found', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let streamCalls = [];
async function getEpisodes(mediaId, provider) {
  return { episodes: { sub: [{ id: 'watch/' + provider + '/1/sub/' + provider + '-1', number: 1, title: provider }] } };
}
async function getStreams(mediaId, provider) {
  streamCalls.push(provider);
  if (provider === 'anikoto') return [{ type: 'download', url: 'https://cdn.example/dl-1.mp4', server: 'Mirror 1' }];
  return [{ type: 'download', url: 'https://cdn.example/dl-2.mp4', server: 'Mirror 2' }];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.server, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__downloadCalls = () => [...streamCalls];
`;
  const mod = await loadResolver(fixture);
  const downloads = [];
  const result = await mod.findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    onDownloads: (options) => downloads.push(options),
  });
  assert.equal(result, null);
  assert.equal(downloads.length, 1);
  assert.deepEqual(downloads[0].map((option) => option.kind), ['download', 'download']);
  assert.deepEqual(downloads[0].map((option) => option.url).sort(), ['https://cdn.example/dl-1.mp4', 'https://cdn.example/dl-2.mp4']);
  assert.equal(globalThis.__downloadCalls().length, 2, 'no extra requests for download links');
  delete globalThis.__downloadCalls;
});

test('onDownloads is skipped when a playable source exists, including after a preferred download-only probe', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let streamCalls = [];
async function getEpisodes(mediaId, provider) {
  return { episodes: { sub: [{ id: 'watch/' + provider + '/1/sub/' + provider + '-1', number: 1, title: provider }] } };
}
async function getStreams(mediaId, provider) {
  streamCalls.push(provider);
  if (provider === 'anikoto') return [{ type: 'download', url: 'https://cdn.example/dl.mp4', server: 'Mirror' }];
  return [{ type: 'hls', url: 'https://cdn.example/hls.m3u8' }];
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.server || stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__playableDownloadCalls = () => [...streamCalls];
`;
  const mod = await loadResolver(fixture);
  let downloadCallbacks = 0;
  const result = await mod.findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    preferredProvider: 'anikoto',
    onDownloads: () => { downloadCallbacks++; },
  });
  assert.ok(result);
  assert.equal(result.provider, 'reanime');
  assert.deepEqual(result.options.map((option) => option.kind), ['hls']);
  assert.equal(downloadCallbacks, 0);
  assert.equal(globalThis.__playableDownloadCalls().length, 2);
  delete globalThis.__playableDownloadCalls;
});

test('onDownloads is skipped when the caller aborts after download options were collected', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let abortObserved = 0;
async function getEpisodes(mediaId, provider) {
  return { episodes: { sub: [{ id: 'watch/' + provider + '/1/sub/' + provider + '-1', number: 1, title: provider }] } };
}
async function getStreams(mediaId, provider, audio, episode, signal) {
  if (provider === 'anikoto') return [{ type: 'download', url: 'https://cdn.example/dl.mp4', server: 'Mirror' }];
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      abortObserved++;
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
}
function embedOptions(streams) {
  return streams.map((stream) => ({ url: stream.url, label: stream.server || stream.type, kind: stream.type }));
}
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__abortDownloadStats = () => ({ abortObserved });
`;
  const mod = await loadResolver(fixture);
  const controller = new AbortController();
  let downloadCallbacks = 0;
  const pending = mod.findFallbackProviderSources({
    mediaId: 1,
    episodeNumber: 1,
    audio: 'sub',
    excludeProviders: [],
    health: [],
    signal: controller.signal,
    onDownloads: () => { downloadCallbacks++; },
  });
  setTimeout(() => controller.abort(), 20);
  const result = await Promise.race([pending, timeoutAfter(500, 'aborted download fallback')]);
  assert.equal(result, null);
  assert.equal(downloadCallbacks, 0);
  assert.ok(globalThis.__abortDownloadStats().abortObserved >= 1);
  delete globalThis.__abortDownloadStats;
});

test('zero maxAttempts never probes any provider or preferred provider', async () => {
  const fixture = `
const PROVIDERS = ['anikoto', 'reanime'];
const rankProviders = (providers) => providers;
let episodeCalls = 0;
let streamCalls = 0;
async function getEpisodes() {
  episodeCalls++;
  return { episodes: { sub: [{ id: 'watch/anikoto/1/sub/anikoto-1', number: 1, title: 'Ep 1' }] } };
}
async function getStreams() {
  streamCalls++;
  return [{ type: 'hls', url: 'https://cdn.example/master.m3u8' }];
}
function embedOptions(streams) { return streams; }
function rankPlayerOptions(_provider, options) { return options; }
globalThis.__zeroAttemptStats = () => ({ episodeCalls, streamCalls });
`;
  const mod = await loadResolver(fixture);
  const base = { mediaId: 1, episodeNumber: 1, audio: 'sub', excludeProviders: [], health: [], maxAttempts: 0 };
  assert.equal(await mod.findFallbackProviderSources(base), null);
  assert.equal(await mod.findFallbackProviderSources({ ...base, preferredProvider: 'reanime' }), null);
  assert.equal(await mod.findAvailableProviderForEpisodes({ mediaId: 1, audio: 'sub', excludeProviders: [], health: [], maxAttempts: 0 }), null);
  assert.equal(await mod.findAvailableProviderForEpisodes({ mediaId: 1, audio: 'sub', excludeProviders: [], health: [], maxAttempts: 0, expectedEpisodes: 12 }), null);
  assert.deepEqual(globalThis.__zeroAttemptStats(), { episodeCalls: 0, streamCalls: 0 });
  delete globalThis.__zeroAttemptStats;
});
