import test from 'node:test';
import assert from 'node:assert/strict';
process.env.TZ = 'America/New_York';
const { Store } = await import('../server/store.js');
const { Syncer } = await import('../server/sync.js');
const { expandEvents, project, readTaskEvent, writeTaskEvent } = await import('../server/ics.js');
const { busyBlocks, place } = await import('../server/schedule.js');
const { quickAdd } = await import('../server/quickadd.js');
const { applyActions, TaskPatch } = await import('../server/fields.js');

const T = '2030-05-06T14:00:00.000Z';
const ev = (uid, title, extra = 'DTSTART:20300506T140000Z\r\nDTEND:20300506T150000Z') =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:${title}\r\n${extra}\r\nEND:VEVENT\r\nEND:VCALENDAR`;

function fakeServer() {
  const objects = new Map(); let n = 0;
  const cal = { url: 'https://x/cal/', name: 'Daybreak', color: null, ctag: null };
  const fail = (status) => { throw Object.assign(new Error(`HTTP ${status}`), { status }); };
  const s = {
    objects, writes: 0, hide: false, hook: null,
    put(href, ics) { objects.set(href, { href, etag: `e${++n}`, ics }); },
    edit(fn) { const [o] = objects.values(); s.put(o.href, fn(o.ics)); },
    dav: {
      calendars: async () => [cal],
      list: async () => (s.hide ? [] : [...objects.values()]),
      exists: async (h) => objects.has(h),
      create: async (c, uid, ics) => { s.writes++; const h = c.url + uid; await s.hook?.(); s.put(h, ics); return { href: h, etag: objects.get(h).etag }; },
      update: async (h, etag, ics) => { s.writes++; if (objects.get(h)?.etag !== etag) fail(412); s.put(h, ics); return { href: h, etag: objects.get(h).etag }; },
      remove: async (h) => { s.writes++; objects.delete(h); },
    },
  };
  return s;
}
async function setup() {
  const store = new Store(null), server = fakeServer();
  const syncer = new Syncer(store, async () => server.dav);
  await syncer.link({ username: 'a', password: 'b' });
  const sync = async () => { await syncer.run(); assert.equal(syncer.status.error, null); };
  return { store, server, syncer, sync, only: () => [...server.objects.values()][0] };
}

test('a scheduled task becomes an event, and an idle sync writes nothing', async () => {
  const { store, server, sync, only } = await setup();
  store.create({ title: 'Write, report; now', notes: 'a\nb', start: T, estimate: 45 });
  store.create({ title: 'No date' });
  await sync();
  assert.equal(server.objects.size, 1);
  assert.deepEqual({ ...readTaskEvent(only().ics), uid: 0 }, { uid: 0, title: 'Write, report; now', notes: 'a\nb', done: false, when: `T|${T}|45` });
  await sync(); await sync();
  assert.equal(server.writes, 1);
});

test('edits in Apple Calendar come back; different fields on both sides merge; same field prefers Daybreak', async () => {
  const { store, server, sync, only } = await setup();
  const t = store.create({ title: 'A', start: T });
  await sync();
  server.edit((s) => s.replace('SUMMARY:A', 'SUMMARY:B').replace('END:VEVENT', 'LOCATION:Cafe\r\nEND:VEVENT'));
  store.update(t, { start: '2030-05-07T14:00:00.000Z' });
  await sync();
  assert.equal(t.title, 'B');
  assert.match(only().ics, /20300507T140000Z/);
  assert.match(only().ics, /LOCATION:Cafe/);
  server.edit((s) => s.replace('SUMMARY:B', 'SUMMARY:theirs'));
  store.update(t, { title: 'mine' });
  await sync();
  assert.equal(readTaskEvent(only().ics).title, 'mine');
  server.edit((s) => s.replace('SUMMARY:mine', 'SUMMARY:✓ mine'));
  await sync();
  assert.equal(t.done, true); assert.equal(t.title, 'mine');
});

test('deleting an event unschedules the task; deleting a task deletes the event', async () => {
  const { store, server, sync } = await setup();
  const t = store.create({ title: 'A', start: T, due: '2030-05-08' });
  await sync();
  server.objects.clear();
  await sync(); await sync();
  assert.equal(server.objects.size, 0);
  assert.equal(t.start, null); assert.equal(t.due, '2030-05-08');
  store.update(t, { start: T });
  await sync();
  assert.equal(server.objects.size, 1);
  store.remove(t.id);
  await sync();
  assert.equal(server.objects.size, 0); assert.equal(store.tasks.length, 0); assert.equal(store.data.tombstones.length, 0);
});

test('an empty listing does not unschedule tasks whose events still exist', async () => {
  const { store, server, sync } = await setup();
  const t = store.create({ title: 'A', start: T });
  await sync();
  server.hide = true; await sync(); server.hide = false;
  assert.equal(t.start, T); await sync(); assert.equal(server.objects.size, 1);
});

test('an event made in the Daybreak calendar becomes one task; repeating ones stay events', async () => {
  const { store, server, sync } = await setup();
  const soon = new Date(Date.now() + 864e5).toISOString().slice(0, 10).replaceAll('-', '');
  server.put('https://x/cal/1', ev('foreign', 'From phone'));
  server.put('https://x/cal/2', ev('rep', 'Standup', `DTSTART:${soon}T140000Z\r\nDTEND:${soon}T141500Z\r\nRRULE:FREQ=DAILY;COUNT=3`));
  await sync(); await sync();
  assert.deepEqual(store.tasks.map((t) => [t.title, t.start, t.estimate]), [['From phone', T, 60]]);
  assert.equal(store.data.events.length, 3);
  assert.equal(server.writes, 0);
});

test('a task deleted while its event is being created leaves nothing behind', async () => {
  const { store, server, sync } = await setup();
  const t = store.create({ title: 'A', start: T });
  server.hook = async () => store.remove(t.id);
  await sync(); server.hook = null; await sync();
  assert.equal(server.objects.size, 0); assert.equal(store.tasks.length, 0);
});

test('a lost create response does not duplicate the event', async () => {
  const { store, server, sync } = await setup();
  const t = store.create({ title: 'A', start: T });
  await sync(); t.sync = null; await sync();
  assert.equal(server.objects.size, 1); assert.equal(store.tasks.length, 1);
});

test('due-only tasks are all-day, and can switch to timed and back', () => {
  const day = writeTaskEvent(null, 'u', project({ title: 'x', due: '2030-05-06', onCalendar: true }), 10);
  assert.match(day, /DTSTART;VALUE=DATE:20300506/); assert.match(day, /DTEND;VALUE=DATE:20300507/); assert.doesNotMatch(day, /VALARM/);
  const timed = writeTaskEvent(day, 'u', project({ title: 'x', start: T, onCalendar: true }), 10);
  assert.match(timed, /DTSTART:20300506T140000Z/); assert.match(timed, /TRIGGER:-PT10M/);
  assert.equal(readTaskEvent(writeTaskEvent(timed, 'u', project({ title: 'x', due: '2030-05-06', onCalendar: true }), 10)).when, 'D|2030-05-06');
});

test('repeating events expand with moved and skipped days', () => {
  const ics = ev('r', 'Daily', 'DTSTART:20300506T140000Z\r\nDTEND:20300506T150000Z\r\nRRULE:FREQ=DAILY;COUNT=4\r\nEXDATE:20300507T140000Z')
    .replace('END:VCALENDAR', 'BEGIN:VEVENT\r\nUID:r\r\nRECURRENCE-ID:20300508T140000Z\r\nSUMMARY:Moved\r\nDTSTART:20300508T180000Z\r\nDTEND:20300508T190000Z\r\nEND:VEVENT\r\nEND:VCALENDAR');
  const out = expandEvents(ics, new Date('2030-05-01'), new Date('2030-06-01'));
  assert.deepEqual(out.map((e) => [e.title, e.start]), [['Daily', T], ['Moved', '2030-05-08T18:00:00.000Z'], ['Daily', '2030-05-09T14:00:00.000Z']]);
});

test('plans avoid busy time and stay inside the working day', () => {
  const events = [{ start: '2030-05-06T09:30:00-04:00', end: '2030-05-06T11:10:00-04:00', busy: true }, { start: '2030-05-06T09:00:00-04:00', end: '2030-05-06T17:00:00-04:00', busy: false }];
  const { placed, unplaced } = place({
    date: '2030-05-06', busy: busyBlocks('2030-05-06', events, []), settings: { dayStart: '09:00', dayEnd: '13:00' }, now: new Date('2030-05-01'),
    items: [{ taskId: 'a', minutes: 60 }, { taskId: 'b', minutes: 30 }, { taskId: 'c', minutes: 60 }],
  });
  assert.deepEqual(placed.map((p) => [p.taskId, new Date(p.start).toTimeString().slice(0, 5)]), [['b', '09:00'], ['a', '11:15']]);
  assert.deepEqual(unplaced.map((p) => p.taskId), ['c']);
});

test('quick add works without AI', () => {
  const now = new Date('2030-05-06T09:00:00-04:00');
  assert.deepEqual(quickAdd('Call mom tomorrow at 3pm', now), { title: 'Call mom', start: '2030-05-07T19:00:00.000Z' });
  assert.deepEqual(quickAdd('File taxes by Friday', now), { title: 'File taxes', due: '2030-05-10' });
  assert.deepEqual(quickAdd('Buy milk', now), { title: 'Buy milk' });
});

test('AI actions are validated, and undo reverses creates, edits and deletes', () => {
  const store = new Store(null);
  const a = store.create({ title: 'A' }), b = store.create({ title: 'B' });
  const base = { task_id: null, title: null, notes: null, due: null, start: null, estimate_minutes: null, priority: null, list: null, subtasks: null, clear: [] };
  const { result, undo } = store.undoable(() => applyActions(store, [
    { ...base, type: 'create', title: 'C', start: '2030-05-06T10:00', priority: 'high', estimate_minutes: 20 },
    { ...base, type: 'update', task_id: a.id, due: '2030-05-09' }, { ...base, type: 'delete', task_id: b.id },
    { ...base, type: 'update', task_id: 'nope' }, { ...base, type: 'create', title: 'bad', due: '2030-02-31' },
  ]));
  assert.equal(result, 2);
  assert.equal(store.tasks.find((t) => t.title === 'C').start, T);
  assert.equal(a.due, '2030-05-09');
  store.undo(undo);
  assert.deepEqual(store.tasks.map((t) => [t.title, t.due]), [['A', null], ['B', null]]);
  assert.throws(() => TaskPatch.parse({ uid: 'x' }));
});
