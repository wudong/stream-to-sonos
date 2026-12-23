let port, serial = 0;
const pending = new Map();
let state = {active: false, status: "Bereit", devices: [], devicesAt: 0, groupBusy: false};
let busy = false;

// The room list is shared by every tab and survives restarts of this service
// worker and of Chrome: {at: time of the last successful search, devices}.
// A popup shows it at once; a quiet search then brings it up to date.
const CACHE_KEY = "deviceCache";
const REFRESH_AFTER = 15000;             // a younger list is not searched again on popup open
const CACHE_MAX_AGE = 24 * 3600 * 1000;  // an older list is dropped once speakers stop answering
const store = chrome.storage?.local;
let deviceRevision = 0, refreshing;

const address = value => typeof value === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(value);
const label = value => typeof value === "string" && value.length <= 2048;
// Stored data is untrusted: one malformed entry discards the whole list.
function validDevices(value) {
  if (!Array.isArray(value) || !value.length || value.length > 64) return [];
  const result = [];
  for (const item of value) {
    if (!item || !address(item.ip) || !label(item.name) || !Number.isInteger(item.volume) || item.volume < 0 || item.volume > 100) return [];
    const device = {ip: item.ip, name: item.name, volume: item.volume};
    if (item.members !== undefined) {  // Absent only with a helper older than group support.
      if (!Array.isArray(item.members) || item.members.length > 64) return [];
      device.members = [];
      for (const room of item.members) {
        if (!room || !address(room.ip) || !label(room.name) || typeof room.uuid !== "string" || room.uuid.length > 128) return [];
        device.members.push({ip: room.ip, uuid: room.uuid, name: room.name});
      }
    }
    result.push(device);
  }
  return result;
}
function saveDevices() {
  if (!store) return;
  const saved = validDevices(state.devices);
  (saved.length ? store.set({[CACHE_KEY]: {at: state.devicesAt, devices: saved}}) : store.remove(CACHE_KEY)).catch(() => {});
}
function setDevices(list) {
  state.devices = Array.isArray(list) ? list : [];
  state.devicesAt = Date.now();
  deviceRevision++;  // A quiet search that started earlier is now out of date.
  saveDevices();
}
// Every command waits for this, so no popup ever sees an empty list merely
// because the service worker was restarted.
const restored = (async () => {
  try {
    const stored = await store.get(CACHE_KEY);
    if (!(CACHE_KEY in stored)) return;
    const saved = stored[CACHE_KEY], list = validDevices(saved?.devices);
    if (list.length && Number.isFinite(saved.at) && saved.at > 0 && saved.at <= Date.now()) {
      if (!deviceRevision) { state.devices = list; state.devicesAt = saved.at; }
    } else await store.remove(CACHE_KEY);
  } catch { /* Without storage the popup searches as before. */ }
})();

function connect() {
  if (port) return;
  port = chrome.runtime.connectNative("de.local.sonos");
  const connection = port;
  port.onMessage.addListener(message => {
    if (message.event) {
      state.status = message.error || message.status;
      if (message.error) stop(message.error).catch(() => {});
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(message.id);
    message.error ? request.reject(new Error(message.error)) : request.resolve(message.result);
  });
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message || "Verbindung zum Helfer beendet";
    if (port !== connection) return;
    port = undefined;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(error)); }
    pending.clear();
    if (state.active) {
      endStream(true);
      state.status = error;
      chrome.action.setBadgeText({text: "!"});
      chrome.runtime.sendMessage({target: "offscreen", type: "stop"}).catch(() => {});
    }
  });
}

function native(type, data = {}, timeout = 20000) {
  connect();
  return new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Helfer antwortet nicht")); }, timeout);
    pending.set(id, {resolve, reject, timer});
    port.postMessage({id, type, ...data});
  });
}

// One request on a helper process of its own, so a quiet search never delays
// or disconnects a command the user started meanwhile.
function nativeOnce(type, data = {}, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const side = chrome.runtime.connectNative("de.local.sonos");
    let done = false;
    const finish = (settle, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { side.disconnect(); } catch { /* Already closed. */ }
      settle(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("Helfer antwortet nicht")), timeout);
    side.onMessage.addListener(message => {
      if (message.id !== "refresh") return;
      message.error ? finish(reject, new Error(message.error)) : finish(resolve, message.result);
    });
    side.onDisconnect.addListener(() => finish(reject, new Error(chrome.runtime.lastError?.message || "Verbindung zum Helfer beendet")));
    side.postMessage({id: "refresh", type, ...data});
  });
}

const NO_DEVICES = "Keine Geräte gefunden – IP manuell eingeben";
// Searches again behind an already shown list. It changes the list only when
// nothing else happened meanwhile, never replaces it with an empty one while
// it is recent, and never touches the status of a stream, group change or error.
function refresh() {
  if (refreshing) return refreshing;
  if (state.active || busy || state.groupBusy || pending.size || !state.devices.length) return Promise.resolve();
  if (Date.now() - state.devicesAt < REFRESH_AFTER) return Promise.resolve();
  const revision = deviceRevision;
  const current = () => revision === deviceRevision && !state.active && !busy && !state.groupBusy;
  const unreachable = () => {
    if (!current()) return;
    const calm = ["Bereit", "Verbunden", NO_DEVICES, "devicesStale", "Übertragung beendet", "groupUpdated"].includes(state.status);
    if (Date.now() - state.devicesAt > CACHE_MAX_AGE) {
      setDevices([]);
      if (calm) state.status = NO_DEVICES;
    } else if (calm) state.status = "devicesStale";  // Never "connected" for a list that was not confirmed.
  };
  refreshing = nativeOnce("discover", {ip: "", quick: true}).then(list => {
    if (!Array.isArray(list) || !list.length) return unreachable();
    if (!current()) return;
    setDevices(list);
    if (["Bereit", NO_DEVICES, "devicesStale"].includes(state.status)) state.status = "Verbunden";
  }, unreachable).finally(() => { refreshing = undefined; });
  return refreshing;
}

function endStream(failed) {
  if (!failed) delete state.retry;
  else if (state.stream) state.retry = {ip: state.stream.ip, tabId: state.stream.tabId};
  state.active = false;
  delete state.stream;
}

async function stop(status) {
  endStream(Boolean(status));
  await chrome.runtime.sendMessage({target: "offscreen", type: "stop"}).catch(() => {});
  if (port) {
    try { await native("stop"); } finally { port?.disconnect(); port = undefined; }
  }
  state.status = status || "Übertragung beendet";
  await chrome.action.setBadgeText({text: ""});
}

async function handle(message) {
  await restored;
  if (message.type === "state") {
    if (message.refresh) refresh();  // Not awaited: the popup shows the saved list at once.
    return state;
  }
  if (state.groupBusy) throw new Error("groupBusy");
  if (message.type === "set-group") {
    if (state.active || busy) throw new Error("groupWhileStreaming");
    if (pending.size) throw new Error("groupBusy");
    state.groupBusy = true;
    state.status = "groupUpdating";
    try {
      setDevices(await native("set-group", {ip: message.ip, members: message.members, dissolve: Boolean(message.dissolve)}, 65000));
      state.status = "groupUpdated";
      return state;
    } catch (error) {
      // Reconcile even after a partial write. Never present the old group as
      // the current result after some speakers have already moved.
      try { setDevices(await native("discover", {ip: message.ip})); }
      catch { setDevices([]); }
      throw error;
    } finally {
      const old = port; port = undefined; old?.disconnect();
      state.groupBusy = false;
    }
  }
  if (message.type === "capture-error") { await stop(message.error); return state; }
  if (message.type === "devices") {
    if (state.active) throw new Error("Gerätesuche während einer Übertragung nicht möglich");
    try { setDevices(await native("discover", {ip: message.ip || ""})); }
    finally { if (!state.active) { const old = port; port = undefined; old?.disconnect(); } }
    state.status = state.devices.length ? "Verbunden" : "Keine Geräte gefunden – IP manuell eingeben";
    return state;
  }
  if (message.type === "volume") {
    try {
      const volume = await native("volume", {ip: message.ip, volume: message.volume});
      // Keep the cached device list current, so a reopened popup shows the new volume.
      const device = state.devices.find(item => item.ip === message.ip);
      if (device && Number.isInteger(volume)) {
        device.volume = volume;
        deviceRevision++;
        saveDevices();
      }
      return volume;
    }
    finally { if (!state.active) { const old = port; port = undefined; old?.disconnect(); } }
  }
  if (message.type === "stop") { await stop(); return state; }
  if (message.type === "start") {
    if (busy || state.active) throw new Error("Eine Übertragung läuft bereits");
    busy = true;
    delete state.retry;
    try {
      // Request the stream ID before any slow native operation, following the user's click.
      const streamId = await chrome.tabCapture.getMediaStreamId({targetTabId: message.tabId});
      if (!(await chrome.offscreen.hasDocument())) {
        await chrome.offscreen.createDocument({url: "offscreen.html", reasons: ["USER_MEDIA"], justification: "Tab-Ton lokal an Sonos übertragen"});
      }
      const session = await native("start", {ip: message.ip});
      // Session-only metadata for a popup opened from another tab. Never sent to the helper.
      state.stream = {ip: message.ip, tabId: message.tabId, title: message.title || ""};
      state.active = true;
      state.status = "Audiostream startet …";
      const result = await chrome.runtime.sendMessage({target: "offscreen", type: "start", streamId, session});
      if (!result?.ok) throw new Error(result?.error || "Audioerfassung fehlgeschlagen");
      await chrome.action.setBadgeText({text: "ON"});
      await chrome.action.setBadgeBackgroundColor({color: "#167d59"});
      return state;
    } catch (error) {
      await stop(error.message).catch(() => {});
      state.retry = {ip: message.ip, tabId: message.tabId};
      throw error;
    }
    finally { busy = false; }
  }
  throw new Error("Unbekannter Befehl");
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message.target === "offscreen") return;
  handle(message).then(result => respond({ok: true, result}), error => {
    if (message.type !== "volume") state.status = error.message;
    respond({ok: false, error: error.message});
  });
  return true;
});
