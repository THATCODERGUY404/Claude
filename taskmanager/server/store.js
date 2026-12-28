// Task storage: one JSON file, written atomically. Credentials live in a separate 0600 file.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_SETTINGS = { dayStart: '09:00', dayEnd: '18:00', alertMinutes: 10, timezone: null };
const CONTENT = ['title', 'notes', 'priority', 'estimate', 'due', 'start', 'done', 'doneAt', 'list', 'subtasks', 'onCalendar'];

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.version = Date.now();
    this.onChange = () => {};
    this.undos = new Map();
    if (dir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.data = this.#read('tasks.json') ?? {};
    this.data.tasks ??= [];
    this.data.tombstones ??= [];
    this.data.events ??= [];
    this.data.settings = { ...DEFAULT_SETTINGS, ...this.data.settings };
    this.secrets = this.#read('credentials.json') ?? {};
  }

  #read(name) {
    if (!this.dir) return null;
    const file = path.join(this.dir, name);
    // A corrupt file must stop startup: carrying on would overwrite the user's tasks.
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  }
  #write(name, value) {
    if (!this.dir) return;
    const file = path.join(this.dir, name);
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 1), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }
  save() { this.version++; this.#write('tasks.json', this.data); }
  saveSecrets() { this.version++; this.#write('credentials.json', this.secrets); }

  get tasks() { return this.data.tasks; }
  get settings() { return this.data.settings; }
  find(id) { return this.tasks.find((t) => t.id === id); }

  create(fields = {}) {
    const id = randomUUID();
    const now = new Date().toISOString();
    const task = {
      id, uid: `daybreak-${id}`, title: 'Untitled', notes: '', priority: 0, estimate: null, due: null, start: null,
      done: false, doneAt: null, list: '', subtasks: [], onCalendar: true, sync: null, createdAt: now,
    };
    this.tasks.push(task);
    this.update(task, fields);
    return task;
  }

  update(task, fields) {
    for (const k of CONTENT) if (fields[k] !== undefined) task[k] = fields[k];
    if (fields.done !== undefined) task.doneAt = fields.done ? (fields.doneAt ?? new Date().toISOString()) : null;
    // Giving a task a date again puts it back on the calendar, even if its event was deleted there.
    if (fields.onCalendar === undefined && (fields.start || fields.due)) task.onCalendar = true;
    this.save();
    this.onChange();
    return task;
  }

  remove(id) {
    const i = this.tasks.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [task] = this.tasks.splice(i, 1);
    if (task.sync) this.data.tombstones.push({ uid: task.uid, href: task.sync.href, etag: task.sync.etag });
    this.save();
    this.onChange();
  }

  /** Runs fn, and returns a token that puts back every task it touched. */
  undoable(fn) {
    const before = new Map(this.tasks.map((t) => [t.id, structuredClone(t)]));
    const result = fn();
    const changes = [];
    for (const t of this.tasks) {
      const old = before.get(t.id);
      if (!old) changes.push({ id: t.id, old: null });
      else if (JSON.stringify(old) !== JSON.stringify(t)) changes.push({ id: t.id, old });
    }
    for (const [id, old] of before) if (!this.find(id)) changes.push({ id, old });
    const token = randomUUID();
    this.undos.set(token, changes);
    if (this.undos.size > 20) this.undos.delete(this.undos.keys().next().value);
    return { result, undo: changes.length ? token : null };
  }

  undo(token) {
    const changes = this.undos.get(token);
    if (!changes) return false;
    this.undos.delete(token);
    for (const { id, old } of changes) {
      const current = this.find(id);
      if (!old) this.remove(id);
      else if (current) this.update(current, Object.fromEntries(CONTENT.map((k) => [k, old[k]])));
      // The deleted event's UID may already be on its way out of the calendar, so come back as a new event.
      else this.tasks.push({ ...old, uid: `daybreak-${randomUUID()}`, sync: null });
    }
    this.save();
    this.onChange();
    return true;
  }
}
