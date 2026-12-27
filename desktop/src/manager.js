// DriftNote "All notes" window: sign-in, choosing desktop widgets, the Reminders tab and the Trash.
(function () {
  'use strict';
  const api = window.driftnote;
  const R = window.DriftRich;
  const T = window.DriftTasks;
  const $ = (id) => document.getElementById(id);
  let state = { user: null, status: 'starting', notes: [], tasks: [], projects: [] };
  let tab = 'notes'; // notes | reminders | trash
  let showTrash = false;
  const store = {
    get(k, d) { try { const v = localStorage.getItem('driftnote-' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('driftnote-' + k, JSON.stringify(v)); } catch { /* ignore */ } },
  };
  let filter = store.get('project', ''); // '' = all projects
  const openGroups = new Set(store.get('openGroups', []));
  const CHECK_SVG = '<svg viewBox="0 0 24 24"><path d="M6 12.5l4 4 8-9"/></svg>';
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  const normalize = R.searchKey;

  function when(iso) {
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const sameYear = d.getFullYear() === now.getFullYear();
    return d.toLocaleDateString([], sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
  }

  // Rendering is keyed by a signature, so the list isn't rebuilt (and toggles don't flicker) when nothing changed.
  let lastSig = '';
  function render() {
    const signedIn = !!state.user;
    $('login').hidden = signedIn || state.status === 'starting';
    $('app').hidden = !signedIn;
    if (!signedIn) { lastSig = ''; return; }

    $('who').textContent = `Signed in as ${state.user.email}`;
    const conn = $('conn');
    conn.className = 'conn ' + (state.status === 'online' ? 'online' : state.status === 'offline' ? 'offline' : '');
    conn.title = state.status === 'online' ? 'Connected' : state.status === 'offline' ? 'Offline — reconnecting' : 'Connecting…';
    conn.setAttribute('aria-label', conn.title);
    showTrash = tab === 'trash';
    $('tabNotes').setAttribute('aria-selected', String(tab === 'notes'));
    $('tabReminders').setAttribute('aria-selected', String(tab === 'reminders'));
    $('tabTrash').setAttribute('aria-selected', String(showTrash));
    const active = state.notes.filter((n) => !n.deleted_at);
    $('countNotes').textContent = active.length || '';
    $('countTrash').textContent = state.notes.length - active.length || '';
    const today = T.localDate();
    const openCount = T.groupTasks(state.tasks || [], today).open;
    $('countReminders').textContent = openCount || '';
    renderProjectBar();
    $('search').placeholder = tab === 'reminders' ? 'Search tasks…' : 'Search…';

    $('list').hidden = tab === 'reminders';
    $('tasksPane').hidden = tab !== 'reminders';
    if (tab === 'reminders') { renderTasks(today); return; }

    const words = normalize($('search').value).split(/\s+/).filter(Boolean);
    const notes = state.notes
      .filter((n) => (showTrash ? !!n.deleted_at : !n.deleted_at))
      .filter((n) => showTrash || !filter || n.project_id === filter)
      .filter((n) => !words.length || words.every((w) => normalize(`${n.title}\n${n.content}`).includes(w)))
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));

    const sig = JSON.stringify([showTrash, filter, projectsSig(), notes.map((n) => [n.id, n.updated_at, n.on_desktop, n.color, n.project_id])]);
    if (sig !== lastSig) {
      lastSig = sig;
      $('list').replaceChildren(...notes.map(card));
    }
    const empty = $('empty');
    empty.hidden = notes.length > 0;
    empty.innerHTML = '<svg viewBox="0 0 48 48"><path d="M10 8h28v22l-10 10H10z M28 40V30h10"/></svg>';
    empty.append(
      words.length ? 'No matching notes.' : showTrash ? 'The Trash is empty.'
        : filter ? 'No notes in this project.' : 'No notes yet. Press + to write one.',
    );
  }

  // ---- projects (managed in the phone app; here: the filter and a project per task) ----
  const projectsSig = () => JSON.stringify((state.projects || []).map((p) => [p.id, p.name, p.color, p.archived_at, p.deleted_at]));
  const activeProjects = () => (state.projects || []).filter((p) => !p.archived_at && !p.deleted_at).sort((a, b) => a.name.localeCompare(b.name));
  const projectById = (id) => id && (state.projects || []).find((p) => p.id === id);

  function projectTag(id) {
    const p = projectById(id);
    if (!p || p.deleted_at || filter) return null;
    const tag = el('span', 'ptag');
    const dot = el('i', 'dot c-' + p.color);
    tag.append(dot, p.name);
    return tag;
  }

  let lastBarSig = '';
  function renderProjectBar() {
    const list = activeProjects();
    if (filter && !list.some((p) => p.id === filter) && (state.projects || []).length) setFilter('');
    const bar = $('projectBar');
    bar.hidden = !list.length || tab === 'trash';
    const sig = JSON.stringify([filter, projectsSig()]);
    if (sig === lastBarSig) return;
    lastBarSig = sig;
    const chip = (label, value, color) => {
      const b = el('button', 'chip');
      if (color) b.append(el('i', 'dot c-' + color));
      b.append(label);
      b.setAttribute('aria-pressed', String(filter === value));
      b.addEventListener('click', () => setFilter(filter === value ? '' : value));
      return b;
    };
    bar.replaceChildren(chip('All', ''), ...list.map((p) => chip(p.name, p.id, p.color)));
  }
  function setFilter(v) { filter = v; store.set('project', v); lastSig = ''; lastBarSig = ''; render(); }

  // ---- reminders (tasks) ----
  let lastTasksSig = '';
  function renderTasks(today) {
    const words = normalize($('search').value).split(/\s+/).filter(Boolean);
    const rows = (state.tasks || [])
      .filter((t) => !filter || t.project_id === filter)
      .filter((t) => !words.length || words.every((w) => normalize(`${t.title}\n${t.details}`).includes(w)));
    const g = T.groupTasks(rows, today);
    const minute = new Date().toISOString().slice(0, 16); // reminders turn red as time passes
    const sig = JSON.stringify([today, minute, filter, words, [...openGroups], projectsSig(), rows.map((t) => [t.id, t.updated_at])]);
    $('empty').hidden = true;
    if (sig === lastTasksSig) return;
    lastTasksSig = sig;

    const line = $('todayLine');
    line.replaceChildren(T.longDate(today) + ' · ');
    line.append(el('b', '', g.open ? `${g.open} left` : 'Nothing left for today'));
    const parts = [];
    const section = (title, list, cls) => {
      if (!list.length) return;
      parts.push(el('div', 'section' + (cls ? ' ' + cls : ''), title), ...list.map((t) => taskRow(t, today)));
    };
    const folded = (key, title, list) => {
      if (!list.length) return;
      const open = openGroups.has(key) || words.length > 0;
      const h = el('div', 'section');
      const b = el('button', 'fold', `${title} · ${list.length}`);
      b.type = 'button';
      b.setAttribute('aria-expanded', String(open));
      b.addEventListener('click', () => {
        if (openGroups.has(key)) openGroups.delete(key); else openGroups.add(key);
        store.set('openGroups', [...openGroups]);
        render();
      });
      h.append(b);
      parts.push(h);
      if (open) parts.push(...list.slice(0, 200).map((t) => taskRow(t, today)));
    };
    section('Late', g.late, 'late');
    section('Today', [...g.today, ...g.doneToday]);
    folded('upcoming', 'Upcoming', g.upcoming);
    folded('nodate', 'No date', g.noDate);
    folded('done', 'Done', g.done);
    $('taskGroups').replaceChildren(...parts);
    if (!parts.length) {
      const p = el('p', 'muted', words.length ? 'No matching tasks.' : filter ? 'No tasks in this project.' : 'No tasks yet. Type one above and press Enter.');
      $('taskGroups').append(p);
    }
  }

  function taskRow(t, today) {
    const row = el('div', 'task' + (t.done_at ? ' done' : ''));
    row.dataset.id = t.id;

    const check = el('button', 'check');
    check.type = 'button';
    check.title = t.done_at ? 'Mark as not done' : 'Mark as done';
    check.setAttribute('aria-label', check.title);
    check.innerHTML = CHECK_SVG;
    check.addEventListener('click', (e) => {
      e.stopPropagation();
      api.invoke('db:taskUpdate', { id: t.id, patch: { done_at: t.done_at ? null : new Date().toISOString() } }).catch(() => {});
    });
    const main = el('div', 'tmain');
    const meta = el('div', 'tmeta');
    const remindSameDay = t.remind_at && !t.done_at && T.localDate(new Date(t.remind_at)) === t.due_date;
    if (t.due_date && t.due_date !== today && !remindSameDay) {
      meta.append(el('span', !t.done_at && t.due_date < today ? 'late' : '', T.dueLabel(t.due_date, today)));
    }
    if (t.remind_at && !t.done_at) {
      const due = new Date(t.remind_at) <= new Date();
      meta.append(el('span', 'remind' + (due ? ' due' : ''), '⏰ ' + T.reminderLabel(t.remind_at)));
    }
    const tag = projectTag(t.project_id);
    if (tag) meta.append(tag);
    const tt = el('div', 'tt', t.title);
    tt.dir = 'auto'; // the circle stays on the left for Hebrew too
    main.append(tt, meta);
    row.append(check, main);
    row.addEventListener('click', () => openTask(t.id));
    return row;
  }

  // ---- task editor ----
  const task = { id: null, due: null, remind: null, remindKey: null };
  const DUE = { today: () => T.localDate(), tomorrow: () => T.addDays(T.localDate(), 1), week: () => T.addDays(T.localDate(), 7), none: () => null };
  const taskById = (id) => (state.tasks || []).find((t) => t.id === id);

  function setDue(due) {
    task.due = due || null;
    $('taskDate').value = task.due || '';
    document.querySelectorAll('#dueChoices button').forEach((b) => b.setAttribute('aria-pressed', String(DUE[b.dataset.due]() === task.due)));
  }
  function setRemind(iso, key) {
    task.remind = iso || null;
    task.remindKey = key || (iso ? null : 'off');
    $('taskRemind').value = T.toLocalInput(task.remind);
    const choices = T.reminderChoices();
    document.querySelectorAll('#remindChoices button').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.remind === task.remindKey));
      if (b.dataset.remind === 'evening') b.hidden = !choices.evening && task.remindKey !== 'evening';
    });
    $('remindHint').hidden = !task.remind;
  }
  function fillProjects(current) {
    const opts = [new Option('No project', '')];
    for (const p of activeProjects()) opts.push(new Option(p.name, p.id));
    const cur = projectById(current);
    if (cur && cur.deleted_at) opts.push(new Option(`${cur.name} (in Trash)`, cur.id));
    else if (cur && cur.archived_at) opts.push(new Option(`${cur.name} (archived)`, cur.id));
    $('taskProject').replaceChildren(...opts);
    $('taskProject').value = cur ? cur.id : '';
  }
  function openTask(id) {
    const t = id ? taskById(id) : null;
    if (id && !t) return false;
    task.id = t ? t.id : null;
    $('taskPanelTitle').textContent = t ? 'Task' : 'New task';
    $('taskTitle').value = t ? t.title : '';
    R.applyTitleDir($('taskTitle'), $('taskTitle').value);
    $('taskDetails').value = t ? t.details : '';
    setDue(t ? t.due_date : T.localDate());
    setRemind(t ? t.remind_at : null);
    $('snoozeBar').hidden = !(t && t.remind_at && !t.done_at && new Date(t.remind_at) <= new Date());
    fillProjects(t ? t.project_id : filter || null);
    $('taskDelete').hidden = !t;
    $('taskPanel').hidden = false;
    $('taskTitle').focus();
    return true;
  }
  function closeTask() { $('taskPanel').hidden = true; task.id = null; }

  async function saveTask(e) {
    e.preventDefault();
    const title = $('taskTitle').value.trim();
    if (!title) { $('taskTitle').focus(); return; }
    const fields = { title, details: $('taskDetails').value, due_date: task.due, project_id: $('taskProject').value || null, remind_at: task.remind };
    try {
      if (task.id) {
        const old = taskById(task.id) || {};
        const patch = {};
        for (const k of Object.keys(fields)) if ((old[k] ?? null) !== (fields[k] ?? null)) patch[k] = fields[k];
        if (Object.keys(patch).length) await api.invoke('db:taskUpdate', { id: task.id, patch });
      } else {
        await api.invoke('db:taskCreate', fields);
      }
      closeTask();
    } catch {
      alertLine("Couldn't save the task.");
    }
  }
  function alertLine(text) { $('remindHint').hidden = false; $('remindHint').textContent = text; }

  // a reminder notification was clicked: show the Reminders tab (today) and highlight that task
  let pendingTask = null;
  function openPending() {
    const t = pendingTask && taskById(pendingTask);
    if (!t) return;
    pendingTask = null;
    if (filter && t.project_id !== filter) setFilter('');
    // if the task is in a folded group (Upcoming, No date, Done), unfold it so the task can be seen
    const g = T.groupTasks([t], T.localDate());
    const key = g.upcoming.length ? 'upcoming' : g.noDate.length ? 'nodate' : g.done.length ? 'done' : null;
    if (key && !openGroups.has(key)) { openGroups.add(key); store.set('openGroups', [...openGroups]); }
    tab = 'reminders';
    lastTasksSig = '';
    render();
    const row = document.querySelector(`#taskGroups .task[data-id="${CSS.escape(t.id)}"]`);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 2500);
    }
  }

  function card(n) {
    const li = document.createElement('li');
    li.className = `card c-${n.color}`;

    const open = document.createElement(showTrash ? 'div' : 'button');
    open.className = 'open';
    if (!showTrash) {
      open.title = 'Open on the desktop';
      open.addEventListener('click', () => api.invoke('note:show', n.id));
    }
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = when(showTrash ? n.deleted_at : n.updated_at);
    open.append(meta);
    if (n.title) {
      const t = document.createElement('div');
      t.className = 't';
      t.textContent = n.title;
      R.applyTitleDir(t, n.title);
      open.append(t);
    }
    const b = document.createElement('div');
    b.className = 'b';
    if (n.content.trim()) { b.innerHTML = R.bodyHtml(n); R.applyDirs(b); R.isolateSignedNumbers(b); } // sanitized: only b/i/u/s, lists, blocks
    else if (!n.title) { b.textContent = 'Empty note'; b.classList.add('placeholder'); }
    open.append(b);
    const tag = !showTrash && projectTag(n.project_id);
    if (tag) open.append(tag);
    li.append(open);

    const foot = document.createElement('div');
    foot.className = 'foot';
    if (showTrash) {
      const restore = button('Restore', () => api.invoke('db:restore', n.id));
      const purge = button('Delete forever', () => {
        if (!purge.classList.contains('armed')) {
          purge.classList.add('armed');
          purge.textContent = 'Click again to delete';
          setTimeout(() => { purge.classList.remove('armed'); purge.textContent = 'Delete forever'; }, 3500);
          return;
        }
        api.invoke('db:purge', n.id);
      });
      foot.append(spacer(), restore, purge);
    } else {
      const label = document.createElement('label');
      label.className = 'switch';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = n.on_desktop;
      input.addEventListener('change', () => {
        api.invoke('db:update', { id: n.id, patch: { on_desktop: input.checked } }).catch(() => { input.checked = !input.checked; });
      });
      const track = document.createElement('span');
      track.className = 'track';
      label.append(input, track, 'On desktop');
      foot.append(label);
    }
    li.append(foot);
    return li;
  }

  function button(text, onClick) {
    const b = document.createElement('button');
    b.textContent = text;
    b.addEventListener('click', onClick);
    return b;
  }
  function spacer() { const s = document.createElement('div'); s.className = 'spacer'; return s; }

  // ---- events ----
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('signInBtn');
    btn.disabled = true;
    $('loginError').textContent = '';
    try {
      await api.invoke('auth:signIn', { email: $('email').value.trim(), password: $('password').value });
      $('password').value = '';
    } catch (err) {
      $('loginError').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    } finally {
      btn.disabled = false;
    }
  });
  $('newBtn').addEventListener('click', () => (tab === 'reminders' ? openTask(null) : api.invoke('db:create', {})));
  $('search').addEventListener('input', render);
  const setTab = (t) => { tab = t; lastSig = ''; lastTasksSig = ''; render(); };
  $('tabNotes').addEventListener('click', () => setTab('notes'));
  $('tabReminders').addEventListener('click', () => setTab('reminders'));
  $('tabTrash').addEventListener('click', () => setTab('trash'));
  $('quickAdd').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('quickTitle').value.trim();
    if (!title) return;
    $('quickTitle').value = '';
    try {
      await api.invoke('db:taskCreate', { title, due_date: T.localDate(), project_id: filter || null });
    } catch {
      $('quickTitle').value = title;
    }
  });
  $('taskForm').addEventListener('submit', saveTask);
  $('taskCancel').addEventListener('click', closeTask);
  $('taskPanel').addEventListener('mousedown', (e) => { if (e.target === $('taskPanel')) closeTask(); });
  $('taskTitle').addEventListener('input', () => R.applyTitleDir($('taskTitle'), $('taskTitle').value));
  $('dueChoices').addEventListener('click', (e) => { const k = e.target.dataset && e.target.dataset.due; if (k) setDue(DUE[k]()); });
  $('taskDate').addEventListener('change', () => setDue($('taskDate').value));
  $('remindChoices').addEventListener('click', (e) => {
    const k = e.target.dataset && e.target.dataset.remind;
    if (k) setRemind(k === 'off' ? null : T.reminderChoices()[k], k);
  });
  $('taskRemind').addEventListener('change', () => setRemind(T.fromLocalInput($('taskRemind').value)));
  $('snoozeBar').addEventListener('click', async (e) => {
    const k = e.target.dataset && e.target.dataset.snooze;
    if (!k || !task.id) return;
    try {
      await api.invoke('db:taskUpdate', { id: task.id, patch: { remind_at: T.snoozeChoices()[k] } });
      closeTask();
    } catch {
      alertLine("Couldn't snooze.");
    }
  });
  $('taskDelete').addEventListener('click', async () => {
    if (!task.id) return;
    const btn = $('taskDelete');
    if (!btn.classList.contains('armed')) {
      btn.classList.add('armed');
      btn.textContent = 'Click again to delete';
      setTimeout(() => { btn.classList.remove('armed'); btn.textContent = 'Delete'; }, 3500);
      return;
    }
    btn.classList.remove('armed');
    btn.textContent = 'Delete';
    try {
      await api.invoke('db:taskUpdate', { id: task.id, patch: { deleted_at: new Date().toISOString() } });
      closeTask();
    } catch {
      alertLine("Couldn't delete the task.");
    }
  });
  api.on('app:openTask', (id) => { closeTask(); pendingTask = id; openPending(); });
  $('accountBtn').addEventListener('click', () => {
    const menu = $('accountMenu');
    menu.hidden = !menu.hidden;
    $('accountBtn').setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('mousedown', (e) => {
    if (!$('accountMenu').hidden && !$('accountMenu').contains(e.target) && !$('accountBtn').contains(e.target)) {
      $('accountMenu').hidden = true;
      $('accountBtn').setAttribute('aria-expanded', 'false');
    }
  });
  $('signOutBtn').addEventListener('click', () => { $('accountMenu').hidden = true; api.invoke('auth:signOut'); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('taskPanel').hidden) { closeTask(); return; }
    if (e.key === 'Escape') api.invoke('app:hideManager');
    if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); $('search').focus(); }
    if (e.ctrlKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      if (tab === 'reminders') $('quickTitle').focus(); else api.invoke('db:create', {});
    }
  });

  api.on('app:state', (s) => { state = s; render(); openPending(); });
  api.invoke('app:getState').then((s) => { state = s; render(); openPending(); });
  setInterval(() => { lastSig = ''; render(); }, 60000); // keep "13:05"-style times fresh
})();
