const $ = (s) => document.querySelector(s);
const HOUR = 56, MIN = 60000;
let server = null, state = null, view = 'today', day = startOfDay(new Date()), proposal = null, dragging = false, stale = false;

/** Builds an element; text always goes in as text, never as HTML. */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k in el && !['list', 'draggable'].includes(k)) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}

// ---- dates
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromYmd = (s) => new Date(`${s}T00:00:00`);
const clock = (d) => new Date(d).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const minutesOf = (t) => t.estimate || 30;
const length = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`);
function dayName(s) {
  const n = Math.round((fromYmd(s) - startOfDay(new Date())) / 864e5);
  if (n === 0) return 'Today'; if (n === 1) return 'Tomorrow'; if (n === -1) return 'Yesterday';
  return fromYmd(s).toLocaleDateString([], n > 0 && n < 7 ? { weekday: 'long' } : { weekday: 'short', day: 'numeric', month: 'short' });
}

// ---- this device's copy: what was last seen, and changes still waiting to be sent
const saved = {
  read(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
  write(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or off */ } },
};
let outbox = saved.read('outbox') ?? [];
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => pad(b.toString(16))).join('');

// ---- server
class Offline extends Error {}
let online = true;
function setOnline(value) {
  online = value;
  const n = outbox.length;
  $('#offline').hidden = online && !n;
  $('#offline').textContent = `${online ? 'Sending' : "You're offline."}${n ? ` ${n} change${n > 1 ? 's' : ''}${online ? '…' : ' will be sent when you reconnect.'}` : ' Showing your last saved tasks.'}`;
}
async function api(method, path, body, id = newId()) {
  let res, data;
  try {
    res = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(method !== 'GET' && { 'x-request-id': id }) }, body: body && JSON.stringify(body) });
    data = await res.json(); // the host answers with a web page, not JSON, while the app restarts
  } catch { setOnline(false); throw new Offline("Can't reach Daybreak. Check your connection."); }
  setOnline(true);
  if (res.status === 401 && path !== '/api/login') openLogin();
  if (!res.ok) throw Object.assign(new Error(data.error ?? 'Something went wrong.'), { status: res.status });
  return data;
}
/** Sends a change, or keeps it for later when there's no connection. Returns null if it was kept. */
async function send(method, path, body) {
  const item = { id: newId(), method, path, body };
  if (!outbox.length) {
    try { return await api(method, path, body, item.id); } catch (e) { if (!(e instanceof Offline)) throw e; }
  }
  outbox.push(item);
  saved.write('outbox', outbox);
  setOnline(online);
  if (state) render();
  if (online) flush();
  return null;
}
let flushing = false;
async function flush() {
  if (flushing || !outbox.length) return;
  flushing = true;
  try {
    while (outbox.length) {
      const item = outbox[0];
      try { await api(item.method, item.path, item.body, item.id); } catch (e) {
        if (e instanceof Offline || e.status === 401 || e.status >= 500) return;
        toast(`A change made offline couldn't be saved: ${e.message}`);
      }
      outbox = outbox.filter((x) => x !== item);
      saved.write('outbox', outbox);
      setOnline(online);
    }
    await refresh(true);
  } catch { /* the next poll tries again */ } finally { flushing = false; }
}
/** The server's tasks with waiting changes laid on top. */
function withOutbox(tasks) {
  let out = tasks;
  for (const { id, method, path, body } of outbox) {
    const target = path.split('/')[3];
    if (path === '/api/capture') out = [...out, { id, title: body.text, notes: '', priority: 0, estimate: null, due: today(), start: null, done: false, list: '', subtasks: [], waiting: true }];
    else if (method === 'PATCH') out = out.map((t) => (t.id === target ? { ...t, ...body, ...(body.done && { doneAt: new Date().toISOString() }) } : t));
    else if (method === 'DELETE') out = out.filter((t) => t.id !== target);
  }
  return out;
}

async function refresh(force) {
  const next = await api('GET', `/api/state${server && !force ? `?v=${server.version}` : ''}`);
  if (next.unchanged) return;
  server = next;
  saved.write('state', next);
  if (dragging) stale = true; else render();
}
/** Makes a change, redraws, and offers to undo it. */
async function act(method, path, body, message) {
  try {
    const r = await (method === 'PATCH' || method === 'DELETE' ? send : api)(method, path, body);
    if (!r) return toast('Saved on this device for now.');
    await refresh();
    if (message) toast(message, { undo: r.undo });
    return r;
  } catch (e) { toast(e.message); await refresh(true).catch(() => {}); return null; }
}
const patch = (t, body, message) => act('PATCH', `/api/tasks/${t.id}`, body, message);

let toastTimer;
function toast(text, { notice, undo } = {}) {
  const box = $('#toast');
  box.replaceChildren(h('div', {}, text, notice && h('small', {}, notice)),
    ...(undo ? [h('button', { onclick: () => act('POST', '/api/undo', { token: undo }, 'Undone.') }, 'Undo')] : []));
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, undo || notice ? 9000 : 5000);
}
async function busy(button, label, fn) {
  const old = button.textContent;
  button.disabled = true; button.textContent = label;
  try { return await fn(); } catch (e) { toast(e.message); } finally { button.disabled = false; button.textContent = old; }
}

// ---- views
const dateOf = (t) => (t.start ? ymd(new Date(t.start)) : t.due);
const today = () => ymd(new Date());
const isLate = (t) => !t.done && ((t.due && t.due < today()) || (t.start && +new Date(t.start) + minutesOf(t) * MIN < Date.now()));
const inToday = (t) => !t.done && (isLate(t) || (dateOf(t) && dateOf(t) <= today()) || (t.due && t.due <= today()));
const VIEWS = {
  today: ['Today', inToday],
  upcoming: ['Upcoming', (t) => !t.done && !inToday(t) && dateOf(t)],
  someday: ['No date', (t) => !t.done && !dateOf(t)],
  all: ['All tasks', (t) => !t.done],
  done: ['Done', (t) => t.done],
};
const viewOf = (key) => VIEWS[key] ?? [key.slice(5), (t) => !t.done && t.list === key.slice(5)];
const order = (a, b) => (dateOf(a) ?? '9').localeCompare(dateOf(b) ?? '9') || (a.start ?? '9').localeCompare(b.start ?? '9') || b.priority - a.priority;

function render() {
  state = { ...server, tasks: withOutbox(server.tasks) };
  const lists = [...new Set(state.tasks.filter((t) => !t.done && t.list).map((t) => t.list))].sort();
  if (view.startsWith('list:') && !lists.includes(view.slice(5))) view = 'today';
  const button = (key) => {
    const [name, test] = viewOf(key);
    return h('button', { 'aria-current': String(view === key), onclick: () => { view = key; render(); } },
      h('span', {}, name), key !== 'done' && h('span', { className: 'n' }, String(state.tasks.filter(test).length || '')));
  };
  $('#views').replaceChildren(...Object.keys(VIEWS).map(button), ...(lists.length ? [h('h3', {}, 'Lists')] : []), ...lists.map((l) => button(`list:${l}`)));
  renderTasks(); renderDay(); renderSync();
  for (const b of document.querySelectorAll('#panes button')) b.setAttribute('aria-pressed', String(document.body.dataset.pane === b.dataset.pane));
}

function renderTasks() {
  const [name, test] = viewOf(view);
  const tasks = state.tasks.filter(test).sort(view === 'done' ? (a, b) => (b.doneAt ?? '').localeCompare(a.doneAt ?? '') : order);
  const groups = new Map();
  const groupOf = (t) => {
    if (view === 'done') return '';
    if (isLate(t)) return 'Overdue';
    if (view === 'today') return groups.has('Overdue') ? 'Today' : '';
    return dateOf(t) ? dayName(dateOf(t)) : 'No date';
  };
  for (const t of tasks.filter(isLate)) groups.set('Overdue', [...(groups.get('Overdue') ?? []), t]);
  for (const t of tasks.filter((x) => !isLate(x))) { const g = groupOf(t); groups.set(g, [...(groups.get(g) ?? []), t]); }
  const top = $('#tasks').scrollTop;
  $('#tasks').replaceChildren(h('h2', {}, name), ...(tasks.length ? [...groups].flatMap(([g, ts]) => [
    g && g !== name && (groups.size > 1 || g === 'Overdue' || view === 'upcoming') && h('h3', { className: g === 'Overdue' ? 'late' : '' }, g),
    h('div', {}, ts.map(taskRow)),
  ]).filter(Boolean) : [emptyState()]));
  $('#tasks').scrollTop = top;
}
function emptyState() {
  if (!state.tasks.length) return h('div', { className: 'empty' }, h('strong', {}, 'Type your first task above'), 'Try “Email Sam by Friday, and gym tomorrow at 7am for an hour”.');
  const text = { today: 'Nothing due today.', done: 'Finished tasks will show up here.', upcoming: 'Nothing scheduled after today.' };
  return h('div', { className: 'empty' }, text[view] ?? 'Nothing here.');
}
function taskRow(t) {
  const steps = t.subtasks.length;
  const meta = t.waiting ? [h('span', {}, 'Waiting to send')] : [
    t.start && h('span', { className: isLate(t) && !(t.due < today()) ? 'late' : '' }, `${dayName(ymd(new Date(t.start)))} ${clock(t.start)}`),
    t.due && h('span', { className: !t.done && t.due < today() ? 'late' : '' }, `Due ${dayName(t.due).replace(/^(To|Yes)/, (m) => m.toLowerCase())}`),
    t.estimate && h('span', {}, length(t.estimate)),
    steps > 0 && h('span', {}, `${t.subtasks.filter((s) => s.done).length} of ${steps} steps`),
    t.list && !view.startsWith('list:') && h('span', {}, t.list),
  ].filter(Boolean);
  return h('div', {
    className: `task${t.done ? ' done' : ''}${t.waiting ? ' waiting' : ''}`, draggable: String(!t.done && !t.waiting),
    ondragstart: (e) => { e.dataTransfer.setData('text/x-task', t.id); e.dataTransfer.effectAllowed = 'move'; },
  },
  t.waiting ? h('span', { className: 'check' }) : h('button', { className: `check p${t.priority}`, 'aria-label': `${t.done ? 'Reopen' : 'Complete'} ${t.title}`, onclick: () => patch(t, { done: !t.done }, t.done ? 'Reopened.' : `Done: ${t.title}`) }),
  h('button', { className: 'open', onclick: () => (t.waiting ? toast('Waiting for a connection. Dates will be read from it then.') : openEditor(t.id)) }, h('b', {}, t.title), meta.length > 0 && h('span', { className: 'meta' }, meta)));
}

// ---- day timeline
/** Puts overlapping blocks side by side. */
function layout(blocks) {
  blocks.sort((a, b) => a.from - b.from || b.to - a.to);
  let group = [], end = -1;
  const close = () => { const n = Math.max(0, ...group.map((b) => b.col)) + 1; for (const b of group) b.cols = n; group = []; };
  for (const b of blocks) {
    if (b.from >= end) { close(); end = -1; }
    const used = new Set(group.filter((x) => x.to > b.from).map((x) => x.col));
    b.col = 0; while (used.has(b.col)) b.col++;
    group.push(b); end = Math.max(end, b.to);
  }
  close();
  return blocks;
}
function renderDay() {
  const date = ymd(day), next = addDays(day, 1);
  $('#day-title').textContent = Math.abs(day - startOfDay(new Date())) < 2 * 864e5 && dayName(date).match(/day$|Tomorrow/) ? `${dayName(date)}, ${day.toLocaleDateString([], { day: 'numeric', month: 'short' })}` : day.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  $('#today').hidden = date === today();
  const dot = (c) => c && h('span', { className: 'dot', style: { background: c } });
  $('#allday').replaceChildren(
    ...state.events.filter((e) => e.allDay && e.start <= date && e.end > date).map((e) => h('div', { title: e.calendar }, e.title)),
    ...state.tasks.filter((t) => !t.start && t.due === date && !t.done).map((t) => h('button', { onclick: () => openEditor(t.id) }, `Due: ${t.title}`)));

  // Position by wall-clock time, so days when the clocks change still line up with the hour labels.
  const pos = (d) => (d <= day ? 0 : d >= next ? 1440 : d.getHours() * 60 + d.getMinutes());
  const span = (s, e) => { const from = pos(new Date(s)); return { from, to: Math.max(from + 20, pos(new Date(e))) }; };
  const hits = (s, e) => new Date(s) < next && new Date(e) > day;
  const endOf = (s, m) => new Date(+new Date(s) + m * MIN);
  const planned = new Set(proposal?.date === date ? proposal.placed.map((p) => p.taskId) : []);
  const blocks = layout([
    ...state.events.filter((e) => !e.allDay && hits(e.start, e.end)).map((e) => ({ ...span(e.start, e.end), e })),
    ...state.tasks.filter((t) => t.start && !planned.has(t.id) && hits(t.start, endOf(t.start, minutesOf(t)))).map((t) => ({ ...span(t.start, endOf(t.start, minutesOf(t))), t })),
    ...(planned.size ? proposal.placed.map((p) => ({ ...span(p.start, endOf(p.start, p.minutes)), p })) : []),
  ]);
  const el = blocks.map((b) => {
    const start = b.e?.start ?? b.t?.start ?? b.p.start;
    const style = { top: `${b.from / 60 * HOUR}px`, height: `${(b.to - b.from) / 60 * HOUR}px`, left: `${b.col / b.cols * 100}%`, width: `${100 / b.cols}%` };
    const short = b.to - b.from < 40 ? ' short' : '';
    const time = h('small', {}, clock(start));
    if (b.e) return h('div', { className: `block${short}`, style, title: `${b.e.title}\n${b.e.calendar}` }, dot(b.e.color), b.e.title, time);
    if (b.p) return h('div', { className: `block ghost${short}`, style }, state.tasks.find((t) => t.id === b.p.taskId)?.title ?? '', time);
    const node = h('button', { className: `block mine${short}${b.t.done ? ' fin' : ''}`, style, onclick: () => { if (!node.moved) openEditor(b.t.id); } }, b.t.title, time, h('span', { className: 'grip' }));
    node.addEventListener('pointerdown', (e) => dragBlock(e, node, b));
    return node;
  });
  const now = new Date();
  $('#grid').replaceChildren(
    ...Array.from({ length: 24 }, (_, i) => h('div', { className: 'hour' }, h('span', {}, new Date(2000, 0, 1, i).toLocaleTimeString([], { hour: 'numeric' })))),
    ...el, ...(date === today() ? [h('div', { className: 'now', style: { top: `${pos(now) / 60 * HOUR}px` } })] : []));
  renderProposal();
}
const atMinute = (m) => { const d = new Date(day); d.setMinutes(m); return d; };
const snap = (px) => Math.round(px / HOUR * 4) * 15;

function dragBlock(e, node, b) {
  if (e.pointerType !== 'mouse' || e.button) return; // touch scrolls; tap opens the editor
  const resize = e.target.className === 'grip', y = e.clientY, top0 = $('#scroll').scrollTop;
  let delta = 0;
  node.moved = false; dragging = true;
  node.setPointerCapture(e.pointerId);
  node.onpointermove = (m) => {
    delta = snap(m.clientY - y + $('#scroll').scrollTop - top0);
    if (delta) { node.moved = true; node.classList.add('drag'); }
    if (resize) node.style.height = `${Math.max(15, b.to - b.from + delta) / 60 * HOUR}px`;
    else node.style.top = `${Math.min(1425, Math.max(0, b.from + delta)) / 60 * HOUR}px`;
  };
  node.onpointerup = node.onpointercancel = async (u) => {
    node.onpointermove = node.onpointerup = node.onpointercancel = null; dragging = false;
    if (delta && u.type === 'pointerup') {
      await patch(b.t, resize ? { estimate: Math.min(1440, Math.max(15, minutesOf(b.t) + delta)) } : { start: atMinute(Math.min(1425, Math.max(0, b.from + delta))).toISOString() }, resize ? 'Length changed.' : 'Moved.');
    } else if (stale || delta) render();
    stale = false;
  };
}
const grid = $('#grid');
grid.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/x-task')) { e.preventDefault(); grid.classList.add('over'); } });
grid.addEventListener('dragleave', (e) => { if (!grid.contains(e.relatedTarget)) grid.classList.remove('over'); });
grid.addEventListener('drop', (e) => {
  e.preventDefault(); grid.classList.remove('over');
  const t = state.tasks.find((x) => x.id === e.dataTransfer.getData('text/x-task'));
  if (!t) return;
  const start = atMinute(Math.min(1425, Math.max(0, snap(e.clientY - grid.getBoundingClientRect().top))));
  patch(t, { start: start.toISOString() }, `Scheduled for ${clock(start)}.`);
});
function scrollDay() {
  const hour = ymd(day) === today() ? new Date().getHours() - 1 : Number(state.settings.dayStart.slice(0, 2)) - 0.5;
  $('#scroll').scrollTop = Math.max(0, hour * HOUR);
}
function go(d) { day = startOfDay(d); renderDay(); scrollDay(); }

// ---- plan
function renderProposal() {
  const box = $('#proposal');
  box.hidden = proposal?.date !== ymd(day);
  if (box.hidden) return;
  const title = (id) => state.tasks.find((t) => t.id === id)?.title ?? 'Deleted task';
  box.replaceChildren(h('p', {}, proposal.summary), ...(proposal.notice ? [h('p', { className: 'note' }, proposal.notice)] : []),
    h('ul', {}, proposal.placed.map((p) => h('li', {}, `${clock(p.start)}  ${title(p.taskId)}`, p.reason && h('small', {}, p.reason)))),
    ...(proposal.unplaced.length ? [h('p', { className: 'note' }, `Didn't fit: ${proposal.unplaced.map((p) => title(p.taskId)).join(', ')}`)] : []),
    h('div', { className: 'row' },
      proposal.placed.length > 0 && h('button', { className: 'primary', onclick: async () => {
        const items = proposal.placed.map(({ taskId, start, minutes }) => ({ taskId, start, minutes }));
        proposal = null;
        await act('POST', '/api/plan/apply', { items }, state.calendar.connected ? 'Scheduled, and on its way to Apple Calendar.' : 'Scheduled.');
      } }, 'Schedule these'),
      h('button', { onclick: () => { proposal = null; renderDay(); } }, proposal.placed.length ? 'Discard' : 'Close')));
}
$('#plan').onclick = (e) => busy(e.currentTarget, 'Planning…', async () => {
  const date = ymd(day);
  const result = await api('POST', '/api/plan', { date });
  await refresh();
  proposal = { ...result, date };
  renderDay();
  if (proposal.placed.length && ymd(day) === date) {
    const s = new Date(proposal.placed[0].start);
    $('#scroll').scrollTop = Math.max(0, (s.getHours() - 0.5) * HOUR);
  }
});

// ---- editor
function openEditor(id) {
  const box = $('#editor');
  const t = structuredClone(state.tasks.find((x) => x.id === id));
  if (!t) return;
  const input = (props) => h('input', props);
  const f = {
    title: input({ value: t.title, required: true, maxLength: 500 }),
    notes: h('textarea', { rows: 3, value: t.notes }),
    due: input({ type: 'date', value: t.due ?? '' }),
    day: input({ type: 'date', value: t.start ? ymd(new Date(t.start)) : '' }),
    time: input({ type: 'time', value: t.start ? new Date(t.start).toTimeString().slice(0, 5) : '' }),
    estimate: input({ type: 'number', min: 5, max: 1440, value: t.estimate ?? '', placeholder: '30' }),
    priority: h('select', {}, ['None', 'Low', 'Medium', 'High'].map((n, i) => h('option', { value: i, selected: i === t.priority }, n))),
    list: input({ value: t.list, maxLength: 60, list: 'lists', placeholder: 'None' }),
  };
  const field = (name, el) => h('label', {}, name, el);
  const subs = h('div');
  const drawSubs = () => subs.replaceChildren(...t.subtasks.map((s) => h('div', { className: 'sub' },
    h('input', { type: 'checkbox', checked: s.done, 'aria-label': s.title, onchange: (e) => { s.done = e.target.checked; } }), h('span', {}, s.title),
    h('button', { type: 'button', className: 'quiet', 'aria-label': `Remove ${s.title}`, onclick: () => { t.subtasks = t.subtasks.filter((x) => x !== s); drawSubs(); } }, '×'))));
  drawSubs();
  const newStep = input({ placeholder: 'Add a step', maxLength: 500, 'aria-label': 'Add a step', onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addStep(); } } });
  const addStep = () => { const v = newStep.value.trim(); if (v) { t.subtasks.push({ id: `s${Date.now()}${Math.floor(Math.random() * 1e6)}`, title: v, done: false }); newStep.value = ''; drawSubs(); } };
  const values = () => {
    addStep();
    let start = null;
    if (f.day.value || f.time.value) start = new Date(`${f.day.value || today()}T${f.time.value || state.settings.dayStart}:00`).toISOString();
    // An untouched start keeps its exact value (the time field drops seconds).
    if (t.start && start && Math.abs(new Date(start) - new Date(t.start)) < MIN) start = t.start;
    return { title: f.title.value, notes: f.notes.value, due: f.due.value || null, start, estimate: f.estimate.value ? Number(f.estimate.value) : null, priority: Number(f.priority.value), list: f.list.value, subtasks: t.subtasks };
  };
  /** Sends only what changed here, so an edit that synced in meanwhile isn't overwritten. */
  const original = JSON.parse(JSON.stringify(state.tasks.find((x) => x.id === id)));
  const save = async () => {
    const changed = Object.fromEntries(Object.entries(values()).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(original[k])));
    if (Object.keys(changed).length) { const r = await send('PATCH', `/api/tasks/${id}`, changed); if (r) await refresh(); return r; }
  };
  const form = h('form', { onsubmit: async (e) => { e.preventDefault(); try { const r = await save(); box.close(); if (r) toast('Saved.', { undo: r.undo }); } catch (err) { toast(err.message); box.close(); } } },
    field('Task', f.title), field('Notes', f.notes),
    h('div', { className: 'cols' }, field('Scheduled day', f.day), field('Scheduled time', f.time), field('Due', f.due), field('Minutes needed', f.estimate), field('Priority', f.priority), field('List', f.list)),
    h('datalist', { id: 'lists' }, [...new Set(state.tasks.map((x) => x.list).filter(Boolean))].map((l) => h('option', { value: l }))),
    h('div', {}, subs, h('div', { className: 'row' }, newStep, h('button', { type: 'button', onclick: (e) => busy(e.currentTarget, 'Thinking…', async () => {
      if (!form.reportValidity()) return;
      await save();
      await api('POST', `/api/tasks/${id}/breakdown`);
      await refresh();
      if (box.open) openEditor(id);
    }) }, 'Break it down'))),
    h('div', { className: 'foot' }, h('button', { type: 'button', className: 'danger', onclick: () => { box.close(); act('DELETE', `/api/tasks/${id}`, undefined, 'Deleted.'); } }, 'Delete'),
      h('button', { type: 'button', onclick: () => box.close() }, 'Cancel'), h('button', { className: 'primary' }, 'Save')));
  box.replaceChildren(form);
  if (!box.open) box.showModal();
}

// ---- settings and sync
function ago(iso) { const m = Math.floor((Date.now() - new Date(iso)) / MIN); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `at ${clock(iso)}`; }
function renderSync() {
  const { connected, state: s, error, lastSync } = state.calendar;
  const b = $('#sync');
  b.className = `quiet${s === 'error' ? ' bad' : ''}`;
  b.textContent = !connected ? (matchMedia('(max-width: 760px)').matches ? 'Connect calendar' : 'Connect Apple Calendar') : s === 'syncing' ? 'Syncing…' : s === 'error' ? 'Sync problem' : `Synced ${lastSync ? ago(lastSync) : ''}`;
  b.title = error ?? '';
}
$('#sync').onclick = async () => {
  if (!state.calendar.connected || state.calendar.state === 'error') return openSettings();
  await act('POST', '/api/calendar/sync', {});
};
function openSettings() {
  const box = $('#settings'), { calendar, settings } = state;
  const redraw = async () => { await refresh(true); openSettings(); };
  const field = (name, el) => h('label', {}, name, el);
  const user = h('input', { type: 'email', autocomplete: 'username', required: true }), pass = h('input', { type: 'password', autocomplete: 'off', required: true, placeholder: 'xxxx-xxxx-xxxx-xxxx' });
  const server = h('input', { type: 'url', placeholder: 'https://caldav.icloud.com' });
  const connect = h('button', { className: 'primary' }, 'Connect');
  const key = h('input', { type: 'password', autocomplete: 'off', placeholder: state.aiKey ? 'Saved. Paste a new key to replace it' : 'sk-ant-…' });
  const from = h('input', { type: 'time', value: settings.dayStart, required: true }), to = h('input', { type: 'time', value: settings.dayEnd, required: true });
  const alert = h('select', {}, [['', 'None'], [0, 'At start'], [5, '5 minutes before'], [10, '10 minutes before'], [30, '30 minutes before']].map(([v, n]) => h('option', { value: v, selected: String(settings.alertMinutes ?? '') === String(v) }, n)));
  const saveButton = h('button', { className: 'primary' }, 'Save');
  box.replaceChildren(h('h2', {}, 'Settings'),
    h('h3', { style: { marginTop: 0 } }, 'Apple Calendar'),
    calendar.connected ? h('div', {},
      h('p', {}, `Connected as ${calendar.account}. Tasks with a date appear in the “Daybreak” calendar on all your devices.`),
      calendar.error && h('p', { style: { color: 'var(--danger)', marginTop: '6px' } }, calendar.error),
      h('div', { className: 'row', style: { marginTop: '10px' } },
        h('button', { onclick: (e) => busy(e.currentTarget, 'Syncing…', async () => { await api('POST', '/api/calendar/sync', {}); await redraw(); }) }, 'Sync now'),
        h('button', { className: 'danger', onclick: async () => { if (confirm('Disconnect Apple Calendar? Your tasks stay here, and events already in your calendar stay there.')) { await act('POST', '/api/calendar/disconnect', {}); openSettings(); } } }, 'Disconnect')))
      : h('form', { onsubmit: (e) => { e.preventDefault(); busy(connect, 'Connecting…', async () => { await api('POST', '/api/calendar/connect', { username: user.value, password: pass.value, serverUrl: server.value }); await redraw(); toast('Apple Calendar is connected.'); }); } },
        h('div', {}, h('ol', {}, h('li', {}, 'Go to ', h('a', { href: 'https://account.apple.com', target: '_blank', rel: 'noreferrer' }, 'account.apple.com'), ', then Sign-In and Security, then App-Specific Passwords.'), h('li', {}, 'Create one named Daybreak and paste it here.')),
          h('p', { className: 'note' }, 'It’s stored with your copy of Daybreak and sent only to Apple. You can revoke it at any time.')),
        field('Apple Account email', user), field('App-specific password', pass),
        h('details', {}, h('summary', { className: 'note' }, 'Use another CalDAV server'), field('Server address', server)), h('div', {}, connect)),
    h('form', { onsubmit: (e) => { e.preventDefault(); busy(saveButton, 'Saving…', async () => {
      await api('POST', '/api/settings', { dayStart: from.value, dayEnd: to.value, alertMinutes: alert.value === '' ? null : Number(alert.value), ...(key.value && { anthropicKey: key.value }) });
      await refresh(true); box.close(); toast('Settings saved.');
    }); } },
    h('h3', { style: { marginBottom: 0 } }, 'AI'), field('Anthropic API key', key),
    h('p', { className: 'note' }, 'Get a key at ', h('a', { href: 'https://platform.claude.com', target: '_blank', rel: 'noreferrer' }, 'platform.claude.com'), '. When you use an AI feature, your tasks and the titles and times of your calendar events are sent to Claude.'),
    h('h3', { style: { margin: '10px 0 0' } }, 'Planning'),
    h('div', { className: 'cols' }, field('Day starts', from), field('Day ends', to)), field('Alert on new calendar events', alert),
    h('div', { className: 'foot', style: { justifyContent: 'flex-end' } }, h('button', { type: 'button', onclick: () => box.close() }, 'Close'), saveButton)));
  if (state.signedIn) box.append(h('button', { className: 'danger', style: { marginTop: '14px', padding: '7px 0' }, onclick: async (e) => {
    const button = e.currentTarget;
    if (outbox.length && !confirm(`${outbox.length} change(s) haven't been sent yet and will be lost. Sign out anyway?`)) return;
    await busy(button, 'Signing out…', async () => { await api('POST', '/api/logout'); localStorage.clear(); location.reload(); });
  } }, 'Sign out on this device'));
  if (!box.open) box.showModal();
}
function openLogin() {
  const box = $('#login');
  if (box.open) return;
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const button = h('button', { className: 'primary' }, 'Sign in');
  const problem = h('p', { style: { color: 'var(--danger)' }, role: 'alert' });
  box.oncancel = (e) => e.preventDefault();
  box.replaceChildren(h('h2', {}, 'Sign in to Daybreak'), h('form', { onsubmit: async (e) => {
    e.preventDefault(); problem.textContent = '';
    await busy(button, 'Signing in…', async () => {
      try { await api('POST', '/api/login', { password: password.value }); } catch (err) { problem.textContent = err.message; return; }
      box.close();
      await start();
    });
  } }, h('input', { type: 'text', autocomplete: 'username', value: 'daybreak', hidden: true }), h('label', {}, 'Password', password), problem, button));
  box.showModal();
}
$('#open-settings').onclick = openSettings;

// ---- wiring
$('#capture').onsubmit = (e) => {
  e.preventDefault();
  const input = $('#capture-text'), text = input.value.trim();
  if (!text) return;
  busy(e.target.querySelector('button'), 'Thinking…', async () => {
    const r = await send('POST', '/api/capture', { text });
    if (input.value.trim() === text) input.value = '';
    if (!r) return toast('Saved. It will be added when you reconnect.');
    await refresh();
    toast(r.reply, r);
  });
};
$('#prev').onclick = () => go(addDays(day, -1));
$('#next').onclick = () => go(addDays(day, 1));
$('#today').onclick = () => go(new Date());
for (const b of document.querySelectorAll('#panes button')) b.onclick = () => { document.body.dataset.pane = b.dataset.pane; render(); if (b.dataset.pane === 'day') scrollDay(); };
addEventListener('keydown', (e) => {
  if ((e.key === '/' || e.key === 'n') && !e.metaKey && !e.ctrlKey && !e.altKey && !document.querySelector('dialog[open]') && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); $('#capture-text').focus(); }
});
const poll = async () => { if (document.hidden || $('#login').open) return; await flush(); await refresh().catch(() => {}); };
addEventListener('online', poll);
setInterval(poll, 5000);
setInterval(() => { if (state && !dragging && !document.hidden) { renderDay(); renderSync(); } }, MIN);
document.addEventListener('visibilitychange', poll);

// iPhone has no install prompt of its own, so say how.
const iPhone = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
if (iPhone && !navigator.standalone && !saved.read('installHint')) {
  $('#install').hidden = false;
  $('#install').append(h('p', {}, 'Get the app: tap Share, then “Add to Home Screen”.'), h('button', { className: 'quiet', onclick: () => { saved.write('installHint', 1); $('#install').hidden = true; } }, 'Hide'));
}
if (matchMedia('(max-width: 760px)').matches) $('#capture-text').placeholder = 'Add a task, or ask for a change';
navigator.serviceWorker?.register('sw.js').catch(() => {});

async function start() {
  try {
    await flush();
    await refresh(true);
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (server.settings.timezone !== timezone) { await api('POST', '/api/settings', { timezone }); await refresh(); }
  } catch (e) { if (!(e instanceof Offline) && e.status !== 401) toast(e.message); }
  if (state) scrollDay();
}
server = saved.read('state'); // show the last known tasks at once, then update
if (server) { render(); scrollDay(); }
await start();
