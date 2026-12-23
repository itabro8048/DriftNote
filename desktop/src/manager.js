// DriftNote "All notes" window: sign-in, choosing desktop widgets, and the Trash.
(function () {
  'use strict';
  const api = window.driftnote;
  const R = window.DriftRich;
  const $ = (id) => document.getElementById(id);
  let state = { user: null, status: 'starting', notes: [] };
  let showTrash = false;

  const normalize = (s) => s.normalize('NFKD').replace(/[֑-ׇ̀-ͯ]/g, '').toLocaleLowerCase();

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
    $('tabNotes').setAttribute('aria-selected', String(!showTrash));
    $('tabTrash').setAttribute('aria-selected', String(showTrash));
    const active = state.notes.filter((n) => !n.deleted_at);
    $('countNotes').textContent = active.length || '';
    $('countTrash').textContent = state.notes.length - active.length || '';

    const words = normalize($('search').value).split(/\s+/).filter(Boolean);
    const notes = state.notes
      .filter((n) => (showTrash ? !!n.deleted_at : !n.deleted_at))
      .filter((n) => !words.length || words.every((w) => normalize(`${n.title}\n${n.content}`).includes(w)))
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));

    const sig = JSON.stringify([showTrash, notes.map((n) => [n.id, n.updated_at, n.on_desktop, n.color])]);
    if (sig !== lastSig) {
      lastSig = sig;
      $('list').replaceChildren(...notes.map(card));
    }
    const empty = $('empty');
    empty.hidden = notes.length > 0;
    empty.innerHTML = '<svg viewBox="0 0 48 48"><path d="M10 8h28v22l-10 10H10z M28 40V30h10"/></svg>';
    empty.append(
      words.length ? 'No matching notes.' : showTrash ? 'The Trash is empty.' : 'No notes yet. Press + to write one.',
    );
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
      t.dir = 'auto';
      t.textContent = n.title;
      open.append(t);
    }
    const b = document.createElement('div');
    b.className = 'b';
    b.dir = 'auto';
    if (n.content.trim()) { b.innerHTML = R.bodyHtml(n); R.applyListDirs(b); } // sanitized: only b/i/u/s, lists, blocks
    else if (!n.title) { b.textContent = 'Empty note'; b.classList.add('placeholder'); }
    open.append(b);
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
  $('newBtn').addEventListener('click', () => api.invoke('db:create', {}));
  $('search').addEventListener('input', render);
  $('tabNotes').addEventListener('click', () => { showTrash = false; render(); });
  $('tabTrash').addEventListener('click', () => { showTrash = true; render(); });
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
    if (e.key === 'Escape') api.invoke('app:hideManager');
    if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); $('search').focus(); }
    if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); api.invoke('db:create', {}); }
  });

  api.on('app:state', (s) => { state = s; render(); });
  api.invoke('app:getState').then((s) => { state = s; render(); });
  setInterval(() => { lastSig = ''; render(); }, 60000); // keep "13:05"-style times fresh
})();
