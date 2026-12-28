// Two-way sync between tasks and a dedicated "Daybreak" calendar, plus read-only import of the other calendars.
//
// Each synced task remembers `base`: the title/notes/done/time both sides last agreed on. Comparing each side
// with it shows who changed what, so edits to different fields on both sides are both kept. If both sides
// changed the same field, the edit made in Daybreak wins.
import { CALENDAR_NAME } from './dav.js';
import { expandEvents, project, readTaskEvent, unproject, writeTaskEvent } from './ics.js';

const FIELDS = ['title', 'notes', 'done', 'when'];
const same = (a, b) => FIELDS.every((f) => a?.[f] === b?.[f]);
const pick = (o) => Object.fromEntries(FIELDS.map((f) => [f, o[f]]));

export class Syncer {
  constructor(store, connect) {
    this.store = store;
    this.connect = connect;
    this.dav = null;
    this.cache = new Map();
    this.generation = 0;
    this.status = { state: 'off', error: null, lastSync: null };
  }

  get connected() { return !!this.store.secrets.calendar; }

  async link(credentials) {
    const dav = await this.connect(credentials);
    let calendars = await dav.calendars();
    let target = calendars.find((c) => c.name === CALENDAR_NAME);
    if (!target) {
      let cause;
      try { await dav.makeCalendar(); } catch (e) { cause = e; }
      calendars = await dav.calendars();
      target = calendars.find((c) => c.name === CALENDAR_NAME);
      if (!target) throw new Error(`Signed in, but couldn't create a calendar. In Apple Calendar, add an iCloud calendar named "${CALENDAR_NAME}", then connect again.`, { cause });
    }
    this.unlink();
    this.dav = dav;
    this.store.secrets.calendar = { ...credentials, calendarUrl: target.url };
    this.store.saveSecrets();
  }

  unlink() {
    this.generation++;
    this.dav = null;
    this.cache.clear();
    delete this.store.secrets.calendar;
    this.store.saveSecrets();
    for (const t of this.store.tasks) t.sync = null;
    this.store.data.tombstones = [];
    this.store.data.events = [];
    this.store.save();
    this.status = { state: 'off', error: null, lastSync: null };
  }

  /** Runs a sync; calls made while one is running share a single follow-up run. */
  run() {
    if (!this.connected) return Promise.resolve();
    if (!this.running) return (this.running = this.#safeRun().finally(() => { this.running = null; }));
    return (this.queued ??= this.running.then(() => { this.queued = null; return this.run(); }));
  }

  async #safeRun() {
    const generation = this.generation;
    this.status = { ...this.status, state: 'syncing' };
    this.store.version++;
    let error = null;
    try { await this.#sync(generation); } catch (e) { error = e; this.dav = null; }
    if (generation !== this.generation) return;
    this.status = error
      ? { ...this.status, state: 'error', error: error.message }
      : { state: 'ok', error: null, lastSync: new Date().toISOString() };
    if (error) console.error('Sync failed:', error.message);
    this.store.version++;
  }

  async #sync(generation) {
    const { store } = this;
    // Disconnecting mid-sync must not let old results land in the new state.
    const live = (value) => { if (generation !== this.generation) throw new Error('Sync cancelled'); return value; };
    const { calendarUrl, ...credentials } = store.secrets.calendar;
    const dav = this.dav ?? live(await this.connect(credentials));
    this.dav = dav;
    const calendars = live(await dav.calendars());
    const target = calendars.find((c) => c.url === calendarUrl);
    if (!target) throw new Error(`The "${CALENDAR_NAME}" calendar is gone. Disconnect and connect again to make a new one.`);

    const objects = live(await dav.list(target));
    const repeating = await this.#pull(dav, objects, live);
    const failures = await this.#push(dav, target, live);
    await this.#importEvents(dav, calendars.filter((c) => c !== target), repeating, target, live);
    if (failures.length) throw new Error(`${failures.length} change(s) didn't reach the calendar and will be retried: ${failures[0]}`);
  }

  async #pull(dav, objects, live) {
    const { store } = this;
    const byUid = new Map(store.tasks.map((t) => [t.uid, t]));
    const graves = new Map(store.data.tombstones.map((g) => [g.uid, g]));
    const seen = new Set();
    const repeating = [];
    for (const { href, etag, ics } of objects) {
      let remote;
      try { remote = readTaskEvent(ics); } catch (e) { console.error('Skipped an unreadable event:', e.message); continue; }
      if (!remote) { repeating.push({ ics }); continue; }
      seen.add(remote.uid);
      const grave = graves.get(remote.uid);
      if (grave) { Object.assign(grave, { href, etag }); continue; }

      let task = byUid.get(remote.uid);
      if (!task) {
        // The task may have been deleted here since the lists above were built.
        if (store.data.tombstones.some((g) => g.uid === remote.uid)) continue;
        task = store.create(unproject(remote));
        task.uid = remote.uid;
      } else if (store.find(task.id)) {
        const base = task.sync?.base;
        const local = project(task);
        const incoming = {};
        if (base) for (const f of FIELDS) if (remote[f] !== base[f] && local[f] === base[f]) incoming[f] = remote[f];
        if (Object.keys(incoming).length) store.update(task, unproject(incoming));
      }
      task.sync = { href, etag, base: pick(remote), raw: ics };
    }
    // Events that vanished: ask for each one by address, so a partial listing can't wipe schedules.
    for (const task of [...store.tasks]) {
      if (!task.sync || seen.has(task.uid)) continue;
      const { href, base } = task.sync;
      if (live(await dav.exists(href))) continue;
      const untouched = same(project(task), base);
      task.sync = null;
      if (untouched) store.update(task, { onCalendar: false, start: null });
    }
    store.save();
    return repeating;
  }

  async #push(dav, target, live) {
    const { store } = this;
    const failures = [];
    const attempt = async (fn) => {
      try { await fn(); } catch (e) {
        live();
        if (e.status === 412) store.onChange(); // changed on the server meanwhile: the next run merges it
        else if (e.status) failures.push(e.message);
        else throw e;
      }
    };
    for (const grave of [...store.data.tombstones]) {
      await attempt(async () => {
        await dav.remove(grave.href, grave.etag);
        live();
        store.data.tombstones = store.data.tombstones.filter((g) => g !== grave);
      });
    }
    for (const task of [...store.tasks]) {
      const want = project(task);
      const { sync } = task;
      if (sync ? same(want, sync.base) : (!want.when || want.done)) continue;
      await attempt(async () => {
        if (!want.when) {
          await dav.remove(sync.href, sync.etag);
          live();
          task.sync = null;
          return;
        }
        const ics = writeTaskEvent(sync?.raw, task.uid, want, store.settings.alertMinutes);
        const saved = sync ? await dav.update(sync.href, sync.etag, ics) : await dav.create(target, task.uid, ics);
        live();
        task.sync = { ...saved, base: want, raw: ics };
        // Deleted here while the request was in flight.
        if (!store.find(task.id)) {
          store.data.tombstones = store.data.tombstones.filter((g) => g.uid !== task.uid);
          store.data.tombstones.push({ uid: task.uid, ...saved });
          store.onChange();
        }
      });
    }
    store.save();
    return failures;
  }

  async #importEvents(dav, calendars, repeating, target, live) {
    const from = new Date(); from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - 7);
    const to = new Date(from); to.setDate(to.getDate() + 49);
    const read = (objects, extra) => objects.flatMap(({ ics }) => {
      try { return expandEvents(ics, from, to, extra); } catch (e) { console.error('Skipped an unreadable event:', e.message); return []; }
    });
    const events = read(repeating, { calendar: target.name, color: target.color });
    for (const c of calendars) {
      const key = c.ctag && `${c.ctag}|${+from}|${c.name}|${c.color}`;
      let hit = this.cache.get(c.url);
      if (!key || hit?.key !== key) {
        hit = { key, events: read(live(await dav.list(c, { from, to })), { calendar: c.name, color: c.color }) };
        this.cache.set(c.url, hit);
      }
      events.push(...hit.events);
    }
    this.store.data.events = events.sort((a, b) => (a.start < b.start ? -1 : 1));
    this.store.save();
  }
}
