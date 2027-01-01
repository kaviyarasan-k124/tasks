'use strict';
/* Replaces google.script.run. Changes show at once, wait in a queue on this device, and upload in order. */
const WD = (() => {
  const get = (k, d) => { try { return JSON.parse(localStorage.getItem('wd_' + k)) || d; } catch (e) { return d; } };
  const put = (k, v) => { try { localStorage.setItem('wd_' + k, JSON.stringify(v)); } catch (e) { } };
  let cfg = get('cfg', null), queue = get('queue', []), ids = get('ids', {}), known = new Set(get('known', []));
  let sending = false, waiting = [], lastSync = 0, needRender = false, offline = false, busyN = 0;
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const copy = x => JSON.parse(JSON.stringify(x));
  const real = x => JSON.parse(JSON.stringify(x).replace(/tmp[TDLG]_[a-z0-9]+_\d+/g, m => ids[m] || m));
  const busy = n => { busyN = Math.max(0, busyN + n); document.body.classList.toggle('busy', busyN > 0); };

  /* ---------- network ---------- */
  async function post(fn, args, opId) {
    if (!cfg) await connect();
    let j;
    try {
      // text/plain avoids a CORS preflight, which Apps Script cannot answer.
      const r = await fetch(cfg.url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: cfg.key, fn, args, opId }) });
      const text = await r.text();
      try { j = JSON.parse(text); } catch (e) {
        const why = /Script function not found/i.test(text) ? 'The deployed script is old. Deploy a New version.' : 'The script sent back a web page instead of data (status ' + r.status + '). Check the URL and the deployment.';
        throw Object.assign(new Error(why), { clear: true });
      }
    } catch (e) {
      if (e.clear) throw e;
      throw new Error(navigator.onLine ? 'Could not reach your script. Check that the URL ends in /exec and access is set to Anyone.' : 'You are offline.');
    }
    if (!j.ok) { const e = new Error(j.error); e.server = true; if (j.error === 'Wrong key') connect('That key was not accepted.'); throw e; }
    return j.result;
  }

  /* ---------- connect screen ---------- */
  let asking = null;
  function connect(msg) {
    if (asking) return asking;
    return asking = new Promise(done => {
      const el = document.createElement('div');
      el.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#1b1830;display:grid;place-items:center;padding:16px';
      el.innerHTML = '<form style="background:#fff;color:#222;border-radius:18px;padding:22px;width:100%;max-width:380px;display:grid;gap:10px;font:15px system-ui">' +
        '<b style="font-size:19px">Connect your Sheet</b><div style="color:#b3261e"></div>' +
        '<label>Web app URL (ends in /exec)<input name="url" type="url" required style="width:100%;box-sizing:border-box;padding:10px;margin-top:4px"></label>' +
        '<label>Secret key<input name="key" type="password" required style="width:100%;box-sizing:border-box;padding:10px;margin-top:4px"></label>' +
        '<button style="padding:12px;border:0;border-radius:10px;background:#5b5bd6;color:#fff;font-weight:700">Connect</button></form>';
      const f = el.firstChild; f.children[1].textContent = msg || '';
      if (cfg) { f.url.value = cfg.url; }
      f.onsubmit = e => { e.preventDefault(); cfg = { url: f.url.value.trim(), key: f.key.value.trim() }; put('cfg', cfg); el.remove(); asking = null; done(); flush(); };
      document.body.appendChild(el);
    });
  }

  // the error banner also lets you correct the URL or key
  const banner = document.getElementById('banner');
  new MutationObserver(() => {
    const box = banner.querySelector('.banner');
    if (!box || box.querySelector('[data-conn]')) return;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn alt sm'; b.dataset.conn = '1'; b.textContent = 'Change URL or key';
    b.onclick = async () => { await connect(); location.reload(); };
    box.appendChild(b);
  }).observe(banner, { childList: true });

  /* ---------- status chip ---------- */
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.style.cssText = 'position:fixed;left:10px;bottom:calc(84px + env(safe-area-inset-bottom));z-index:40;border:0;border-radius:20px;padding:6px 12px;font:600 12px system-ui;background:#2d2a45;color:#fff;opacity:.92';
  function status() {
    const n = queue.length;
    chip.textContent = n ? (offline ? n + ' waiting for network' : 'Saving ' + n + '…') : offline ? 'Offline' : '';
    chip.hidden = !chip.textContent;
  }
  chip.onclick = () => { offline = false; flush(); };
  document.body.appendChild(chip); status();

  /* ---------- redraw without disturbing typing or dragging ---------- */
  const typing = () => { const a = document.activeElement; return !!drag || (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)); };
  function render() { if (typing()) { needRender = true; return; } needRender = false; renderAll(); }
  document.addEventListener('focusout', () => setTimeout(() => { if (needRender) render(); }, 200));

  /* ---------- what each change looks like before the Sheet answers ---------- */
  const task = (d, id) => d.tasks.find(x => x.TaskID === id);
  const todo = (d, id) => d.todos.find(x => x.TodoID === id);
  const log = (d, id) => d.logs.find(x => x.LogID === id);
  let made = 0, seed = '';
  const tmp = k => 'tmp' + k + '_' + seed + '_' + (made++);
  function newTask(d, o) {
    const t = Object.assign({ TaskID: tmp('T'), Title: '', Description: '', Deadline: '', Status: 'In Progress', Created: todayStr(), Category: (d.categories[0] || {}).id, Kind: 'main', Notes: '', Summary: '' }, o);
    d.tasks.push(t); return t;
  }
  function newTodo(d, taskId, text, date, x) {
    text = String(text || '').trim(); if (!text) return null;
    x = x || {};
    const t = { TodoID: tmp('D'), TaskID: taskId, Text: text, Date: date || '', Status: 'Open', Progress: 0, DoneDate: '', Created: todayStr(), Target: +x.target || 0, Count: 0, Star: !!x.star, Est: +x.est || 0, Rank: 0, Due: x.due || '', Repeat: x.repeat || '', WaitFor: '', RepeatOf: '' };
    d.todos.push(t); return t;
  }
  function newLog(d, o) {
    const l = Object.assign({ LogID: tmp('L'), WorkDone: '', NextStep: '', Start: '', End: '', State: 'Done', People: '', Agenda: '', Actions: [], TodoID: '', Count: 0 }, o);
    d.logs.push(l); return l;
  }
  const finish = (t, date) => Object.assign(t, { Status: 'Done', Progress: 100, DoneDate: date });
  const set = (o, v) => { if (o) Object.assign(o, v); };

  const PATCH = {
    addTodo(d, p) {
      let t = p.taskId && task(d, p.taskId);
      if (!t && String(p.title || '').trim()) t = newTask(d, { Title: p.title.trim(), Kind: p.kind || 'main', Category: p.category, Deadline: p.deadline || '' });
      if (!t) t = d.tasks.find(x => x.Title === 'Inbox' && x.Status !== 'Done') || newTask(d, { Title: 'Inbox' });
      newTodo(d, t.TaskID, p.text, p.date, p);
    },
    updateTodo(d, id, f) {
      const names = { text: 'Text', date: 'Date', due: 'Due', target: 'Target', est: 'Est', star: 'Star', waitFor: 'WaitFor', repeat: 'Repeat', progress: 'Progress' };
      const u = {}; Object.keys(names).forEach(k => { if (f[k] !== undefined) u[names[k]] = f[k]; }); set(todo(d, id), u);
    },
    deleteTodo(d, id) { d.todos = d.todos.filter(x => x.TodoID !== id); },
    reopenTodo(d, id, date) { set(todo(d, id), { Status: 'Open', DoneDate: '', Progress: 0, Count: 0, Date: date || todayStr() }); },
    logWork(d, p) {
      const td = todo(d, p.todoId), t = task(d, td.TaskID), add = +p.count || 0, date = p.date || todayStr();
      let prog = td.Target > 0 ? Math.min(100, Math.round((td.Count + add) / td.Target * 100)) : +p.progress || 0;
      if (td.Target > 0 && p.finished) prog = 100;
      newLog(d, { Date: date, TaskID: t.TaskID, Title: t.Title, WorkDone: String(p.note || '').trim() || td.Text + (add ? ' (' + add + ')' : ''), DurationMin: +p.minutes, TodoID: td.TodoID, Count: add });
      td.Count += add; td.Progress = prog; if (prog >= 100) finish(td, date);
      if (t.Status === 'Not Started' || t.Status === 'On Hold') t.Status = 'In Progress';
    },
    quickWork(d, p) {
      const title = String(p.title || '').trim() || 'Unplanned work';
      const t = (p.taskId && task(d, p.taskId)) || d.tasks.find(x => x.Title.toLowerCase() === title.toLowerCase()) || newTask(d, { Title: title, Category: 'admin' });
      const date = p.date || todayStr(), m = +p.minutes;
      const td = newTodo(d, t.TaskID, p.text, p.finished ? '' : p.nextDate, { due: p.due, est: p.est });
      if (p.finished) finish(td, date);
      if (m >= 1) { const timed = p.start && mins(p.start) + m <= 1439; newLog(d, { Date: date, TaskID: t.TaskID, Title: t.Title, WorkDone: td.Text, DurationMin: m, Start: timed ? p.start : '', End: timed ? hhmm(mins(p.start) + m) : '', TodoID: td.TodoID }); }
    },
    undoWork(d, p) {
      d.logs = d.logs.filter(x => x.LogID !== p.logId);
      set(todo(d, p.todoId), p.prev);
      d.todos = d.todos.filter(x => !(x.RepeatOf === p.todoId && x.Status === 'Open'));
    },
    saveBlock(d, b) {
      let l = b.logId && log(d, b.logId);
      let t = task(d, l ? l.TaskID : b.taskId) || newTask(d, { Title: String(b.title).trim() });
      set(t, { Category: b.category });
      if (b.kind) t.Kind = b.kind;
      if (b.taskStatus) t.Status = b.taskStatus;
      if (b.deadline !== undefined) t.Deadline = b.deadline;
      if (b.description !== undefined && !b.taskId) t.Description = b.description;
      const o = { Date: b.date, WorkDone: b.workDone || '', DurationMin: b.untimed ? +b.durationMin : mins(b.end) - mins(b.start), NextStep: b.nextStep || '', Start: b.untimed ? '' : b.start, End: b.untimed ? '' : b.end, State: b.state || 'Done', People: b.people || '', Agenda: b.agenda || '', Actions: (b.actions || []).filter(a => String(a.text || '').trim()) };
      if (b.todoId) o.TodoID = b.todoId;
      if (l) Object.assign(l, o); else newLog(d, Object.assign({ TaskID: t.TaskID, Title: t.Title }, o));
      const td = b.todoId && todo(d, b.todoId);
      if (td && b.finished && o.State === 'Done') finish(td, b.date);
      (b.nextTodos || []).forEach(n => newTodo(d, t.TaskID, n.text, n.date));
    },
    moveBlock(d, id, date, start, end) { set(log(d, id), { Date: date, Start: start, End: end, DurationMin: mins(end) - mins(start) }); },
    setBlockState(d, id, state) { set(log(d, id), { State: state }); },
    deleteBlock(d, id) { d.logs = d.logs.filter(x => x.LogID !== id); },
    setActionDone(d, id, aid, done) { const l = log(d, id); set(l && l.Actions.find(a => a.id === aid), { done: !!done }); },
    setTaskStatus(d, id, v) { set(task(d, id), { Status: v }); },
    setTaskNotes(d, id, v) { set(task(d, id), { Notes: v }); },
    setTaskKind(d, id, v) { set(task(d, id), { Kind: v }); },
    completeTask(d, p) {
      set(task(d, p.taskId), { Status: 'Done', Summary: p.summary });
      if (p.closeOpen) d.todos.filter(x => x.TaskID === p.taskId && x.Status === 'Open').forEach(x => finish(x, todayStr()));
    },
    saveGoal(d, g) { d.goals.push({ GoalID: tmp('G'), Type: g.type, Period: g.period, Goal: g.goal, Status: 'Not Started', TaskID: g.taskId || '' }); },
    linkGoal(d, id, taskId) { set(d.goals.find(x => x.GoalID === id), { TaskID: taskId || '' }); },
    setGoalStatus(d, id, v) { set(d.goals.find(x => x.GoalID === id), { Status: v }); },
    setTodoRanks(d, list, clear) { list.forEach((id, i) => set(todo(d, id), { Rank: clear ? 0 : i + 1 })); },
    moveTodos(d, items) { items.forEach(it => { set(todo(d, it.todoId), { TaskID: it.taskId }); d.logs.filter(l => l.TodoID === it.todoId).forEach(l => l.TaskID = it.taskId); }); },
    planDay(d, p) { p.todayIds.forEach(id => set(todo(d, id), { Date: p.today })); p.laterIds.forEach(id => set(todo(d, id), { Date: p.later })); },
    wrapUp(d, p) {
      (p.items || []).forEach(it => { const x = todo(d, it.todoId); if (!x) return; if (it.action === 'done') finish(x, p.today); else x.Date = it.action === 'carry' ? it.date : ''; });
      (p.tasks || []).forEach(t => set(task(d, t.taskId), { Status: t.status }));
      (p.newTodos || []).forEach(n => newTodo(d, n.taskId, n.text, n.date));
    },
    addBatch(d, p) {
      const t = (p.taskId && task(d, p.taskId)) || newTask(d, { Title: String(p.title).trim() });
      const n = Math.min(60, Math.max(1, +p.count || 1)), from = +p.from || 1, every = +p.every || 0, text = String(p.text).trim();
      let date = p.start ? skipOff(p.start) : todayStr();
      for (let i = 0; i < n; i++) {
        newTodo(d, t.TaskID, text.includes('{n}') ? text.split('{n}').join(from + i) : text + ' ' + (from + i), date, { target: p.target });
        if (i < n - 1 && every > 0) date = addWork(date, every);
      }
    },
    addHoliday(d, h) { d.holidays = (d.holidays || []).filter(x => x.Date !== h.date).concat({ Date: h.date, Name: h.name || 'Holiday' }); },
    deleteHoliday(d, date) { d.holidays = (d.holidays || []).filter(x => x.Date !== date); },
    startTimer(d, todoId) {
      if (d.timer && d.timer.todoId !== todoId && d.todos.some(x => x.TodoID === d.timer.todoId && x.Status === 'Open')) throw new Error('Another timer is running. Stop it first, or discard it.');
      if (!d.timer || d.timer.todoId !== todoId) d.timer = { todoId, startedAt: Date.now() + (S.tOff || 0) };
    },
    clearTimer(d) { d.timer = null; },
    saveCategories(d, list) { d.categories = copy(list); },
    savePrefs(d, p) { d.prefs = copy(p); }
  };
  const PLAIN = ['moveBlock', 'setBlockState', 'deleteBlock', 'setActionDone']; // the Sheet answers these with just "ok"

  function apply(d, op) { seed = op.id; made = 0; PATCH[op.fn](d, ...real(op.args)); }
  const allIds = d => [].concat(d.tasks.map(x => x.TaskID), d.todos.map(x => x.TodoID), d.logs.map(x => x.LogID), d.goals.map(x => x.GoalID));
  function remember(d) { known = new Set(allIds(d)); put('known', [...known]); }

  // After an item is added, learn the id the Sheet gave it, so later changes reach the right row.
  const KINDS_OF = [['tasks', 'TaskID', ['Title']], ['todos', 'TodoID', ['Text']], ['logs', 'LogID', ['Date', 'Start', 'DurationMin']], ['goals', 'GoalID', ['Goal']]];
  // what this change created, noted as it was at that moment (it may be edited before the Sheet answers)
  const createdBy = (d, id) => KINDS_OF.flatMap(([list, key]) => d[list].filter(x => String(x[key]).includes('_' + id + '_')).map(x => [list, copy(x)]));
  function learn(op, d) {
    const used = new Set();
    (op.made || []).forEach(([list, x]) => {
      const [, key, same] = KINDS_OF.find(k => k[0] === list);
      const want = real(x);
      const hit = d[list].find(y => !known.has(y[key]) && !used.has(y[key]) && same.every(f => String(y[f]).trim() === String(want[f]).trim()));
      if (hit) { ids[x[key]] = hit[key]; used.add(hit[key]); }
    });
    put('ids', ids);
  }

  function merge(d) { // Sheet data plus whatever is still waiting to upload
    remember(d);
    queue.forEach(op => { try { apply(d, op); } catch (e) { } });
    return d;
  }
  function keep(d) { put('cache', d); }
  function show(d) { setData(d); keep(d); render(); }

  async function flush() {
    if (sending || asking) return;
    sending = true;
    let failed = false;
    while (queue.length) {
      status();
      const op = queue[0];
      try {
        const res = await post(op.fn, real(op.args), op.id);
        offline = false; queue.shift(); put('queue', queue);
        if (res && res.tasks) { learn(op, res); lastSync = Date.now(); show(merge(res)); }
        else if (res && res.warn) toast(res.warn, 1);
      } catch (e) {
        if (!e.server || e.message === 'Wrong key') { offline = !e.server; break; }
        queue.shift(); put('queue', queue); failed = true; toast('Not saved: ' + e.message, 1);
      }
    }
    sending = false; status();
    if (failed) { try { show(merge(await post('getData', []))); } catch (e) { } }
    if (!queue.length) { waiting.forEach(f => f()); waiting = []; }
    else { waiting.forEach(f => f()); waiting = []; setTimeout(flush, 8000); }
  }

  async function run(fn, ...args) {
    if (fn === 'getAppUrl') return location.origin + location.pathname;
    args = real(args);
    if (fn === 'saveCategories') args[0].forEach(c => { if (!c.id) c.id = 'c' + uid(); });
    if (PATCH[fn] && S.d) {
      const op = { id: uid(), fn, args: copy(args) }, d = copy(S.d);
      apply(d, op);
      op.made = createdBy(d, op.id);
      queue.push(op); put('queue', queue); setData(d); keep(d); status();
      setTimeout(flush, 0);
      if (PLAIN.includes(fn)) return { ok: true };
      return fn === 'savePrefs' ? args[0] : d;
    }
    // Reading: upload waiting changes first so the answer includes them.
    busy(1);
    try {
      if (queue.length) await new Promise(ok => { waiting.push(ok); flush(); });
      const res = await post(fn, args);
      offline = false; status();
      if (fn === 'getData') { lastSync = Date.now(); return merge(res); }
      return res;
    } finally { busy(-1); }
  }

  async function refresh() {
    if (document.hidden || !cfg) return;
    if (queue.length) return flush();
    if (Date.now() - lastSync < 60000) return;
    try { const d = await run('getData'); if (!queue.length) show(d); } catch (e) { }
  }
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('online', () => { offline = false; status(); flush(); });
  setTimeout(flush, 0);

  return { run, render, keep, cached: () => cfg ? get('cache', null) : null };
})();
const run = WD.run;

/* links such as ?add=Call+Ravi, ?quick=1, ?tab=cal */
window.__QS = (() => { const p = new URLSearchParams(location.search), q = {}; if (p.get('add')) q.add = p.get('add').slice(0, 200); if (p.has('quick')) q.quick = '1'; if (p.has('focus')) q.focus = '1'; return q; })();
window.google = { script: { url: { getLocation: cb => cb({ parameter: Object.fromEntries(new URLSearchParams(location.search)) }) } } };
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
