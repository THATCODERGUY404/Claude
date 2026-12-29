import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { AIUnavailable } from '../server/ai.js';
import { Store } from '../server/store.js';
import { Syncer } from '../server/sync.js';

async function run(t, store, password) {
  const ai = { capture: async () => { throw new AIUnavailable('off'); } };
  const app = createApp({ store, ai, password, syncer: new Syncer(store) });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  t.after(() => app.close());
  return (path, body, headers = {}) => fetch(`http://127.0.0.1:${app.address().port}${path}`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
}

test('the API needs a session; changing the password ends it', async (t) => {
  const store = new Store(null);
  const call = await run(t, store, 'long-password');
  assert.equal((await call('/healthz')).status, 200);
  assert.equal((await call('/')).status, 200);
  assert.equal((await call('/api/state')).status, 401);
  assert.equal((await call('/api/capture', { text: 'x' })).status, 401);
  assert.equal((await call('/api/login', { password: 'nope' })).status, 401);
  assert.equal((await call('/api/login', {})).status, 401);
  const res = await call('/api/login', { password: 'long-password' }, { 'x-forwarded-proto': 'https' });
  const set = res.headers.get('set-cookie');
  assert.match(set, /HttpOnly.*Secure/);
  const cookie = set.split(';')[0];
  assert.equal((await call('/api/state', null, { cookie })).status, 200);
  assert.equal((await call('/api/state', null, { cookie: cookie.replace(/=\d/, '=9') })).status, 401);
  const other = await run(t, store, 'other-password');
  assert.equal((await other('/api/state', null, { cookie })).status, 401);
});

test('guessing locks sign-in but not devices already signed in', async (t) => {
  const call = await run(t, new Store(null), 'long-password');
  const cookie = (await call('/api/login', { password: 'long-password' })).headers.get('set-cookie').split(';')[0];
  for (let i = 0; i < 20; i++) await call('/api/login', { password: 'x' });
  assert.equal((await call('/api/login', { password: 'long-password' })).status, 429);
  assert.equal((await call('/api/state', null, { cookie })).status, 200);
});

test('a change sent twice with one request id happens once', async (t) => {
  const store = new Store(null);
  const call = await run(t, store);
  const headers = { 'x-request-id': 'abc' };
  await Promise.all([call('/api/capture', { text: 'Buy milk' }, headers), call('/api/capture', { text: 'Buy milk' }, headers)]);
  await call('/api/capture', { text: 'Buy milk' }, headers);
  assert.equal(store.tasks.length, 1);
});
