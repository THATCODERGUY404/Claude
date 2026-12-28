// End-to-end check against a real CalDAV server.
//   pip install radicale
//   python3 -m radicale --auth-type htpasswd --auth-htpasswd-filename users --auth-htpasswd-encryption plain --storage-filesystem-folder /tmp/rad
//   CALDAV_URL=http://localhost:5232 CALDAV_USER=me CALDAV_PASS=pw node tests/live-caldav.mjs
import assert from 'node:assert/strict';
import { connectDav } from '../server/dav.js';
import { Store } from '../server/store.js';
import { Syncer } from '../server/sync.js';

const credentials = { serverUrl: process.env.CALDAV_URL, username: process.env.CALDAV_USER, password: process.env.CALDAV_PASS };
await assert.rejects(connectDav({ ...credentials, password: 'wrong' }), /refused/);
const store = new Store(null), syncer = new Syncer(store, connectDav);
await syncer.link(credentials);
const sync = async () => { await syncer.run(); assert.equal(syncer.status.error, null); };
await sync();
for (const t of [...store.tasks]) store.remove(t.id);
await sync();

const phone = await connectDav(credentials); // stands in for Apple Calendar on another device
const cal = (await phone.calendars()).find((c) => c.name === 'Daybreak');
const remote = () => phone.list(cal);
const start = new Date(Date.now() + 864e5); start.setMilliseconds(0);
const task = store.create({ title: 'Déjà vu ☕', start: start.toISOString(), estimate: 45, notes: 'line 1\nline 2' });
store.create({ title: 'Due only', due: '2031-01-02' });
await sync();
let objects = await remote();
assert.equal(objects.length, 2);
let o = objects.find((x) => x.ics.includes('☕'));
await phone.update(o.href, o.etag, o.ics.replace('Déjà vu', 'Renamed'));
store.update(task, { estimate: 90 });
await sync();
assert.equal(task.title, 'Renamed ☕'); assert.equal(task.estimate, 90);
o = (await remote()).find((x) => x.ics.includes('☕'));
await phone.remove(o.href, o.etag);
await sync();
assert.equal(task.start, null); assert.equal((await remote()).length, 1);
for (const t of [...store.tasks]) store.remove(t.id);
await sync();
assert.equal((await remote()).length, 0);
console.log('live CalDAV checks passed');
