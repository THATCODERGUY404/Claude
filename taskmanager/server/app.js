import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AIUnavailable } from './ai.js';
import { ICLOUD } from './dav.js';
import { applyActions, PlanDate, PlanItems, SettingsPatch, steps, TaskPatch } from './fields.js';
import { quickAdd } from './quickadd.js';
import { at, busyBlocks, candidates, place, simplePlan } from './schedule.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const digest = (s) => createHash('sha256').update(s).digest();

export function createApp({ store, syncer, ai, password }) {
  const find = (id) => store.find(id) ?? (() => { throw new HttpError(404, 'That task no longer exists.'); })();
  const view = () => ({
    version: store.version,
    tasks: store.tasks.map(({ sync, uid, ...t }) => ({ ...t, synced: !!sync })),
    events: store.data.events,
    settings: store.settings,
    calendar: { ...syncer.status, connected: syncer.connected, account: store.secrets.calendar?.username ?? null },
    aiKey: !!(store.secrets.anthropicKey || process.env.ANTHROPIC_API_KEY),
  });

  const routes = {
    'GET /api/state': (_, __, url) => (url.searchParams.get('v') === String(store.version) ? { unchanged: true } : view()),
    'POST /api/tasks': (body) => {
      const { result, undo } = store.undoable(() => store.create(TaskPatch.required({ title: true }).parse(body)));
      return { id: result.id, undo };
    },
    'PATCH /api/tasks/:id': (body, id) => ({ undo: store.undoable(() => store.update(find(id), TaskPatch.parse(body))).undo }),
    'DELETE /api/tasks/:id': (_, id) => ({ undo: store.undoable(() => store.remove(find(id).id)).undo }),
    'POST /api/undo': ({ token }) => { if (!store.undo(token)) throw new HttpError(410, "That can't be undone any more."); return {}; },

    'POST /api/capture': async (body) => {
      const text = z.string().trim().min(1).max(5000).parse(body.text);
      let answer;
      try { answer = await ai.capture(text); } catch (e) {
        if (!(e instanceof AIUnavailable)) throw e;
        // Never lose what was typed. Long text is still kept whole, in the notes.
        const fields = quickAdd(text);
        if (fields.title.length > 200) { fields.notes = text; fields.title = `${fields.title.slice(0, 197)}…`; }
        const { undo } = store.undoable(() => store.create(fields));
        return { reply: `Added “${fields.title}”.`, notice: e.message, undo };
      }
      const { result: skipped, undo } = store.undoable(() => applyActions(store, answer.actions));
      return { reply: answer.reply, notice: skipped ? `${skipped} suggested change(s) couldn't be applied.` : null, undo };
    },

    'POST /api/plan': async (body) => {
      const date = PlanDate.parse(body.date);
      const now = new Date();
      const pool = candidates(store.tasks, now);
      const { settings } = store;
      const busyNow = () => busyBlocks(date, store.data.events, store.tasks, new Set(pool.map((t) => t.id)));
      if (!pool.length) return { summary: 'Nothing is waiting to be scheduled.', placed: [], unplaced: [] };
      const open = Math.max(+at(date, settings.dayStart), +now), close = +at(date, settings.dayEnd);
      let cursor = open, free = 0;
      for (const [s, e] of busyNow()) { free += Math.max(0, Math.min(s, close) - cursor); cursor = Math.max(cursor, e); }
      free = Math.round((free + Math.max(0, close - cursor)) / 60000);
      if (free < 15) return { summary: 'No free working time is left that day.', placed: [], unplaced: [] };

      let summary, items, notice = null;
      try {
        const plan = await ai.plan(date, pool, free);
        summary = plan.summary;
        const seen = new Set();
        items = plan.items.filter((i) => pool.some((t) => t.id === i.task_id) && !seen.has(i.task_id) && seen.add(i.task_id)).map((i) => ({
          taskId: i.task_id, minutes: Math.min(240, Math.max(15, Math.round(i.minutes / 15) * 15 || 30)),
          notBefore: /^([01]\d|2[0-3]):[0-5]\d$/.test(i.not_before) ? i.not_before : null, reason: i.reason,
        }));
      } catch (e) {
        if (!(e instanceof AIUnavailable)) throw e;
        summary = 'Ordered by due date, then priority.';
        notice = e.message;
        items = simplePlan(pool, date);
      }
      return { summary, notice, ...place({ date, items, busy: busyNow(), settings }) };
    },
    'POST /api/plan/apply': (body) => {
      const items = PlanItems.parse(body.items);
      return { undo: store.undoable(() => {
        for (const i of items) { const t = store.find(i.taskId); if (t && !t.done) store.update(t, { start: i.start, estimate: i.minutes }); }
      }).undo };
    },
    'POST /api/tasks/:id/breakdown': async (_, id) => {
      let plan;
      try { plan = await ai.breakdown(find(id)); } catch (e) { throw e instanceof AIUnavailable ? new HttpError(503, e.message) : e; }
      const task = find(id);
      const fields = TaskPatch.parse({
        subtasks: [...task.subtasks, ...steps(plan.steps)],
        ...(!task.estimate && { estimate: Math.min(1440, Math.max(5, Math.round(plan.total_minutes) || 30)) }),
      });
      return { undo: store.undoable(() => store.update(task, fields)).undo };
    },

    'POST /api/settings': (body) => {
      const { anthropicKey, ...rest } = body;
      const patch = SettingsPatch.parse(rest);
      const next = { ...store.settings, ...patch };
      if (next.dayStart >= next.dayEnd) throw new HttpError(400, 'The working day has to end after it starts.');
      if (anthropicKey !== undefined) {
        store.secrets.anthropicKey = z.string().trim().max(500).parse(anthropicKey) || undefined;
        store.saveSecrets();
      }
      if (patch.timezone) process.env.TZ = patch.timezone;
      store.data.settings = next;
      store.save();
      return {};
    },
    'POST /api/calendar/connect': async (body) => {
      const credentials = z.object({
        username: z.string().trim().min(1), password: z.string().trim().min(1),
        serverUrl: z.string().trim().transform((s) => s || ICLOUD).pipe(z.url({ protocol: /^https?$/ })),
      }).parse(body);
      try { await syncer.link(credentials); } catch (e) { throw new HttpError(400, e.message); }
      await syncer.run();
      return {};
    },
    'POST /api/calendar/disconnect': () => { syncer.unlink(); return {}; },
    'POST /api/calendar/sync': async () => { await syncer.run(); return {}; },
  };

  function guard(req) {
    const host = req.headers.host ?? '';
    if (password) {
      const given = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().replace(/^[^:]*:/, '');
      if (!timingSafeEqual(digest(given), digest(password))) throw new HttpError(401, 'Password required.');
    } else if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) {
      throw new HttpError(403, 'Open Daybreak at http://localhost.'); // blocks DNS-rebinding pages
    }
    if (req.method !== 'GET') {
      const { origin } = req.headers;
      if (origin && (!URL.canParse(origin) || new URL(origin).host !== host)) throw new HttpError(403, 'Cross-site request refused.');
      if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
    }
  }
  async function readBody(req) {
    const chunks = []; let size = 0;
    for await (const c of req) { if ((size += c.length) > 1e6) throw new HttpError(413, 'Too large.'); chunks.push(c); }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw new HttpError(400, 'Bad JSON.'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send a JSON object.');
    return body;
  }

  return http.createServer(async (req, res) => {
    const headers = {
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    };
    const send = (status, type, body, extra) => { res.writeHead(status, { ...headers, 'content-type': type, ...extra }); res.end(body); };
    try {
      guard(req);
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        const [, id, tail = ''] = /^\/api\/tasks\/([\w-]+)(\/\w+)?$/.exec(url.pathname) ?? [];
        const route = routes[`${req.method} ${id ? `/api/tasks/:id${tail}` : url.pathname}`];
        if (!route) throw new HttpError(404, 'Not found.');
        const body = req.method === 'POST' || req.method === 'PATCH' ? await readBody(req) : {};
        return send(200, 'application/json', JSON.stringify(await route(body, id, url)));
      }
      const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
      if (req.method !== 'GET' || !file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !TYPES[path.extname(file)]) throw new HttpError(404, 'Not found.');
      send(200, TYPES[path.extname(file)], fs.readFileSync(file));
    } catch (e) {
      const status = e instanceof z.ZodError ? 400 : e.status ?? 500;
      if (status === 500) console.error(e);
      const message = e instanceof z.ZodError ? `Check the value for ${e.issues[0].path.join('.') || 'that field'}: ${e.issues[0].message}` : status === 500 ? 'Something went wrong. See the server log.' : e.message;
      send(status, 'application/json', JSON.stringify({ error: message }), status === 401 ? { 'www-authenticate': 'Basic realm="Daybreak"' } : {});
    }
  });
}
