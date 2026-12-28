import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { AI } from '../server/ai.js';
import { createApp } from '../server/app.js';
import { Store } from '../server/store.js';
import { Syncer } from '../server/sync.js';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));

test('capture and plan through Claude, and nothing typed is lost when Claude fails', async (t) => {
  let reply, status = 200, sent;
  const claude = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    sent = JSON.parse(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200
      ? { id: 'm', type: 'message', role: 'assistant', model: sent.model, content: [{ type: 'text', text: JSON.stringify(reply) }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
      : { type: 'error', error: { type: 'authentication_error', message: 'no' } }));
  });
  const store = new Store(null), ai = new AI(store);
  ai.client = new Anthropic({ apiKey: 'test', baseURL: await listen(claude), maxRetries: 0 });
  const app = createApp({ store, ai, syncer: new Syncer(store) });
  const base = await listen(app);
  t.after(() => { claude.close(); app.close(); });
  const post = async (path, body) => (await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

  reply = { reply: 'Added.', actions: [{ type: 'create', task_id: null, title: 'Email Sam', notes: null, due: '2035-01-05', start: null, estimate_minutes: 15, priority: 'high', list: null, subtasks: null, clear: [] }] };
  assert.equal((await post('/api/capture', { text: 'email sam' })).reply, 'Added.');
  const [task] = store.tasks;
  assert.deepEqual([task.title, task.due, task.priority, task.estimate], ['Email Sam', '2035-01-05', 3, 15]);
  assert.equal(sent.output_config.format.type, 'json_schema');
  assert.equal(sent.fallbacks, 'default');

  reply = { summary: 'Light day.', items: [{ task_id: task.id, minutes: 20, not_before: '10:00', reason: 'Due' }, { task_id: 'made-up', minutes: 30, not_before: null, reason: '' }] };
  const plan = await post('/api/plan', { date: '2035-01-04' });
  assert.equal(plan.placed.length, 1);
  assert.equal(new Date(plan.placed[0].start).getHours(), 10);
  assert.equal(task.start, null); // nothing moves until the plan is accepted

  reply = { steps: ['Draft', 'Send'], total_minutes: 20 };
  await post(`/api/tasks/${task.id}/breakdown`, {});
  assert.deepEqual(task.subtasks.map((s) => s.title), ['Draft', 'Send']);

  status = 401;
  const failed = await post('/api/capture', { text: 'Buy milk' });
  assert.match(failed.notice, /rejected/);
  assert.equal(store.tasks[1].title, 'Buy milk');
});
