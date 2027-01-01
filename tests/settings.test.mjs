import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const anivexaJs = stripTypeScriptTypes(await readFile('src/lib/anivexa.ts', 'utf8'));
const { PROVIDERS } = await import(`data:text/javascript;base64,${Buffer.from(anivexaJs).toString('base64')}`);

const settingsSource = (await readFile('src/lib/settings.ts', 'utf8')).replace(/^import .*;\r?\n/gm, '');
const settingsJs = stripTypeScriptTypes(`const PROVIDERS = ${JSON.stringify(PROVIDERS)};\n${settingsSource}`);
const { getPreferredProvider, setPreferredProvider, settingEnabled } = await import(`data:text/javascript;base64,${Buffer.from(settingsJs).toString('base64')}`);

const KEY = 'megu.playback.preferredProvider';
const store = new Map();
const faults = { get: false, set: false, remove: false, silentSet: false, silentRemove: false };
globalThis.localStorage = {
  getItem(key) {
    if (faults.get) throw new Error('storage blocked');
    return store.get(key) ?? null;
  },
  setItem(key, value) {
    if (faults.set) throw new Error('quota exceeded');
    if (!faults.silentSet) store.set(key, String(value));
  },
  removeItem(key) {
    if (faults.remove) throw new Error('storage blocked');
    if (!faults.silentRemove) store.delete(key);
  },
};

function reset() {
  store.clear();
  for (const name of Object.keys(faults)) faults[name] = false;
}

test('defaults to Automatic when nothing is stored', () => {
  reset();
  assert.equal(getPreferredProvider(), null);
});

test('persists every valid provider and returns it', () => {
  reset();
  for (const provider of PROVIDERS) {
    assert.equal(setPreferredProvider(provider), true);
    assert.equal(getPreferredProvider(), provider);
    assert.equal(store.get(KEY), provider);
  }
});

test('returns to Automatic and clears stored choice', () => {
  reset();
  assert.equal(setPreferredProvider('anikoto'), true);
  assert.equal(setPreferredProvider(null), true);
  assert.equal(getPreferredProvider(), null);
  assert.equal(store.has(KEY), false);
  assert.equal(setPreferredProvider(null), true);
});

test('ignores missing, invalid and stale stored values', () => {
  reset();
  for (const value of ['', 'unknown-provider', ' anikoto', 'ANIKOTO', 'null', '{', 'removed-from-providers']) {
    store.set(KEY, value);
    assert.equal(getPreferredProvider(), null, `expected ${JSON.stringify(value)} to be rejected`);
  }
  assert.equal(setPreferredProvider('reanime'), true);
  assert.equal(getPreferredProvider(), 'reanime');
});

test('rejects invalid setter input without overwriting the saved provider', () => {
  reset();
  assert.equal(setPreferredProvider('kaa'), true);
  for (const value of ['unknown-provider', '', ' kaa', 123, undefined, {}]) {
    assert.equal(setPreferredProvider(value), false);
    assert.equal(getPreferredProvider(), 'kaa');
    assert.equal(store.get(KEY), 'kaa');
  }
});

test('reports storage read and write failures instead of claiming success', () => {
  reset();
  faults.get = true;
  assert.equal(getPreferredProvider(), null);
  assert.equal(settingEnabled('megu.autoSync', true), true);
  faults.get = false;

  faults.set = true;
  assert.equal(setPreferredProvider('anikoto'), false);
  assert.equal(store.has(KEY), false);
  faults.set = false;

  assert.equal(setPreferredProvider('anikoto'), true);
  faults.set = true;
  assert.equal(setPreferredProvider('animegg'), false);
  assert.equal(store.get(KEY), 'anikoto');
  faults.set = false;

  faults.remove = true;
  assert.equal(setPreferredProvider(null), false);
  assert.equal(store.get(KEY), 'anikoto');
  faults.remove = false;

  faults.silentSet = true;
  assert.equal(setPreferredProvider('animegg'), false);
  faults.silentSet = false;

  store.set(KEY, 'anikoto');
  faults.silentRemove = true;
  assert.equal(setPreferredProvider(null), false);
  assert.equal(store.get(KEY), 'anikoto');
  faults.silentRemove = false;
});
