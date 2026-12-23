// DriftNote iPhone app (PWA).
(function () {
  'use strict';
  const cfg = window.DRIFTNOTE_CONFIG;
  const R = window.DriftRich;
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
  function mergeRow(row) {
    const cur = notes.get(row.id);
    if (!cur || row.updated_at >= cur.updated_at) notes.set(row.id, row);
  }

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
  function renderList() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      if ($('list').hidden) return;
      const words = normalize($('search').value).split(/\s+/).filter(Boolean);
      const visible = [...notes.values()]
        .filter((n) => !n.deleted_at)
        .filter((n) => !words.length || words.every((w) => normalize(`${n.title}\n${n.content}`).includes(w)))
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
      const pinned = visible.filter((n) => n.pinned);
      const others = visible.filter((n) => !n.pinned);
      $('pinnedGrid').replaceChildren(...pinned.map(card));
      $('othersGrid').replaceChildren(...others.map(card));
      $('pinnedHead').hidden = !pinned.length;
      $('othersHead').hidden = !pinned.length || !others.length;
      $('empty').hidden = visible.length > 0;
      $('empty').textContent = words.length ? 'No matching notes.' : 'No notes yet. Tap + to write one.';
    });
  }

  function card(n) {
    const b = document.createElement('button');
    b.className = 'card';
    b.dataset.color = n.color;
    if (n.pinned) {
      const banner = document.createElement('div');
      banner.className = 'pinbanner';
      banner.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5zM12 14v6"/></svg>';
      banner.append('Pinned');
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
    b.append(inner);
    b.addEventListener('click', () => openEditor(n.id));
    return b;
  }

  // ============================================================ data loading + realtime
  async function reload() {
    if (!user) return;
    try {
      const data = check(await sb.from('notes').select('*'));
      notes = new Map(data.map((n) => [n.id, n]));
      renderList();
      if (editor.id) editorApplyRemote();
    } catch (e) {
      console.warn('reload failed', e.message);
    }
  }

  function onChange(payload) {
    if (payload.eventType === 'DELETE') {
      if (payload.old && payload.old.id) notes.delete(payload.old.id);
    } else if (payload.new && payload.new.id) {
      mergeRow(payload.new);
    }
    renderList();
    if (editor.id) editorApplyRemote();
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
      .on('postgres_changes', { event: '*', schema: 'public', table: 'notes' }, onChange);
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
      if (user) { subscribe(); reload(); }
    } else {
      editorSave();
    }
  });
  window.addEventListener('pagehide', () => editorSave());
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
        if (sub) return { text: 'Notifications are on for this device.', canTest: true };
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
            .insert({ ...all, color: editor.color, pinned: editor.pinned })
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
  $('fab').addEventListener('click', () => openEditor(null));
  $('search').addEventListener('input', renderList);

  // ============================================================ service worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e)));
  }
  updateOffline();
})();
