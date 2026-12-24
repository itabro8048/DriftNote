// DriftNote desktop: main process.
// - A hidden "hub" window owns the single Supabase client and realtime channel.
// - The main process mirrors the hub's note list into one frameless window per on_desktop note.
// - The "All notes" manager window handles sign-in, choosing widgets, the Trash, and the Reminders tab.
// - Task reminders the server sends to the phone also show here as Windows notifications (see hub.js).
const {
  app, BrowserWindow, ipcMain, Menu, Notification, Tray, nativeImage, nativeTheme, powerMonitor, screen, shell,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const config = require('./config.js');
const { pickColor } = require('./colors.js');

// Note body colors (match note.css): a soft tint in light mode, a dark body in Windows dark mode.
const TINTS = {
  yellow: '#fff7d1', green: '#e4f9e0', pink: '#ffe4f1', purple: '#f2e6ff',
  blue: '#e2f1ff', gray: '#f3f2f1', charcoal: '#3a3a3a',
};
function noteBg(color) {
  if (nativeTheme.shouldUseDarkColors) return color === 'charcoal' ? '#303030' : '#262626';
  return TINTS[color] || TINTS.yellow;
}
const managerBg = () => (nativeTheme.shouldUseDarkColors ? '#202020' : '#f3f3f3');
const DEFAULT_SIZE = { w: 280, h: 280 };
const PRELOAD = path.join(__dirname, 'preload.js');
const ICON = path.join(__dirname, '..', 'assets', 'icon.png');

// ---------------------------------------------------------------- single instance
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}
app.setAppUserModelId('com.driftnote.desktop');

// ---------------------------------------------------------------- state
let hub = null;
let manager = null;
let tray = null;
let isQuitting = false; // true once the app (or Windows) is shutting down: closing windows then must not change on_desktop
let quitPrepared = false;
let updateReady = false;
let manualUpdateCheck = false;
let shownLoginOnce = false;

let state = { user: null, status: 'starting', notes: [], tasks: [], projects: [] };
let notesById = new Map();
const noteWindows = new Map(); // id -> { win, lastSentJson, closingBySync, flushedForClose, finalText, geomTimer }

// ---------------------------------------------------------------- prefs (stored locally)
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json');
let prefs = { alwaysOnTop: false };
function loadPrefs() {
  try { prefs = { ...prefs, ...JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) }; } catch { /* first run */ }
}
function savePrefs() {
  try { fs.writeFileSync(prefsFile(), JSON.stringify(prefs, null, 2)); } catch (e) { console.error(e); }
}

// ---------------------------------------------------------------- hub RPC
let reqSeq = 0;
const pending = new Map();

function hubCall(method, args = {}) {
  return new Promise((resolve, reject) => {
    if (!hub || hub.isDestroyed()) { reject(new Error('Not ready yet')); return; }
    const reqId = ++reqSeq;
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error('Timed out talking to the server'));
    }, 20000);
    pending.set(reqId, { resolve, reject, timer });
    hub.webContents.send('hub:call', { reqId, method, args });
  });
}

ipcMain.on('hub:reply', (event, { reqId, ok, result, error }) => {
  if (!hub || event.sender !== hub.webContents) return;
  const p = pending.get(reqId);
  if (!p) return;
  pending.delete(reqId);
  clearTimeout(p.timer);
  if (ok) p.resolve(result); else p.reject(new Error(error || 'Failed'));
});

ipcMain.on('hub:state', (event, next) => {
  if (!hub || event.sender !== hub.webContents) return;
  state = next;
  notesById = new Map(next.notes.map((n) => [n.id, n]));
  if (!state.user && state.status === 'signedOut' && !shownLoginOnce) {
    shownLoginOnce = true;
    showManager();
  }
  syncNoteWindows();
  if (manager && !manager.isDestroyed()) manager.webContents.send('app:state', state);
  rebuildTrayMenu();
});

function createHub() {
  hub = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false, // keep realtime heartbeats and token refresh running while hidden
    },
  });
  watchSessionEnd(hub);
  hub.loadFile(path.join(__dirname, 'hub.html'));
  hub.webContents.on('render-process-gone', () => {
    if (isQuitting) return;
    console.error('Hub crashed; restarting');
    setTimeout(() => { hub.destroy(); createHub(); }, 1000);
  });
}

function reloadHub(resubscribe) {
  if (hub && !hub.isDestroyed()) hub.webContents.send('hub:reload', { resubscribe });
}

// ---------------------------------------------------------------- geometry helpers
function intersectArea(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** True if at least half of the rectangle is inside one display's work area (multi-monitor aware). */
function isMostlyVisible(rect) {
  const area = rect.width * rect.height;
  return screen.getAllDisplays().some((d) => intersectArea(rect, d.workArea) >= area * 0.5);
}

let cascade = 0;
function defaultRect(near) {
  const wa = screen.getPrimaryDisplay().workArea;
  if (near) {
    const r = { x: near.x + 30, y: near.y + 30, width: near.width, height: near.height };
    if (isMostlyVisible(r)) return r;
  }
  const step = (cascade++ % 8) * 28;
  return {
    x: wa.x + wa.width - DEFAULT_SIZE.w - 40 - step,
    y: wa.y + 40 + step,
    width: DEFAULT_SIZE.w,
    height: DEFAULT_SIZE.h,
  };
}

function rectFromRow(row) {
  if ([row.desktop_x, row.desktop_y, row.desktop_w, row.desktop_h].some((v) => v == null)) return null;
  const r = {
    x: row.desktop_x, y: row.desktop_y,
    width: Math.max(200, row.desktop_w), height: Math.max(150, row.desktop_h),
  };
  return isMostlyVisible(r) ? r : null;
}

// ---------------------------------------------------------------- note windows
function isShown(row) {
  return row.on_desktop && !row.deleted_at;
}

function syncNoteWindows() {
  const wanted = new Set(state.user ? state.notes.filter(isShown).map((n) => n.id) : []);
  for (const [id, entry] of noteWindows) {
    if (!wanted.has(id)) {
      entry.closingBySync = true;
      if (!entry.win.isDestroyed()) entry.win.close();
    }
  }
  for (const id of wanted) {
    const row = notesById.get(id);
    if (!noteWindows.has(id)) openNoteWindow(row, { focus: false });
    else sendNoteData(id);
  }
}

function sendNoteData(id) {
  const entry = noteWindows.get(id);
  const row = notesById.get(id);
  if (!entry || !row || entry.win.isDestroyed()) return;
  const json = JSON.stringify(row);
  if (json === entry.lastSentJson) return;
  entry.lastSentJson = json;
  entry.win.webContents.send('note:data', row);
  entry.win.setBackgroundColor(noteBg(row.color));
}

function openNoteWindow(row, { focus, near } = {}) {
  const existing = noteWindows.get(row.id);
  if (existing && !existing.win.isDestroyed()) {
    if (focus) { existing.win.show(); existing.win.focus(); }
    return existing.win;
  }
  let rect = rectFromRow(row);
  const needsSave = !rect;
  if (!rect) rect = defaultRect(near);

  const win = new BrowserWindow({
    ...rect,
    minWidth: 200,
    minHeight: 150,
    frame: false,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: prefs.alwaysOnTop,
    backgroundColor: noteBg(row.color),
    icon: ICON,
    title: row.title || 'DriftNote',
    webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true },
  });
  const entry = { win, lastSentJson: null, closingBySync: false, flushedForClose: false, finalText: null, geomTimer: null };
  noteWindows.set(row.id, entry);
  watchSessionEnd(win);

  win.loadFile(path.join(__dirname, 'note.html'), { query: { id: row.id } });
  win.once('ready-to-show', () => {
    if (focus) { win.show(); win.focus(); } else win.showInactive();
  });
  win.webContents.on('did-finish-load', () => { entry.lastSentJson = null; sendNoteData(row.id); });

  const saveGeometry = () => {
    clearTimeout(entry.geomTimer);
    entry.geomTimer = setTimeout(() => {
      if (win.isDestroyed() || isQuitting) return;
      const b = win.getBounds();
      const cur = notesById.get(row.id);
      if (cur && cur.desktop_x === b.x && cur.desktop_y === b.y && cur.desktop_w === b.width && cur.desktop_h === b.height) return;
      hubCall('update', {
        id: row.id,
        patch: { desktop_x: b.x, desktop_y: b.y, desktop_w: b.width, desktop_h: b.height },
      }).catch((e) => console.error('geometry save failed', e.message));
    }, 600);
  };
  win.on('moved', saveGeometry);
  win.on('resized', saveGeometry);
  if (needsSave) saveGeometry();

  win.on('close', (e) => {
    if (isQuitting || entry.closingBySync) return;
    if (!entry.flushedForClose) {
      // Alt+F4 or similar: let the window save its text first, then close again.
      e.preventDefault();
      entry.flushedForClose = true;
      requestFlush(win).then((finalText) => {
        entry.finalText = finalText;
        if (!win.isDestroyed()) win.close();
      });
      return;
    }
    // A user close = "remove from desktop" (the note is kept). An empty note is discarded.
    const text = entry.finalText || notesById.get(row.id) || {};
    const isEmpty = !String(text.title || '').trim() && !String(text.content || '').trim();
    const op = isEmpty
      ? hubCall('purge', { id: row.id })
      : hubCall('update', { id: row.id, patch: { on_desktop: false } });
    op.catch((err) => console.error('close update failed', err.message));
  });
  win.on('closed', () => {
    clearTimeout(entry.geomTimer);
    if (noteWindows.get(row.id) === entry) noteWindows.delete(row.id);
  });
  return win;
}

/** Ask a note window to save pending text. Resolves with { title, content } or null after a timeout. */
const flushWaiters = new Map(); // webContents.id -> resolve[]
function requestFlush(win) {
  return new Promise((resolve) => {
    if (win.isDestroyed()) { resolve(null); return; }
    const id = win.webContents.id;
    const list = flushWaiters.get(id) || [];
    list.push(resolve);
    flushWaiters.set(id, list);
    win.webContents.send('note:flush');
    setTimeout(() => resolve(null), 1500);
  });
}
ipcMain.on('note:flushDone', (event, text) => {
  const list = flushWaiters.get(event.sender.id) || [];
  flushWaiters.delete(event.sender.id);
  list.forEach((r) => r(text));
});

// ---------------------------------------------------------------- quitting / Windows shutdown
function markQuitting() { isQuitting = true; }

function watchSessionEnd(win) {
  // Windows shutdown / logoff: windows get closed before before-quit fires.
  win.on('query-session-end', markQuitting);
  win.on('session-end', markQuitting);
}
powerMonitor.on('shutdown', markQuitting);

async function prepareQuit() {
  isQuitting = true;
  const wins = [...noteWindows.values()].map((e) => e.win).filter((w) => !w.isDestroyed());
  await Promise.all(wins.map(requestFlush));
  const deadline = Date.now() + 3000;
  while (pending.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  quitPrepared = true;
}

app.on('before-quit', (e) => {
  isQuitting = true;
  if (quitPrepared) return;
  e.preventDefault();
  prepareQuit().then(() => app.quit());
});

// ---------------------------------------------------------------- reminders as Windows notifications
// Each reminder goes off once. Reminders arriving together (within a moment) share one notification.
const GROUP_MS = 1500;
const SHOW_TITLES = 4;
const alerts = new Map(); // task id -> { n: Notification, ids: Set } (kept so clicks keep working and it can be closed)
let pendingAlerts = [];
let alertTimer = null;

ipcMain.on('hub:alert', (event, { id, title, late }) => {
  if (!hub || event.sender !== hub.webContents || !Notification.isSupported()) return;
  pendingAlerts = pendingAlerts.filter((a) => a.id !== id);
  pendingAlerts.push({ id, title: String(title || 'DriftNote').slice(0, 200), late: !!late });
  clearTimeout(alertTimer);
  alertTimer = setTimeout(showAlerts, GROUP_MS);
});

function showAlerts() {
  const list = pendingAlerts;
  pendingAlerts = [];
  if (!list.length) return;
  let title, body;
  if (list.length === 1) {
    title = list[0].title;
    body = list[0].late ? 'Missed reminder' : 'Reminder';
  } else {
    title = `${list.length} ${list.every((a) => a.late) ? 'missed reminders' : 'reminders'}`;
    const lines = list.slice(0, SHOW_TITLES).map((a) => a.title);
    if (list.length > SHOW_TITLES) lines.push(`and ${list.length - SHOW_TITLES} more`);
    body = lines.join('\n');
  }
  for (const a of list) closeAlert(a.id);
  const entry = { n: new Notification({ title, body, icon: ICON, timeoutType: 'never' }), ids: new Set(list.map((a) => a.id)) };
  entry.n.on('click', () => openTaskInManager(list[0].id));
  entry.n.on('close', () => { for (const id of entry.ids) if (alerts.get(id) === entry) alerts.delete(id); });
  for (const id of entry.ids) alerts.set(id, entry);
  entry.n.show();
  console.log(`[alert] ${[...entry.ids].join(',')} ${title} / ${body.replace(/\n/g, ' | ')}`);
}

/** The task is done, deleted or has a new time: take it off its notification (closed when none are left). */
function closeAlert(id) {
  const entry = alerts.get(id);
  if (!entry) return false;
  alerts.delete(id);
  entry.ids.delete(id);
  if (!entry.ids.size) entry.n.close();
  return true;
}

ipcMain.on('hub:alertClear', (event, { id }) => {
  if (!hub || event.sender !== hub.webContents) return;
  pendingAlerts = pendingAlerts.filter((a) => a.id !== id);
  if (closeAlert(id)) console.log(`[alert-clear] ${id}`);
});

function openTaskInManager(id) {
  showManager();
  const send = () => manager.webContents.send('app:openTask', id);
  if (manager.webContents.isLoading()) manager.webContents.once('did-finish-load', send);
  else send();
}

// ---------------------------------------------------------------- manager window
function showManager() {
  if (manager && !manager.isDestroyed()) {
    manager.show();
    manager.focus();
    return;
  }
  manager = new BrowserWindow({
    width: 440,
    height: 640,
    minWidth: 340,
    minHeight: 400,
    title: 'DriftNote',
    icon: ICON,
    autoHideMenuBar: true,
    show: false,
    backgroundColor: managerBg(),
    webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true },
  });
  watchSessionEnd(manager);
  manager.setMenu(null);
  manager.loadFile(path.join(__dirname, 'manager.html'));
  manager.once('ready-to-show', () => manager.show());
  manager.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    manager.hide();
  });
}

// ---------------------------------------------------------------- IPC from windows
function fromNote(event) {
  for (const [id, entry] of noteWindows) if (entry.win.webContents === event.sender) return id;
  return null;
}

ipcMain.handle('app:getState', () => ({ ...state, prefs }));
ipcMain.handle('app:hideManager', () => manager && manager.hide());
ipcMain.handle('app:showManager', () => showManager());
ipcMain.handle('app:openPhone', () => shell.openExternal(config.WEB_APP_URL));
ipcMain.handle('auth:signIn', (_e, { email, password }) => hubCall('signIn', { email, password }));
ipcMain.handle('auth:signOut', () => hubCall('signOut'));
ipcMain.handle('note:get', (_e, id) => notesById.get(id) || null);

ipcMain.handle('note:show', async (_e, id) => {
  const row = notesById.get(id);
  if (!row) return null;
  if (!row.on_desktop) await hubCall('update', { id, patch: { on_desktop: true } });
  const updated = notesById.get(id) || row;
  openNoteWindow(updated, { focus: true });
  return true;
});

ipcMain.handle('note:hide', (event, finalText) => {
  const id = fromNote(event);
  const entry = id && noteWindows.get(id);
  if (!entry) return;
  entry.flushedForClose = true;
  entry.finalText = finalText;
  entry.win.close();
});

ipcMain.handle('db:create', async (event) => {
  const sourceId = fromNote(event);
  const source = sourceId && noteWindows.get(sourceId);
  const near = source && !source.win.isDestroyed() ? source.win.getBounds() : null;
  const rect = defaultRect(near);
  const row = await hubCall('create', {
    color: pickColor(notesById.values()),
    on_desktop: true,
    desktop_x: rect.x, desktop_y: rect.y, desktop_w: rect.width, desktop_h: rect.height,
  });
  notesById.set(row.id, row);
  openNoteWindow(row, { focus: true });
  return row;
});

ipcMain.handle('db:update', (_e, { id, patch }) => hubCall('update', { id, patch }));
ipcMain.handle('db:trash', (_e, id) => hubCall('trash', { id }));
ipcMain.handle('db:restore', (_e, id) => hubCall('restore', { id }));
ipcMain.handle('db:purge', (_e, id) => hubCall('purge', { id }));
ipcMain.handle('db:taskCreate', (_e, fields) => hubCall('taskCreate', { fields }));
ipcMain.handle('db:taskUpdate', (_e, { id, patch }) => hubCall('taskUpdate', { id, patch }));

// ---------------------------------------------------------------- tray
function newNoteFromTray() {
  if (!state.user) { showManager(); return; }
  const rect = defaultRect(null);
  hubCall('create', {
    color: pickColor(notesById.values()), on_desktop: true,
    desktop_x: rect.x, desktop_y: rect.y, desktop_w: rect.width, desktop_h: rect.height,
  }).then((row) => {
    notesById.set(row.id, row);
    openNoteWindow(row, { focus: true });
  }).catch((e) => tray && tray.displayBalloon({ title: 'DriftNote', content: `Couldn't create a note: ${e.message}` }));
}

function setAlwaysOnTop(on) {
  prefs.alwaysOnTop = on;
  savePrefs();
  for (const { win } of noteWindows.values()) if (!win.isDestroyed()) win.setAlwaysOnTop(on);
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const statusLabel = !state.user ? 'Signed out'
    : state.status === 'online' ? 'Connected' : state.status === 'offline' ? 'Offline — reconnecting…' : 'Connecting…';
  const items = [
    { label: `DriftNote — ${statusLabel}`, enabled: false },
    { type: 'separator' },
    { label: 'New note', click: newNoteFromTray, enabled: !!state.user },
    { label: 'All notes', click: showManager },
    { type: 'separator' },
    { label: 'Keep notes on top', type: 'checkbox', checked: prefs.alwaysOnTop, click: (i) => setAlwaysOnTop(i.checked) },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      enabled: app.isPackaged,
      checked: app.isPackaged && app.getLoginItemSettings().openAtLogin,
      click: (i) => { app.setLoginItemSettings({ openAtLogin: i.checked }); rebuildTrayMenu(); },
    },
    { label: 'Open phone app', click: () => shell.openExternal(config.WEB_APP_URL) },
    { type: 'separator' },
    updateReady
      ? { label: 'Restart to update', click: installUpdate }
      : { label: 'Check for updates', click: () => checkForUpdates(true) },
    { label: 'Quit', click: () => app.quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(items));
  tray.setToolTip(`DriftNote — ${statusLabel}`);
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'tray.png'));
  tray = new Tray(img);
  tray.on('click', showManager);
  rebuildTrayMenu();
}

// ---------------------------------------------------------------- auto-update (installed app only)
let autoUpdater = null;
function setupUpdater() {
  if (!app.isPackaged) return;
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', (info) => {
    updateReady = true;
    rebuildTrayMenu();
    tray.displayBalloon({
      title: 'DriftNote update ready',
      content: `Version ${info.version} is ready. Right-click the tray icon → Restart to update.`,
    });
  });
  autoUpdater.on('update-not-available', () => {
    if (manualUpdateCheck) tray.displayBalloon({ title: 'DriftNote', content: "You're up to date." });
    manualUpdateCheck = false;
  });
  autoUpdater.on('error', (e) => {
    console.error('update error', e);
    if (manualUpdateCheck) tray.displayBalloon({ title: 'DriftNote', content: "Couldn't check for updates." });
    manualUpdateCheck = false;
  });
  checkForUpdates(false);
  setInterval(() => checkForUpdates(false), 6 * 60 * 60 * 1000);
}

function checkForUpdates(manual) {
  if (!autoUpdater) {
    if (manual) tray.displayBalloon({ title: 'DriftNote', content: 'Updates only work in the installed app.' });
    return;
  }
  manualUpdateCheck = manual;
  autoUpdater.checkForUpdates().catch((e) => console.error('update check failed', e.message));
}

async function installUpdate() {
  await prepareQuit();
  autoUpdater.quitAndInstall();
}

// ---------------------------------------------------------------- debugging
// DRIFTNOTE_DEBUG=<file path>: append main-process logs and every window's console messages to that file.
const DEBUG = process.env.DRIFTNOTE_DEBUG;
if (DEBUG) {
  const out = (line) => fs.appendFileSync(DEBUG, `${new Date().toISOString()} ${line}\n`);
  console.error = (...a) => out(`[main:error] ${a.map(String).join(' ')}`);
  console.warn = (...a) => out(`[main:warn] ${a.map(String).join(' ')}`);
  console.log = (...a) => out(a.map(String).join(' '));
  app.on('web-contents-created', (_e, wc) => {
    wc.on('console-message', (event) => {
      console.log(`[renderer:${event.level}] ${wc.getURL().split('/').pop()}: ${event.message}`);
    });
    wc.on('preload-error', (_ev, p, err) => console.log(`[preload-error] ${p}: ${err}`));
  });
  ipcMain.on('hub:state', (_e, s) => console.log(`[hub:state] user=${s.user && s.user.email} status=${s.status} notes=${s.notes.length} tasks=${(s.tasks || []).length}`));
}

// ---------------------------------------------------------------- app lifecycle
app.on('second-instance', showManager);
app.on('window-all-closed', () => { /* keep running in the tray */ });

app.whenReady().then(() => {
  loadPrefs();
  // First run of the installed app: start with Windows by default (like Sticky Notes).
  // Only done once, so unticking "Start with Windows" in the tray is respected afterwards.
  if (app.isPackaged && !prefs.startupDefaultApplied) {
    app.setLoginItemSettings({ openAtLogin: true });
    prefs.startupDefaultApplied = true;
    savePrefs();
  }
  createTray();
  createHub();
  setupUpdater();
  // Waking from sleep or unlocking: sockets are probably dead, so reconnect and reload everything.
  powerMonitor.on('resume', () => reloadHub(true));
  powerMonitor.on('unlock-screen', () => reloadHub(true));
  nativeTheme.on('updated', () => {
    for (const [id, { win }] of noteWindows) {
      const row = notesById.get(id);
      if (row && !win.isDestroyed()) win.setBackgroundColor(noteBg(row.color));
    }
    if (manager && !manager.isDestroyed()) manager.setBackgroundColor(managerBg());
  });
  screen.on('display-removed', () => {
    for (const { win } of noteWindows.values()) {
      if (!win.isDestroyed() && !isMostlyVisible(win.getBounds())) {
        const r = defaultRect(null);
        win.setBounds(r);
      }
    }
  });
});
