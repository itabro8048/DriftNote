// DriftNote hub (hidden window): the only Supabase client on the PC.
// Owns the session, one realtime channel, and the full lists of notes, tasks and projects, which it
// broadcasts to the main process. When the server sends a task reminder to the phone, the same alert
// arrives here as a realtime change (remind_sent_at) and is passed on as a Windows notification.
(function () {
  'use strict';
  const api = window.driftnote;
  const cfg = window.DRIFTNOTE_CONFIG;
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'driftnote-auth' },
  });

  const RELOAD_EVERY_MS = 10 * 60 * 1000;
  let user = null;
  let status = 'starting'; // starting | signedOut | connecting | online | offline
  let notes = new Map();
  let tasks = new Map();
  let projects = new Map();
  const ALERT_FRESH_MS = 3 * 60 * 1000; // an alert older than this (e.g. after sleep) is not shown
  let channel = null;
  let retryTimer = null;
  let retryDelay = 2000;

  // ---- broadcasting (coalesced) ----
  let publishQueued = false;
  function publish() {
    if (publishQueued) return;
    publishQueued = true;
    queueMicrotask(() => {
      publishQueued = false;
      api.send('hub:state', {
        user: user ? { id: user.id, email: user.email } : null,
        status,
        notes: [...notes.values()],
        tasks: [...tasks.values()],
        projects: [...projects.values()],
      });
    });
  }

  /** Apply a row only if it is not older than what we have (updated_at >= local). */
  function mergeInto(map, row) {
    const cur = map.get(row.id);
    if (!cur || row.updated_at >= cur.updated_at) map.set(row.id, row);
  }
  const mergeRow = (row) => mergeInto(notes, row);
  const TABLES = { notes: () => notes, tasks: () => tasks, projects: () => projects };

  // ---- loading ----
  async function reload() {
    if (!user) return;
    const [n, t, p] = await Promise.all(['notes', 'tasks', 'projects'].map((table) => sb.from(table).select('*')));
    if (n.error) {
      console.error('reload failed', n.error.message);
      status = 'offline';
      publish();
      return;
    }
    notes = new Map(n.data.map((r) => [r.id, r]));
    // tasks and projects load on their own, so notes still work if they fail
    if (!t.error) tasks = new Map(t.data.map((r) => [r.id, r])); else console.warn('tasks load failed', t.error.message);
    if (!p.error) projects = new Map(p.data.map((r) => [r.id, r])); else console.warn('projects load failed', p.error.message);
    publish();
  }

  // ---- realtime ----
  function onChange(payload) {
    const map = (TABLES[payload.table] || TABLES.notes)();
    if (payload.eventType === 'DELETE') {
      // With RLS on, DELETE payloads only carry the primary key.
      if (payload.old && payload.old.id) map.delete(payload.old.id);
    } else if (payload.new && payload.new.id) {
      if (map === tasks) checkAlert(tasks.get(payload.new.id), payload.new);
      mergeInto(map, payload.new);
    }
    publish();
  }

  /** The server just sent a reminder for this task (to the phone): show it on Windows too. */
  function checkAlert(prev, row) {
    const sent = row.remind_sent_at;
    if (!sent || (prev && prev.remind_sent_at === sent)) {
      // no new alert; if it stopped (done, Trash, new time), its Windows notification goes away
      if (prev && prev.remind_sent_at && (row.done_at || row.deleted_at || row.remind_at !== prev.remind_at)) {
        api.send('hub:alertClear', { id: row.id });
      }
      return;
    }
    if (row.done_at || row.deleted_at || Date.now() - Date.parse(sent) > ALERT_FRESH_MS) return;
    const late = row.remind_count === 1 && Date.parse(sent) - Date.parse(row.remind_at) > 3600e3;
    api.send('hub:alert', { id: row.id, title: row.title, count: row.remind_count, late });
  }

  async function unsubscribe() {
    clearTimeout(retryTimer);
    if (channel) {
      const ch = channel;
      channel = null;
      ch.__intentional = true;
      await sb.removeChannel(ch);
    }
  }

  async function subscribe() {
    await unsubscribe();
    if (!user) return;
    status = 'connecting';
    publish();
    const { data } = await sb.auth.getSession();
    if (data.session) sb.realtime.setAuth(data.session.access_token);
    // No filter: Supabase can't filter DELETE events. RLS still scopes inserts/updates to me.
    const ch = sb
      .channel('driftnote-hub')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'notes' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'projects' }, onChange);
    channel = ch;
    ch.subscribe((st, err) => {
      if (ch !== channel || ch.__intentional) return;
      if (st === 'SUBSCRIBED') {
        status = 'online';
        retryDelay = 2000;
        reload(); // a (re)connect may have missed changes
      } else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT' || st === 'CLOSED') {
        if (err) console.warn('realtime', st, err.message);
        status = 'offline';
        clearTimeout(retryTimer);
        retryTimer = setTimeout(subscribe, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
      }
      publish();
    });
  }

  // ---- auth ----
  sb.auth.onAuthStateChange((event, session) => {
    // Never await Supabase calls inside this callback (can deadlock): defer them.
    const nextUser = session ? session.user : null;
    setTimeout(async () => {
      if (event === 'TOKEN_REFRESHED' && session) {
        sb.realtime.setAuth(session.access_token);
        return;
      }
      const changed = (nextUser && nextUser.id) !== (user && user.id);
      user = nextUser;
      if (!user) {
        await unsubscribe();
        notes = new Map();
        tasks = new Map();
        projects = new Map();
        status = 'signedOut';
        publish();
      } else if (changed || event === 'INITIAL_SESSION') {
        await subscribe();
        await reload();
      }
    }, 0);
  });

  // ---- calls from the main process ----
  function patchLocal(id, patch) {
    const cur = notes.get(id);
    if (cur) {
      notes.set(id, { ...cur, ...patch });
      publish();
    }
  }

  function check(res) {
    if (res.error) throw new Error(res.error.message);
    return res.data;
  }

  const methods = {
    async signIn({ email, password }) {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw new Error(error.message);
      return true;
    },
    async signOut() {
      await sb.auth.signOut();
      return true;
    },
    async create(fields) {
      const row = check(await sb.from('notes').insert(fields).select('*').single());
      mergeRow(row);
      publish();
      return row;
    },
    async update({ id, patch }) {
      patchLocal(id, patch); // optimistic; the server row (or a reload on failure) follows
      try {
        const row = check(await sb.from('notes').update(patch).eq('id', id).select('*').single());
        mergeRow(row);
        publish();
        return row;
      } catch (e) {
        reload();
        throw e;
      }
    },
    async trash({ id }) {
      return methods.update({ id, patch: { deleted_at: new Date().toISOString(), on_desktop: false } });
    },
    async restore({ id }) {
      return methods.update({ id, patch: { deleted_at: null } });
    },
    // tasks (the Reminders tab); projects are managed in the phone app
    async taskCreate({ fields }) {
      const row = check(await sb.from('tasks').insert(fields).select('*').single());
      mergeInto(tasks, row);
      publish();
      return row;
    },
    async taskUpdate({ id, patch }) {
      const cur = tasks.get(id);
      if (cur) { tasks.set(id, { ...cur, ...patch }); publish(); } // optimistic
      try {
        const row = check(await sb.from('tasks').update(patch).eq('id', id).select('*').single());
        mergeInto(tasks, row);
        publish();
        return row;
      } catch (e) {
        reload();
        throw e;
      }
    },
    async purge({ id }) {
      check(await sb.from('notes').delete().eq('id', id));
      notes.delete(id);
      publish();
      return true;
    },
  };

  api.on('hub:call', async ({ reqId, method, args }) => {
    try {
      if (!methods[method]) throw new Error(`Unknown method ${method}`);
      const result = await methods[method](args || {});
      api.send('hub:reply', { reqId, ok: true, result });
    } catch (e) {
      api.send('hub:reply', { reqId, ok: false, error: e.message || String(e) });
    }
  });

  api.on('hub:reload', async ({ resubscribe }) => {
    if (!user) return;
    if (resubscribe) await subscribe();
    await reload();
  });

  window.addEventListener('online', () => { if (user) subscribe(); });
  setInterval(reload, RELOAD_EVERY_MS);
  publish();
})();
