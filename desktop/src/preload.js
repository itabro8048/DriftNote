// Preload for every DriftNote window. Exposes a small, whitelisted IPC bridge as window.driftnote.
const { contextBridge, ipcRenderer } = require('electron');

const INVOKE = new Set([
  'app:getState', 'app:hideManager', 'app:showManager', 'app:openPhone',
  'auth:signIn', 'auth:signOut',
  'note:get', 'note:show', 'note:hide',
  'db:create', 'db:update', 'db:trash', 'db:restore', 'db:purge',
  'db:taskCreate', 'db:taskUpdate',
]);
const SEND = new Set(['hub:state', 'hub:reply', 'note:flushDone', 'hub:alert', 'hub:alertClear']);
const RECEIVE = new Set(['hub:call', 'hub:reload', 'app:state', 'note:data', 'note:flush', 'note:prefs', 'app:openTask']);

contextBridge.exposeInMainWorld('driftnote', {
  invoke(channel, ...args) {
    if (!INVOKE.has(channel)) throw new Error(`Blocked IPC channel: ${channel}`);
    return ipcRenderer.invoke(channel, ...args);
  },
  send(channel, payload) {
    if (!SEND.has(channel)) throw new Error(`Blocked IPC channel: ${channel}`);
    ipcRenderer.send(channel, payload);
  },
  on(channel, callback) {
    if (!RECEIVE.has(channel)) throw new Error(`Blocked IPC channel: ${channel}`);
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
