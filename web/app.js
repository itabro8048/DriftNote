// DriftNote iPhone app (PWA).
(function () {
  'use strict';
  const cfg = window.DRIFTNOTE_CONFIG;
  const R = window.DriftRich;
  const T = window.DriftTasks;
  // Login storage that survives iOS closing the Home Screen app.
  // iOS writes localStorage to disk lazily, so swiping the app away can lose the saved login.
  // IndexedDB commits each write durably; localStorage is kept as a mirror and a fallback.
  const authStorage = (() => {
    let dbPromise = null;
    function db() {
      if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
          const req = indexedDB.open('driftnote', 1);
          req.onupgradeneeded = () => req.result.createObjectStore('kv');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      }
      return dbPromise;
    }
    function run(mode, op) {
      return db().then((d) => new Promise((resolve, reject) => {
        const tx = d.transaction('kv', mode);
        const req = op(tx.objectStore('kv'));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }));
    }
    const ls = {
      get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
      set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* full or blocked */ } },
      del: (k) => { try { localStorage.removeItem(k); } catch { /* blocked */ } },
    };
    return {
      async getItem(key) {
        try {
          const v = await run('readonly', (s) => s.get(key));
          if (v != null) return v;
        } catch { /* IndexedDB unavailable: fall back */ }
        return ls.get(key);
      },
      async setItem(key, value) {
        ls.set(key, value);
        try { await run('readwrite', (s) => s.put(value, key)); } catch { /* localStorage copy remains */ }
      },
      async removeItem(key) {
        ls.del(key);
        try { await run('readwrite', (s) => s.delete(key)); } catch { /* ignore */ }
      },
    };
  })();

  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'driftnote-auth', storage: authStorage },
  });
  // Ask the browser not to evict this app's storage (granted automatically for Home Screen apps on iOS).
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const $ = (id) => document.getElementById(id);

  let user = null;
  let notes = new Map();
  let tasks = new Map();
  let projects = new Map();
  let channel = null;
  let realtimeUp = false;
  let retryTimer = null;
  let retryDelay = 2000;

  // ============================================================ helpers
  const normalize = R.searchKey;
  function check(res) {
    if (res.error) throw new Error(res.error.message);
    return res.data;
  }
  function mergeInto(map, row) {
    const cur = map.get(row.id);
    if (!cur || row.updated_at >= cur.updated_at) map.set(row.id, row);
  }
  // Rows this phone saved (id -> updated_at), so Home's "new" list leaves out your own changes.
  const mine = new Map();
  const mergeRow = (row) => { mine.set(row.id, row.updated_at); mergeInto(notes, row); };
  const mergeTask = (row) => { mine.set(row.id, row.updated_at); mergeInto(tasks, row); };
  const mergeProject = (row) => mergeInto(projects, row);

  // small local settings (this device only)
  const prefs = {
    get(k, d) { try { const v = localStorage.getItem('driftnote-' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('driftnote-' + k, JSON.stringify(v)); } catch { /* full or blocked */ } },
  };
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const CHECK_SVG = '<svg viewBox="0 0 24 24"><path d="M6 12.5l4 4 8-9"/></svg>';
  const CHEVRON_SVG = '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>';

  let toastTimer = null;
  function toast(text, actionLabel, action, ms = 5000) {
    $('toastText').textContent = text;
    const btn = $('toastAction');
    btn.hidden = !actionLabel;
    btn.textContent = actionLabel || '';
    btn.onclick = () => { $('toast').hidden = true; action && action(); };
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, ms);
  }

  function updateOffline() {
    $('offline').hidden = navigator.onLine && (realtimeUp || !user);
  }

  // ============================================================ screens
  function show(screen) {
    for (const s of ['login', 'list', 'editor']) $(s).hidden = s !== screen;
    if (screen === 'list') renderList();
  }

  // ============================================================ list
  let renderQueued = false;
  let tab = 'home'; // the app always opens on Home
  // Home's "New since you last looked": changes after the time the app was last left.
  const DAY_MS = 24 * 3600 * 1000;
  let seenSince = prefs.get('seen', null) || new Date(Date.now() - DAY_MS).toISOString();
  let hiddenAt = 0;
  const AWAY_MS = 10 * 60 * 1000; // back after this long: start again on Home
  let filter = prefs.get('project', ''); // '' = all projects

  function renderList() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      if ($('list').hidden) return;
      renderTabs();
      renderProjectBar();
      renderReminders();
      if (tab === 'home') renderHome();
      if (tab === 'notes') renderNotes();
    });
  }

  function renderTabs() {
    $('listTitle').textContent = { home: 'Home', reminders: 'Reminders', notes: 'Notes' }[tab];
    $('homePane').hidden = tab !== 'home';
    $('remindersPane').hidden = tab !== 'reminders';
    $('notesPane').hidden = tab !== 'notes';
    $('fab').setAttribute('aria-label', tab === 'reminders' ? 'New task' : 'New note');
    document.querySelectorAll('.tab').forEach((b) => {
      if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
  }

  function setTab(next) {
    if (next === tab) { window.scrollTo(0, 0); return; }
    tab = next;
    window.scrollTo(0, 0);
    renderList();
  }

  function renderNotes() {
    {
      const words = normalize($('search').value).split(/\s+/).filter(Boolean);
      const visible = [...notes.values()]
        .filter((n) => !n.deleted_at)
        .filter((n) => !filter || n.project_id === filter)
        .filter((n) => !words.length || words.every((w) => normalize(`${n.title}\n${n.content}`).includes(w)))
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
      const pinned = visible.filter((n) => n.pinned);
      const others = visible.filter((n) => !n.pinned);
      $('pinnedGrid').replaceChildren(...pinned.map(card));
      $('othersGrid').replaceChildren(...others.map(card));
      $('pinnedHead').hidden = !pinned.length;
      $('othersHead').hidden = !pinned.length || !others.length;
      $('empty').hidden = visible.length > 0;
      $('empty').textContent = words.length ? 'No matching notes.'
        : filter ? 'No notes in this project yet.' : 'No notes yet. Tap + to write one.';
    }
  }

  // ---- projects: filter bar
  const activeProjects = () => [...projects.values()].filter((p) => !p.archived_at && !p.deleted_at).sort((a, b) => a.name.localeCompare(b.name));

  function projectTag(id) {
    const p = id && projects.get(id);
    if (!p || p.deleted_at) return null;
    const tag = el('span', 'ptag');
    const dot = el('i', 'dot');
    dot.dataset.color = p.color;
    tag.append(dot, p.name);
    return tag;
  }

  function renderProjectBar() {
    if (filter && !activeProjects().some((p) => p.id === filter) && projects.size) setFilter('');
    const chip = (label, value, color) => {
      const b = el('button', 'chip');
      b.type = 'button';
      if (color) { const d = el('i', 'dot'); d.dataset.color = color; b.append(d); }
      b.append(label);
      b.setAttribute('aria-pressed', String(filter === value));
      b.addEventListener('click', () => setFilter(filter === value ? '' : value));
      return b;
    };
    const more = el('button', 'chip');
    more.type = 'button';
    more.textContent = projects.size ? '⋯' : '+ Project';
    more.setAttribute('aria-label', 'Manage projects');
    more.addEventListener('click', openProjects);
    $('projectBar').replaceChildren(chip('All', ''), ...activeProjects().map((p) => chip(p.name, p.id, p.color)), more);
  }

  function setFilter(value) {
    filter = value;
    prefs.set('project', value);
    renderList();
  }

  // ---- reminders (tasks)
  const openGroups = new Set(prefs.get('openGroups', []));
  let today = T.localDate();

  function renderReminders() {
    today = T.localDate();
    const all = T.groupTasks(tasks.values(), today);
    $('tabBadge').hidden = !all.open;
    $('tabBadge').textContent = all.open > 99 ? '99+' : String(all.open);
    if (tab !== 'reminders') return;

    const g = T.groupTasks([...tasks.values()].filter((t) => !filter || t.project_id === filter), today);
    const line = $('todayLine');
    line.replaceChildren(T.longDate(today) + ' · ');
    line.append(el('b', '', g.open ? `${g.open} left` : 'Nothing left for today 🎉'));

    const parts = [];
    const section = (title, list, cls) => {
      if (!list.length) return;
      parts.push(el('h2', 'section' + (cls ? ' ' + cls : ''), title), ...list.map(taskRow));
    };
    const folded = (key, title, list) => {
      if (!list.length) return;
      const open = openGroups.has(key);
      const h = el('h2', 'section');
      const b = el('button', 'fold');
      b.type = 'button';
      b.setAttribute('aria-expanded', String(open));
      b.append(el('span', '', `${title} · ${list.length}`));
      b.insertAdjacentHTML('beforeend', CHEVRON_SVG);
      b.addEventListener('click', () => {
        if (openGroups.has(key)) openGroups.delete(key); else openGroups.add(key);
        prefs.set('openGroups', [...openGroups]);
        renderList();
      });
      h.append(b);
      parts.push(h);
      if (open) parts.push(...list.slice(0, 100).map(taskRow));
    };
    section('Late', g.late, 'late');
    section('Today', [...g.today, ...g.doneToday]);
    folded('upcoming', 'Upcoming', g.upcoming);
    folded('nodate', 'No date', g.noDate);
    folded('done', 'Done', g.done);
    $('taskGroups').replaceChildren(...parts);

    const any = parts.length > 0;
    $('tasksEmpty').hidden = any;
    $('tasksEmpty').textContent = filter ? 'No tasks in this project yet. Tap + to add one.' : 'No tasks yet. Tap + to add one.';
  }

  // ---- home
  let showAllNew = false;
  function renderHome() {
    const inFilter = (r) => !filter || r.project_id === filter;
    $('homeDate').textContent = T.longDate(today);

    const up = T.comingUp([...tasks.values()].filter(inFilter), today);
    $('homeTasks').replaceChildren(...up.list.map(taskRow));
    $('homeTasksEmpty').hidden = up.total > 0;
    $('homeAll').textContent = up.total > up.list.length ? `All reminders (${up.total} coming up)` : 'All reminders';

    const fresh = T.changedSince([...notes.values()].filter(inFilter), [...tasks.values()].filter(inFilter), seenSince)
      .filter((x) => mine.get(x.row.id) !== x.row.updated_at);
    const shown = showAllNew ? fresh : fresh.slice(0, 5);
    $('homeNew').replaceChildren(...shown.map(newRow));
    $('homeNewEmpty').hidden = fresh.length > 0;
    $('homeMore').hidden = shown.length === fresh.length;
    $('homeMore').textContent = `Show ${fresh.length - shown.length} more`;
  }

  function newRow({ kind, row, isNew }) {
    const b = el('button', 'newrow');
    b.type = 'button';
    const icon = el('span', 'nicon n' + kind + (kind === 'task' && row.done_at ? ' done' : ''));
    if (kind === 'note') icon.dataset.color = row.color;
    const main = el('div', 'tmain');
    const firstLine = kind === 'note' ? (row.content || '').split('\n').find((l) => l.trim()) || '' : '';
    const title = kind === 'note' ? row.title || firstLine || 'Untitled note' : row.title;
    const tt = el('div', 'tt', title);
    tt.dir = 'auto'; // Hebrew reads right-to-left, but the icon stays on the left like every other row
    const meta = el('div', 'tmeta');
    const what = kind === 'note' ? (isNew ? 'New note' : 'Changed note') : row.done_at ? 'Task done' : isNew ? 'New task' : 'Changed task';
    meta.append(el('span', '', `${what} · ${T.ago(row.updated_at)}`));
    if (!filter) { const tag = projectTag(row.project_id); if (tag) meta.append(tag); }
    main.append(tt, meta);
    b.append(icon, main);
    b.addEventListener('click', () => (kind === 'note' ? openEditor(row.id) : openTask(row.id)));
    return b;
  }

  function taskRow(t) {
    const row = el('div', 'task' + (t.done_at ? ' done' : ''));
    row.dataset.id = t.id;
    const check = el('button', 'check');
    check.type = 'button';
    check.setAttribute('role', 'checkbox');
    check.setAttribute('aria-checked', String(!!t.done_at));
    check.setAttribute('aria-label', t.done_at ? 'Mark as not done' : 'Mark as done');
    check.innerHTML = CHECK_SVG;
    check.addEventListener('click', (e) => { e.stopPropagation(); toggleDone(t.id); });
    const main = el('div', 'tmain');
    const title = el('div', 'tt', t.title);
    title.dir = 'auto'; // Hebrew reads right-to-left, but the circle stays on the left like every other task
    const meta = el('div', 'tmeta');
    const remindSameDay = t.remind_at && !t.done_at && T.localDate(new Date(t.remind_at)) === t.due_date;
    if (t.due_date && t.due_date !== today && !remindSameDay) {
      meta.append(el('span', !t.done_at && t.due_date < today ? 'late' : '', T.dueLabel(t.due_date, today)));
    }
    if (t.remind_at && !t.done_at) {
      const due = new Date(t.remind_at) <= new Date();
      meta.append(el('span', 'remind' + (due ? ' due' : ''), '⏰ ' + T.reminderLabel(t.remind_at)));
    }
    if (!filter) { const tag = projectTag(t.project_id); if (tag) meta.append(tag); }
    main.append(title, meta);
    row.append(check, main);
    row.addEventListener('click', () => openTask(t.id));
    return row;
  }

  async function saveTask(id, patch, revertTo) {
    try {
      mergeTask(check(await sb.from('tasks').update(patch).eq('id', id).select('*').single()));
      return true;
    } catch {
      if (revertTo) tasks.set(id, revertTo);
      renderList();
      toast("Couldn't save the task.");
      return false;
    }
  }

  async function toggleDone(id) {
    const t = tasks.get(id);
    if (!t) return;
    const patch = { done_at: t.done_at ? null : new Date().toISOString() };
    tasks.set(id, { ...t, ...patch }); // show it right away
    renderList();
    await saveTask(id, patch, t);
  }

  function card(n) {
    const b = document.createElement('button');
    b.className = 'card';
    b.dataset.color = n.color;
    if (n.pinned) {
      const banner = document.createElement('div');
      banner.className = 'pinbanner';
      banner.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5zM12 14v6"/></svg>';
      banner.setAttribute('aria-label', 'Pinned');
      b.append(banner);
    }
    const inner = document.createElement('div');
    inner.className = 'inner';
    if (n.title) {
      const t = document.createElement('div');
      t.className = 't';
      t.textContent = n.title;
      R.applyTitleDir(t, n.title);
      inner.append(t);
    }
    if (n.content.trim()) {
      const c = document.createElement('div');
      c.className = 'c';
      c.innerHTML = R.bodyHtml(n); // sanitized: only b/i/u/s, lists and blocks
      R.applyDirs(c);
      R.isolateSignedNumbers(c);
      inner.append(c);
    }
    const tag = !filter && projectTag(n.project_id);
    if (tag) { tag.dir = R.lineDir(n.title) || R.lineDir(n.content.split('\n').find((l) => l.trim()) || '') || 'ltr'; inner.append(tag); }
    b.append(inner);
    b.addEventListener('click', () => openEditor(n.id));
    return b;
  }

  // ============================================================ opening a task from a reminder
  // A reminder notification opens ./?task=<id> (or, if the app is already open, the service worker
  // sends it a message). Once the tasks have loaded it shows the Reminders tab (what's on today) and
  // briefly highlights that task; tapping the task opens it, with Snooze on top.
  let pendingTask = new URLSearchParams(location.search).get('task');
  if (pendingTask) history.replaceState(null, '', location.pathname);
  function openPendingTask() {
    if (!pendingTask || !tasks.has(pendingTask)) return;
    const id = pendingTask;
    pendingTask = null;
    if (!$('editor').hidden) return; // writing a note: don't pull it away
    $('projectsSheet').hidden = true;
    hiddenAt = 0; // the app is coming back for this reminder: no "back after a while" jump to Home
    const t = tasks.get(id);
    if (filter && t.project_id !== filter) { filter = ''; prefs.set('project', ''); }
    // if the task is in a folded group (Upcoming, No date, Done), unfold it so the task can be seen
    const g = T.groupTasks([t], T.localDate());
    const key = g.upcoming.length ? 'upcoming' : g.noDate.length ? 'nodate' : g.done.length ? 'done' : null;
    if (key && !openGroups.has(key)) { openGroups.add(key); prefs.set('openGroups', [...openGroups]); }
    tab = 'reminders';
    window.scrollTo(0, 0);
    renderList();
    requestAnimationFrame(() => flashTask(id)); // renderList draws on the next frame
  }
  function flashTask(id) {
    const row = document.querySelector(`#remindersPane .task[data-id="${CSS.escape(id)}"]`);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 2500);
    }
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'open-task' && typeof e.data.id === 'string') {
        pendingTask = e.data.id;
        openPendingTask();
      }
    });
  }

  // ============================================================ data loading + realtime
  async function reload() {
    if (!user) return;
    try {
      const [n, t, p] = await Promise.all(['notes', 'tasks', 'projects'].map((table) => sb.from(table).select('*')));
      notes = new Map(check(n).map((r) => [r.id, r]));
      // tasks and projects load on their own, so notes still work if they fail
      if (!t.error) tasks = new Map(t.data.map((r) => [r.id, r])); else console.warn('tasks load failed', t.error.message);
      if (!p.error) projects = new Map(p.data.map((r) => [r.id, r])); else console.warn('projects load failed', p.error.message);
      renderList();
      if (!$('editor').hidden) fillProjectSelect($('noteProject'), editor.project);
      if (editor.id) editorApplyRemote();
      openPendingTask();
    } catch (e) {
      console.warn('reload failed', e.message);
    }
  }

  function onChange(payload) {
    const map = payload.table === 'tasks' ? tasks : payload.table === 'projects' ? projects : notes;
    if (payload.eventType === 'DELETE') {
      if (payload.old && payload.old.id) map.delete(payload.old.id);
    } else if (payload.new && payload.new.id) {
      mergeInto(map, payload.new);
    }
    renderList();
    if (map === notes && editor.id) editorApplyRemote();
    if (map === projects && !$('editor').hidden) fillProjectSelect($('noteProject'), editor.project);
  }

  async function unsubscribe() {
    clearTimeout(retryTimer);
    if (channel) {
      const ch = channel;
      channel = null;
      ch.__intentional = true;
      await sb.removeChannel(ch);
    }
    realtimeUp = false;
    updateOffline();
  }

  async function subscribe() {
    await unsubscribe();
    if (!user) return;
    const { data } = await sb.auth.getSession();
    if (data.session) sb.realtime.setAuth(data.session.access_token);
    // No filter: Supabase can't filter DELETE events. RLS still limits rows to mine.
    const ch = sb.channel('driftnote-web')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'notes' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'projects' }, onChange);
    channel = ch;
    ch.subscribe((st) => {
      if (ch !== channel || ch.__intentional) return;
      if (st === 'SUBSCRIBED') {
        realtimeUp = true;
        retryDelay = 2000;
        reload();
      } else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT' || st === 'CLOSED') {
        realtimeUp = false;
        clearTimeout(retryTimer);
        retryTimer = setTimeout(subscribe, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
      }
      updateOffline();
    });
  }

  // iOS suspends background pages and kills their sockets: reconnect and reload on return.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (hiddenAt && Date.now() - hiddenAt >= AWAY_MS) {
        // away for a while: a fresh start on Home, with what changed since you left
        seenSince = prefs.get('seen', seenSince);
        showAllNew = false;
        tab = 'home';
        window.scrollTo(0, 0);
      }
      hiddenAt = 0;
      if (user) { subscribe(); reload(); }
      renderList();
    } else {
      leaving();
      editorSave();
    }
  });
  function leaving() {
    hiddenAt = Date.now();
    prefs.set('seen', new Date().toISOString());
  }
  window.addEventListener('pagehide', () => { leaving(); editorSave(); });
  window.addEventListener('online', () => { updateOffline(); if (user) subscribe(); });
  window.addEventListener('offline', updateOffline);

  // ============================================================ auth
  sb.auth.onAuthStateChange((event, session) => {
    const nextUser = session ? session.user : null;
    setTimeout(async () => {
      if (event === 'TOKEN_REFRESHED' && session) { sb.realtime.setAuth(session.access_token); return; }
      const changed = (nextUser && nextUser.id) !== (user && user.id);
      user = nextUser;
      updateOffline();
      if (!user) {
        await unsubscribe();
        notes = new Map();
        tasks = new Map();
        projects = new Map();
        show('login');
      } else if (changed || event === 'INITIAL_SESSION') {
        if ($('editor').hidden) show('list');
        await subscribe();
        await reload();
        push.refresh();
      }
    }, 0);
  });

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('signInBtn').disabled = true;
    $('loginError').textContent = '';
    const { error } = await sb.auth.signInWithPassword({
      email: $('email').value.trim(),
      password: $('password').value,
    });
    $('signInBtn').disabled = false;
    if (error) $('loginError').textContent = error.message;
    else $('password').value = '';
  });

  // ============================================================ notifications (Web Push)
  const push = (() => {
    const key = cfg.VAPID_PUBLIC_KEY || '';
    const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    function keyBytes() {
      const b = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
      return Uint8Array.from(b, (c) => c.charCodeAt(0));
    }
    // A push address made with an older key (after a key change) no longer works: replace it.
    function sameKey(sub) {
      const k = sub.options && sub.options.applicationServerKey;
      if (!k) return true;
      const a = new Uint8Array(k);
      const b = keyBytes();
      return a.length === b.length && a.every((x, i) => x === b[i]);
    }
    async function subscription(create) {
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (sub && !sameKey(sub)) { await sub.unsubscribe(); sub = null; }
      if (!sub && create) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes() });
      return sub;
    }
    async function save(sub) {
      const j = sub.toJSON();
      check(await sb.from('push_subscriptions').upsert(
        { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, device: navigator.userAgent.slice(0, 300) },
        { onConflict: 'endpoint' },
      ));
    }
    return {
      /** Must be called straight from a tap (iPhone only asks for permission then). */
      async enable() {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') return perm;
        await save(await subscription(true));
        return 'granted';
      },
      /** On start: keep this device's push address up to date (it can change). */
      async refresh() {
        if (!user || !key || !supported() || Notification.permission !== 'granted') return;
        try { await save(await subscription(true)); } catch (e) { console.warn('push refresh failed', e.message); }
      },
      /** On sign out: this device stops getting notifications. */
      async forget() {
        try {
          const sub = key && supported() && await subscription(false);
          if (sub) {
            await sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
            await sub.unsubscribe();
          }
        } catch { /* signing out anyway */ }
      },
      async status() {
        if (!key) return { text: "Notifications aren't set up yet." };
        if (!supported()) {
          if (isIOS && !standalone()) {
            return { text: 'To get notifications, add DriftNote to your Home Screen (Share → Add to Home Screen) and open it from there.' };
          }
          return { text: "This browser can't show notifications." };
        }
        if (Notification.permission === 'denied') {
          return { text: 'Notifications are blocked. Turn them on in Settings → Notifications → DriftNote.' };
        }
        const sub = Notification.permission === 'granted' && await subscription(false).catch(() => null);
        if (sub) return { text: 'Notifications are on for this device. Silent mode and Focus can hide or mute them.', canTest: true };
        return { text: 'Notifications are off for this device.', canAllow: true };
      },
    };
  })();

  async function renderAccount() {
    $('accountEmail').textContent = user ? `Signed in as ${user.email}` : '';
    const st = await push.status();
    $('pushStatus').textContent = st.text;
    $('pushAllow').hidden = !st.canAllow;
    $('pushTest').hidden = !st.canTest;
  }
  function closeAccount() { $('account').hidden = true; }

  $('accountBtn').addEventListener('click', () => { $('account').hidden = false; renderAccount(); });
  $('accountClose').addEventListener('click', closeAccount);
  $('account').addEventListener('click', (e) => { if (e.target === $('account')) closeAccount(); });

  $('pushAllow').addEventListener('click', async () => {
    $('pushAllow').disabled = true;
    try {
      const result = await push.enable();
      if (result === 'denied') toast('Notifications are blocked. You can turn them on in Settings → Notifications → DriftNote.');
      else if (result !== 'granted') toast('Notifications were not allowed.');
    } catch (e) {
      toast("Couldn't turn on notifications.");
      console.warn('push enable failed', e.message);
    }
    $('pushAllow').disabled = false;
    renderAccount();
  });

  $('pushTest').addEventListener('click', async () => {
    const btn = $('pushTest');
    btn.disabled = true;
    try {
      check(await sb.from('push_tests').insert({}));
      toast('Test sent. It arrives in 1–2 minutes: you can close the app and lock the phone.', null, null, 8000);
      setTimeout(() => { btn.disabled = false; }, 60000);
    } catch {
      toast("Couldn't send the test.");
      btn.disabled = false;
    }
  });

  $('signOutBtn').addEventListener('click', async () => {
    if (!confirm(`Signed in as ${user && user.email}.\n\nSign out?`)) return;
    closeAccount();
    await push.forget();
    await sb.auth.signOut();
  });

  // ============================================================ editor
  const titleEl = $('title');
  const bodyEl = $('content');
  const FIELDS = {
    title: {
      read: () => titleEl.value,
      write: (v) => { titleEl.value = v; R.applyTitleDir(titleEl, v); },
      incoming: (row) => row.title,
      patch: (v) => ({ title: v }),
    },
    body: {
      read: () => R.normalize(bodyEl.innerHTML),
      write: (v) => { bodyEl.innerHTML = v; updatePlaceholder(); },
      incoming: (row) => R.bodyHtml(row),
      patch: (v) => ({ content_html: v, content: R.toText(v) }),
    },
  };
  const NAMES = Object.keys(FIELDS);
  const editor = {
    id: null, // null while a new note has no content yet
    creating: null,
    color: 'yellow',
    pinned: false,
    project: null,
    base: {},
    lastSent: {},
    remote: {},
    saveTimer: null,
    saving: null,
    retryTimer: null,
  };

  function updatePlaceholder() { bodyEl.classList.toggle('empty', R.isEmpty(bodyEl)); R.applyDirs(bodyEl); }
  function setSaveStatus(text) { $('saveStatus').textContent = text || ''; }

  function setEditorColor(c) {
    editor.color = c;
    $('editor').dataset.color = c;
    document.querySelectorAll('#colors button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.color === c)));
  }
  function setEditorPinned(p) {
    editor.pinned = p;
    $('pinBtn').setAttribute('aria-pressed', String(p));
    $('pinBtn').setAttribute('aria-label', p ? 'Unpin' : 'Pin');
  }

  function openEditor(id) {
    const n = id ? notes.get(id) : null;
    Object.assign(editor, { id: n ? n.id : null, creating: null, base: {}, lastSent: {}, remote: {} });
    FIELDS.title.write(n ? n.title : '');
    FIELDS.body.write(n ? R.bodyHtml(n) : '');
    for (const k of NAMES) editor.base[k] = FIELDS[k].read();
    setEditorColor(n ? n.color : window.DriftColors.pickColor(notes.values()));
    setEditorPinned(n ? n.pinned : false);
    editor.project = n ? (n.project_id || null) : (filter || null);
    fillProjectSelect($('noteProject'), editor.project);
    $('banner').hidden = true;
    $('format').hidden = true;
    $('formatBtn').setAttribute('aria-expanded', 'false');
    $('deleteBtn').hidden = !n;
    setSaveStatus('');
    show('editor');
    $('editor').querySelector('.paper').scrollTop = 0;
    history.pushState({ editor: true }, '');
    if (!n) titleEl.focus();
  }

  async function closeEditor(fromPopState) {
    await editorSave();
    editor.id = null;
    show('list');
    if (!fromPopState && history.state && history.state.editor) history.back();
  }

  window.addEventListener('popstate', () => { if (!$('editor').hidden) closeEditor(true); });
  $('backBtn').addEventListener('click', () => closeEditor(false));

  /** A realtime change arrived: apply it to the open note without clobbering what I'm typing. */
  function editorApplyRemote() {
    const n = notes.get(editor.id);
    if (!n || n.deleted_at) {
      editor.id = null;
      show('list');
      toast('This note was deleted on another device.');
      return;
    }
    setEditorColor(n.color);
    setEditorPinned(n.pinned);
    if ((n.project_id || null) !== editor.project) { editor.project = n.project_id || null; fillProjectSelect($('noteProject'), editor.project); }
    let conflict = false;
    for (const k of NAMES) {
      const f = FIELDS[k];
      const incoming = f.incoming(n);
      if (incoming === editor.base[k]) continue;
      const local = f.read();
      if (incoming === local) { editor.base[k] = incoming; editor.remote[k] = undefined; continue; }
      if (incoming === editor.lastSent[k]) { editor.base[k] = incoming; continue; } // my own save echoing back
      if (local !== editor.base[k]) { editor.remote[k] = incoming; conflict = true; } // unsaved local text
      else { f.write(incoming); editor.base[k] = f.read(); }
    }
    if (conflict) $('banner').hidden = false;
  }

  function scheduleSave() {
    clearTimeout(editor.saveTimer);
    editor.saveTimer = setTimeout(() => { editor.saveTimer = null; editorSave(); }, 500);
  }

  async function editorSave() {
    clearTimeout(editor.saveTimer);
    editor.saveTimer = null;
    if ($('editor').hidden && !editor.id && !editor.creating) return;
    if (editor.saving) await editor.saving;
    if (editor.creating) await editor.creating;

    const values = {};
    let patch = {};
    for (const k of NAMES) {
      const v = FIELDS[k].read();
      if (v !== editor.base[k] && editor.remote[k] === undefined) { values[k] = v; patch = { ...patch, ...FIELDS[k].patch(v) }; }
    }
    if (!Object.keys(values).length) return;

    // A new note is only created once it has content.
    if (!editor.id) {
      if (!titleEl.value.trim() && R.isEmpty(bodyEl)) return;
      const all = { ...FIELDS.title.patch(FIELDS.title.read()), ...FIELDS.body.patch(FIELDS.body.read()) };
      const sent = { title: FIELDS.title.read(), body: FIELDS.body.read() };
      editor.creating = (async () => {
        try {
          const row = check(await sb.from('notes')
            .insert({ ...all, color: editor.color, pinned: editor.pinned, ...(editor.project ? { project_id: editor.project } : {}) })
            .select('*').single());
          editor.id = row.id;
          editor.base = { ...sent };
          editor.lastSent = { ...sent };
          mergeRow(row);
          $('deleteBtn').hidden = false;
          setSaveStatus('');
        } catch {
          saveFailed();
        } finally {
          editor.creating = null;
        }
      })();
      await editor.creating;
      if (editor.id && NAMES.some((k) => FIELDS[k].read() !== editor.base[k])) scheduleSave(); // typed meanwhile
      return;
    }

    const id = editor.id;
    Object.assign(editor.lastSent, values);
    editor.saving = (async () => {
      try {
        const row = check(await sb.from('notes').update(patch).eq('id', id).select('*').single());
        mergeRow(row);
        if (editor.id === id) {
          Object.assign(editor.base, values);
          clearTimeout(editor.retryTimer);
          setSaveStatus('');
        }
      } catch {
        saveFailed();
      } finally {
        editor.saving = null;
      }
    })();
    await editor.saving;
  }

  function saveFailed() {
    setSaveStatus("Couldn't save — your text is kept on this screen. Retrying…");
    toast("Couldn't save. Your text is kept.");
    clearTimeout(editor.retryTimer);
    editor.retryTimer = setTimeout(editorSave, 5000);
  }

  titleEl.addEventListener('input', () => { R.applyTitleDir(titleEl, titleEl.value); scheduleSave(); });
  titleEl.addEventListener('blur', () => editorSave());
  titleEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); bodyEl.focus(); R.placeCaretAtEnd(bodyEl); }
  });
  bodyEl.addEventListener('input', () => { updatePlaceholder(); scheduleSave(); });
  bodyEl.addEventListener('blur', () => editorSave());
  bodyEl.addEventListener('paste', (e) => { R.handlePaste(e); updatePlaceholder(); scheduleSave(); });
  bodyEl.addEventListener('keydown', (e) => { if (R.handleShortcut(e)) { toolbar.refresh(); scheduleSave(); } });

  // text tools
  const toolbar = R.mountToolbar($('format'), bodyEl, () => { updatePlaceholder(); scheduleSave(); });
  $('formatBtn').addEventListener('pointerdown', (e) => e.preventDefault()); // keep the keyboard and selection
  $('formatBtn').addEventListener('click', () => {
    const f = $('format');
    f.hidden = !f.hidden;
    $('formatBtn').setAttribute('aria-expanded', String(!f.hidden));
    toolbar.refresh();
  });

  async function updateField(patch, revert) {
    if (!editor.id) return; // applied when the note is created
    try {
      const row = check(await sb.from('notes').update(patch).eq('id', editor.id).select('*').single());
      mergeRow(row);
    } catch {
      revert();
      toast("Couldn't save that change.");
    }
  }

  $('colors').addEventListener('click', (e) => {
    const c = e.target.dataset && e.target.dataset.color;
    if (!c || c === editor.color) return;
    const prev = editor.color;
    setEditorColor(c);
    updateField({ color: c }, () => setEditorColor(prev));
  });

  $('noteProject').addEventListener('change', () => {
    const prev = editor.project;
    editor.project = $('noteProject').value || null;
    updateField({ project_id: editor.project }, () => { editor.project = prev; fillProjectSelect($('noteProject'), prev); });
  });

  $('pinBtn').addEventListener('click', () => {
    const next = !editor.pinned;
    setEditorPinned(next);
    updateField({ pinned: next }, () => setEditorPinned(!next));
  });

  $('deleteBtn').addEventListener('click', async () => {
    if (!editor.id) return;
    if (!confirm('Move this note to the Trash?')) return;
    await editorSave();
    const id = editor.id;
    try {
      const row = check(await sb.from('notes')
        .update({ deleted_at: new Date().toISOString(), on_desktop: false })
        .eq('id', id).select('*').single());
      mergeRow(row);
      editor.id = null;
      await closeEditor(false);
      toast('Note moved to Trash.', 'Undo', async () => {
        try {
          mergeRow(check(await sb.from('notes').update({ deleted_at: null }).eq('id', id).select('*').single()));
          renderList();
        } catch {
          toast("Couldn't restore the note.");
        }
      }, 6000);
    } catch {
      toast("Couldn't delete the note.");
    }
  });

  $('banner').addEventListener('click', (e) => {
    if (e.target.id === 'loadRemote') {
      for (const k of NAMES) {
        if (editor.remote[k] !== undefined) {
          FIELDS[k].write(editor.remote[k]);
          editor.base[k] = FIELDS[k].read();
          editor.remote[k] = undefined;
        }
      }
      $('banner').hidden = true;
    } else if (e.target.id === 'keepMine') {
      for (const k of NAMES) {
        if (editor.remote[k] !== undefined) { editor.base[k] = editor.remote[k]; editor.remote[k] = undefined; }
      }
      $('banner').hidden = true;
      editorSave();
    }
  });

  // ============================================================ list events
  $('fab').addEventListener('click', () => (tab === 'reminders' ? openTask(null) : openEditor(null)));
  $('search').addEventListener('input', renderList);
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  $('homeAll').addEventListener('click', () => setTab('reminders'));
  $('homeMore').addEventListener('click', () => { showAllNew = true; renderList(); });
  // a new day while the app stays open
  setInterval(() => { if (T.localDate() !== today) renderList(); }, 60000);

  // ============================================================ project picker (note editor + task sheet)
  function fillProjectSelect(select, current) {
    const opts = [new Option('No project', '')];
    for (const p of activeProjects()) opts.push(new Option(p.name, p.id));
    const cur = current && projects.get(current);
    if (cur && cur.deleted_at) opts.push(new Option(`${cur.name} (in Trash)`, cur.id));
    else if (cur && cur.archived_at) opts.push(new Option(`${cur.name} (archived)`, cur.id));
    select.replaceChildren(...opts);
    select.value = cur ? cur.id : '';
  }

  // ============================================================ task sheet
  const task = { id: null, due: null, remind: null, remindKey: null };
  const DUE = { today: () => T.localDate(), tomorrow: () => T.addDays(T.localDate(), 1), week: () => T.addDays(T.localDate(), 7), none: () => null };

  function setDue(due) {
    task.due = due || null;
    $('taskDate').value = task.due || '';
    document.querySelectorAll('#dueChoices button').forEach((b) => b.setAttribute('aria-pressed', String(DUE[b.dataset.due]() === task.due)));
  }
  // ---- reminder
  function setRemind(iso, key) {
    task.remind = iso || null;
    task.remindKey = key || (iso ? null : 'off');
    $('taskRemind').value = T.toLocalInput(task.remind);
    const choices = T.reminderChoices();
    document.querySelectorAll('#remindChoices button').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.remind === task.remindKey));
      if (b.dataset.remind === 'evening') b.hidden = !choices.evening && task.remindKey !== 'evening';
    });
    updateRemindHint();
  }
  function updateRemindHint() {
    const hint = $('remindHint');
    if (!task.remind) { hint.hidden = true; return; }
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    hint.textContent = perm === 'granted'
      ? `Reminds you once, ${T.reminderLabel(task.remind)}. Silent mode and Focus can hide or mute it.`
      : 'Notifications are off on this device: turn them on in Account (top right) to get this reminder.';
    hint.hidden = false;
  }
  /** Snooze shows once a reminder has gone off and the task isn't done. */
  function showSnooze(t) {
    $('snoozeBar').hidden = !(t && t.remind_at && !t.done_at && new Date(t.remind_at) <= new Date());
  }
  async function snooze(key) {
    const id = task.id;
    const t = id && tasks.get(id);
    if (!t) return;
    const when = T.snoozeChoices()[key];
    if (await saveTask(id, { remind_at: when })) {
      closeTask();
      renderList();
      toast(`Snoozed until ${T.reminderLabel(when)}.`);
    }
  }

  function updateTaskSave() { $('taskSave').disabled = !$('taskTitle').value.trim(); }

  function openTask(id) {
    const t = id ? tasks.get(id) : null;
    task.id = t ? t.id : null;
    $('taskSheetTitle').textContent = t ? 'Task' : 'New task';
    $('taskTitle').value = t ? t.title : '';
    R.applyTitleDir($('taskTitle'), $('taskTitle').value);
    $('taskDetails').value = t ? t.details : '';
    setDue(t ? t.due_date : T.localDate());
    setRemind(t ? t.remind_at : null);
    showSnooze(t);
    fillProjectSelect($('taskProject'), t ? t.project_id : (filter || null));
    $('taskDelete').hidden = !t;
    updateTaskSave();
    $('taskSheet').hidden = false;
    if (!t) $('taskTitle').focus();
  }
  function closeTask() { $('taskSheet').hidden = true; task.id = null; }

  $('taskTitle').addEventListener('input', () => { R.applyTitleDir($('taskTitle'), $('taskTitle').value); updateTaskSave(); });
  $('taskDate').addEventListener('change', () => setDue($('taskDate').value));
  $('dueChoices').addEventListener('click', (e) => { const k = e.target.dataset && e.target.dataset.due; if (k) setDue(DUE[k]()); });
  $('taskCancel').addEventListener('click', closeTask);
  $('remindChoices').addEventListener('click', (e) => {
    const k = e.target.dataset && e.target.dataset.remind;
    if (!k) return;
    setRemind(k === 'off' ? null : T.reminderChoices()[k], k);
  });
  $('taskRemind').addEventListener('change', () => setRemind(T.fromLocalInput($('taskRemind').value)));
  $('snoozeBar').addEventListener('click', (e) => { const k = e.target.dataset && e.target.dataset.snooze; if (k) snooze(k); });

  $('taskForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('taskTitle').value.trim();
    if (!title) return;
    const fields = { title, details: $('taskDetails').value, due_date: task.due, project_id: $('taskProject').value || null, remind_at: task.remind };
    $('taskSave').disabled = true;
    try {
      if (task.id) {
        const old = tasks.get(task.id) || {};
        const patch = {};
        for (const k of Object.keys(fields)) if ((old[k] ?? null) !== (fields[k] ?? null)) patch[k] = fields[k];
        if (Object.keys(patch).length) mergeTask(check(await sb.from('tasks').update(patch).eq('id', task.id).select('*').single()));
      } else {
        mergeTask(check(await sb.from('tasks').insert(fields).select('*').single()));
      }
      closeTask();
      renderList();
    } catch {
      toast("Couldn't save the task.");
    }
    updateTaskSave();
  });

  $('taskDelete').addEventListener('click', async () => {
    const id = task.id;
    if (!id) return;
    closeTask();
    if (!(await saveTask(id, { deleted_at: new Date().toISOString() }))) return;
    renderList();
    toast('Task deleted.', 'Undo', async () => { if (await saveTask(id, { deleted_at: null })) renderList(); }, 6000);
  });

  // ============================================================ projects sheet
  const projectEdit = { id: null, color: null };

  function setProjectColor(c) {
    projectEdit.color = c;
    document.querySelectorAll('#projectColors button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.color === c)));
  }
  function unusedProjectColor() {
    return window.DriftColors.pickColor(activeProjects().map((p) => ({ color: p.color, deleted_at: null })));
  }
  function editProject(id) {
    const p = id ? projects.get(id) : null;
    projectEdit.id = p ? p.id : null;
    $('projectFormTitle').textContent = p ? 'Edit project' : 'New project';
    $('projectName').value = p ? p.name : '';
    R.applyTitleDir($('projectName'), $('projectName').value);
    setProjectColor(p ? p.color : unusedProjectColor());
    $('projectSave').textContent = p ? 'Save' : 'Add project';
    $('projectEditCancel').hidden = !p;
    $('projectArchive').hidden = !p;
    $('projectTrash').hidden = !p;
    $('projectArchiveHint').hidden = !p;
    if (p) $('projectName').focus();
  }
  function renderProjects() {
    const row = (p, kind) => { // kind: 'active' | 'archived' | 'trash'
      const archived = kind !== 'active';
      const b = el(archived ? 'div' : 'button', 'prow');
      const d = el('i', 'dot');
      d.dataset.color = p.color;
      const name = el('span', 'name', p.name);
      R.applyTitleDir(name, p.name);
      const count = [...tasks.values()].filter((t) => t.project_id === p.id && !t.deleted_at && !t.done_at).length
        + [...notes.values()].filter((n) => n.project_id === p.id && !n.deleted_at).length;
      b.append(d, name, el('span', 'hint', count ? String(count) : ''));
      if (kind === 'archived') {
        const r = el('button', 'restore', 'Bring back');
        r.type = 'button';
        r.addEventListener('click', () => setArchived(p.id, false));
        b.append(r);
      } else if (kind === 'trash') {
        const r = el('button', 'restore', 'Restore');
        r.type = 'button';
        r.addEventListener('click', () => setTrashed(p.id, false));
        const x = el('button', 'restore forever', 'Delete');
        x.type = 'button';
        x.setAttribute('aria-label', `Delete ${p.name} forever`);
        x.addEventListener('click', () => deleteForever(p.id));
        b.append(r, x);
      } else {
        b.type = 'button';
        b.addEventListener('click', () => editProject(p.id));
      }
      return b;
    };
    $('projectList').replaceChildren(...activeProjects().map((p) => row(p, 'active')));
    const byName = (a, b) => a.name.localeCompare(b.name);
    const archived = [...projects.values()].filter((p) => p.archived_at && !p.deleted_at).sort(byName);
    $('archivedHead').hidden = !archived.length;
    $('archivedList').replaceChildren(...archived.map((p) => row(p, 'archived')));
    const trashed = [...projects.values()].filter((p) => p.deleted_at).sort(byName);
    $('trashHead').hidden = !trashed.length;
    $('trashList').replaceChildren(...trashed.map((p) => row(p, 'trash')));
  }
  function openProjects() {
    editProject(null);
    renderProjects();
    $('projectsSheet').hidden = false;
  }
  function closeProjects() { $('projectsSheet').hidden = true; renderList(); }
  function nameTaken(name, exceptId) {
    const key = normalize(name.trim());
    return activeProjects().some((p) => p.id !== exceptId && normalize(p.name.trim()) === key);
  }

  async function setArchived(id, archive) {
    const p = projects.get(id);
    if (!p) return;
    if (!archive && nameTaken(p.name, id)) { toast(`There's already a project called "${p.name}". Rename one of them first.`); return; }
    try {
      mergeProject(check(await sb.from('projects')
        .update({ archived_at: archive ? new Date().toISOString() : null }).eq('id', id).select('*').single()));
      if (archive && filter === id) setFilter('');
      editProject(null);
      renderProjects();
      renderList();
      if (archive) toast('Project archived. Its notes and tasks stay.', 'Undo', () => setArchived(id, false), 6000);
    } catch {
      toast("Couldn't change the project.");
    }
  }

  async function setTrashed(id, trash) {
    const p = projects.get(id);
    if (!p) return;
    if (!trash && !p.archived_at && nameTaken(p.name, id)) { toast(`There's already a project called "${p.name}". Rename one of them first.`); return; }
    try {
      mergeProject(check(await sb.from('projects')
        .update({ deleted_at: trash ? new Date().toISOString() : null }).eq('id', id).select('*').single()));
      if (trash && filter === id) setFilter('');
      editProject(null);
      renderProjects();
      renderList();
      if (trash) toast('Project moved to Trash. Its notes and tasks stay.', 'Undo', () => setTrashed(id, false), 6000);
    } catch {
      toast("Couldn't change the project.");
    }
  }

  /** From the Trash only. The project row goes; its notes and tasks stay, without a project. */
  async function deleteForever(id) {
    const p = projects.get(id);
    if (!p || !p.deleted_at) return;
    if (!confirm(`Delete "${p.name}" forever? Its notes and tasks stay, without a project.`)) return;
    try {
      const { error } = await sb.from('projects').delete().eq('id', id);
      if (error) throw error;
      projects.delete(id);
      for (const map of [notes, tasks]) for (const r of map.values()) if (r.project_id === id) r.project_id = null;
      renderProjects();
      renderList();
    } catch {
      toast("Couldn't delete the project.");
    }
  }

  $('projectName').addEventListener('input', () => R.applyTitleDir($('projectName'), $('projectName').value));
  $('projectColors').addEventListener('click', (e) => { const c = e.target.dataset && e.target.dataset.color; if (c) setProjectColor(c); });
  $('projectEditCancel').addEventListener('click', () => editProject(null));
  $('projectArchive').addEventListener('click', () => projectEdit.id && setArchived(projectEdit.id, true));
  $('projectTrash').addEventListener('click', () => projectEdit.id && setTrashed(projectEdit.id, true));
  $('projectsClose').addEventListener('click', closeProjects);
  $('projectsSheet').addEventListener('click', (e) => { if (e.target === $('projectsSheet')) closeProjects(); });

  $('projectForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('projectName').value.trim();
    if (!name) { $('projectName').focus(); return; }
    if (nameTaken(name, projectEdit.id)) { toast(`There's already a project called "${name}".`); return; }
    try {
      if (projectEdit.id) {
        mergeProject(check(await sb.from('projects').update({ name, color: projectEdit.color }).eq('id', projectEdit.id).select('*').single()));
      } else {
        mergeProject(check(await sb.from('projects').insert({ name, color: projectEdit.color }).select('*').single()));
      }
      editProject(null);
      renderProjects();
      renderList();
    } catch {
      toast("Couldn't save the project.");
    }
  });

  // ============================================================ service worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e)));
  }
  updateOffline();
})();
