// DriftNote desktop note window.
(function () {
  'use strict';
  const api = window.driftnote;
  const R = window.DriftRich;
  const id = new URLSearchParams(location.search).get('id');
  const $ = (x) => document.getElementById(x);

  const titleEl = $('title');
  const bodyEl = $('body');
  const menu = $('menu');
  const format = $('format');
  const banner = $('banner');

  // Two synced fields. `read` = current local value, `write` = show a value, `incoming` = the row's value.
  const FIELDS = {
    title: {
      read: () => titleEl.value,
      write: (v) => { titleEl.value = v; updateUntitled(); },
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

  // Per field: base = last value known to be on the server; lastSent = last value this window sent;
  // remote = a newer server value held back because I have unsaved text (conflict banner).
  const base = {};
  const lastSent = {};
  const remote = {};
  let color = 'yellow';
  let loaded = false;
  let saveTimer = null;
  let saving = null;
  let retryTimer = null;

  // ---------- small UI helpers ----------
  let toastTimer = null;
  function toast(text, isError, ms = 3500) {
    const t = $('toast');
    t.textContent = text;
    t.classList.toggle('error', !!isError);
    t.hidden = false;
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }
  function hideToast() { clearTimeout(toastTimer); $('toast').hidden = true; }

  function updatePlaceholder() { bodyEl.classList.toggle('empty', R.isEmpty(bodyEl)); R.applyDirs(bodyEl); }

  function setColor(c) {
    color = c;
    document.body.dataset.color = c;
    document.querySelectorAll('#swatches button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.color === c)));
  }

  function openPopup(which) {
    for (const [p, btn] of [[menu, $('menuBtn')]]) {
      const open = p === which && p.hidden;
      p.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
    }
    disarmDelete();
  }
  function closePopups() { openPopup(null); }

  // ---------- receiving ----------
  function applyRow(row) {
    if (!row || row.id !== id) return;
    setColor(row.color);
    document.title = row.title || 'DriftNote';
    if (!loaded) {
      loaded = true;
      for (const n of NAMES) { FIELDS[n].write(FIELDS[n].incoming(row)); base[n] = FIELDS[n].read(); }
      if (!row.title && !row.content) titleEl.focus();
      return;
    }
    let conflict = false;
    for (const n of NAMES) {
      const f = FIELDS[n];
      const incoming = f.incoming(row);
      if (incoming === base[n]) continue; // nothing new for this field
      const local = f.read();
      if (incoming === local) { base[n] = incoming; remote[n] = undefined; continue; }
      if (incoming === lastSent[n]) { base[n] = incoming; continue; } // echo of my own save: keep typing
      if (local !== base[n]) { remote[n] = incoming; conflict = true; } // never overwrite unsaved text
      else { f.write(incoming); base[n] = f.read(); }
    }
    if (conflict) banner.hidden = false;
  }

  // ---------- saving ----------
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = null; save(); }, 500);
  }

  async function save() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!loaded) return;
    if (saving) await saving;
    const values = {};
    let patch = {};
    for (const n of NAMES) {
      const v = FIELDS[n].read();
      // while a conflict is open for a field, wait for the user's choice
      if (v !== base[n] && remote[n] === undefined) { values[n] = v; patch = { ...patch, ...FIELDS[n].patch(v) }; }
    }
    if (!Object.keys(values).length) return;
    Object.assign(lastSent, values);
    saving = (async () => {
      try {
        await api.invoke('db:update', { id, patch });
        Object.assign(base, values);
        clearTimeout(retryTimer);
        if ($('toast').classList.contains('error')) hideToast(); // clear an earlier "couldn't save"
      } catch {
        toast("Couldn't save — your text is kept. Retrying…", true, 0);
        clearTimeout(retryTimer);
        retryTimer = setTimeout(save, 4000);
      } finally {
        saving = null;
      }
    })();
    await saving;
  }

  async function flush() {
    await save();
    return { title: titleEl.value, content: R.toText(bodyEl.innerHTML) };
  }

  titleEl.addEventListener('input', () => { updateUntitled(); scheduleSave(); });
  titleEl.addEventListener('blur', () => save());
  titleEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || (e.key === 'ArrowDown' && !e.shiftKey)) {
      e.preventDefault();
      bodyEl.focus();
      R.placeCaretAtEnd(bodyEl);
    }
  });
  bodyEl.addEventListener('input', () => { updatePlaceholder(); scheduleSave(); });
  bodyEl.addEventListener('blur', () => save());
  bodyEl.addEventListener('paste', (e) => { R.handlePaste(e); scheduleSave(); });
  bodyEl.addEventListener('keydown', (e) => { if (R.handleShortcut(e)) { toolbar.refresh(); scheduleSave(); } });
  // clicking the empty space under the text focuses the end of the note
  $('scroll').addEventListener('mousedown', (e) => {
    if (e.target === $('scroll')) { e.preventDefault(); bodyEl.focus(); R.placeCaretAtEnd(bodyEl); }
  });

  // ---------- text tools ----------
  const toolbar = R.mountToolbar(format, bodyEl, () => { updatePlaceholder(); scheduleSave(); });

  // ---------- focused vs. not (like Sticky Notes: full header + tools only while focused) ----------
  function setFocused(on) {
    document.body.classList.toggle('focused', on);
    if (!on) { closePopups(); toolbar.closeGroups(); }
  }
  window.addEventListener('focus', () => setFocused(true));
  window.addEventListener('blur', () => setFocused(false));
  function updateUntitled() { document.body.classList.toggle('untitled', !titleEl.value.trim()); R.applyTitleDir(titleEl, titleEl.value); }

  // ---------- menu: colors, notes list, delete ----------
  $('menuBtn').addEventListener('click', () => openPopup(menu));
  $('swatches').addEventListener('click', async (e) => {
    const c = e.target.dataset && e.target.dataset.color;
    if (!c) return;
    closePopups();
    if (c === color) return;
    const prev = color;
    setColor(c);
    try {
      await api.invoke('db:update', { id, patch: { color: c } });
    } catch {
      setColor(prev);
      toast("Couldn't change the color.", true);
    }
  });
  $('notesList').addEventListener('click', () => { closePopups(); api.invoke('app:showManager'); });

  const delBtn = $('del');
  let armTimer = null;
  function disarmDelete() {
    clearTimeout(armTimer);
    delBtn.classList.remove('armed');
    $('delLabel').textContent = 'Delete note';
  }
  delBtn.addEventListener('click', async () => {
    if (!delBtn.classList.contains('armed')) {
      delBtn.classList.add('armed');
      $('delLabel').textContent = 'Click again to delete';
      clearTimeout(armTimer);
      armTimer = setTimeout(disarmDelete, 3500);
      return;
    }
    disarmDelete();
    closePopups();
    await save();
    try {
      await api.invoke('db:trash', id);
    } catch {
      toast("Couldn't delete the note.", true);
    }
  });

  // ---------- header ----------
  async function newNote() {
    try { await api.invoke('db:create'); } catch { toast("Couldn't create a note.", true); }
  }
  $('new').addEventListener('click', newNote);
  $('hide').addEventListener('click', async () => api.invoke('note:hide', await flush()));

  // ---------- conflict banner ----------
  $('loadRemote').addEventListener('click', () => {
    for (const n of NAMES) {
      if (remote[n] !== undefined) { FIELDS[n].write(remote[n]); base[n] = FIELDS[n].read(); remote[n] = undefined; }
    }
    banner.hidden = true;
  });
  $('keepMine').addEventListener('click', () => {
    for (const n of NAMES) {
      if (remote[n] !== undefined) { base[n] = remote[n]; remote[n] = undefined; }
    }
    banner.hidden = true;
    save(); // my text replaces the other version
  });

  // ---------- global keys / clicks ----------
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newNote(); }
    if (e.key === 'Escape') closePopups();
  });
  document.addEventListener('mousedown', (e) => {
    // the menu closes on any outside click
    if (!menu.hidden && !menu.contains(e.target) && !$('menuBtn').contains(e.target)) closePopups();
  });

  // ---------- wiring ----------
  setFocused(document.hasFocus());
  api.on('note:data', applyRow);
  api.on('note:flush', async () => api.send('note:flushDone', await flush()));
  api.invoke('note:get', id).then(applyRow);
})();
