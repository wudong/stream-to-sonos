const $ = id => document.getElementById(id);
let tabId, active = false;
let language = "en", currentStatus = "ready", sourceTitle = "";
let devices = [], groupWorking = false, savedDevice = null, volumes = {};
const t = message => SonosI18n.translate(message, language);
let stream, pending = true, revision = 0, lastState;
// Media in the source tab. found: true, false, or null while unknown or when
// the page cannot be inspected; audible is the fallback for those pages.
let media = {found: null, audible: false}, mediaKnown = false, mediaChecking = false;
const mediaReady = () => media.found === true || media.audible;
async function checkMedia() {
  if (mediaChecking || active) return;
  mediaChecking = true;
  try {
    media = await SonosMedia.inspect(tabId);
    mediaKnown = true;
  } finally { mediaChecking = false; }
  updateControls();
}
function updateMediaHint() {
  const key = active || !mediaKnown || mediaReady() ? "" : media.found === false ? "noMedia" : "mediaBlocked";
  const text = key ? t(key) : "";
  $("media-hint").hidden = !key;
  if ($("media-hint").textContent !== text) $("media-hint").textContent = text;
  $("start").title = text;
}
function showStatus(message) {
  currentStatus = message;
  const key = SonosI18n.key(message);
  const busy = ["searching", "starting", "streamStarting", "stopping", "groupUpdating"].includes(key);
  const normal = ["ready", "connected", "streaming", "stopped", "groupUpdated"].includes(key);
  const tone = busy ? "busy" : normal ? "ok" : key === "noDevices" ? "empty" : "error";
  $("status").dataset.tone = tone;
  if ($("status").textContent !== t(message)) $("status").textContent = t(message);
  $("setup-hint").hidden = !["helperMissing", "helperDisconnected", "nativeExited", "helperTimeout"].includes(key);
  updateDestination();
}
function updateDestination() {
  const name = $("devices").selectedOptions[0]?.textContent;
  $("devices").title = name || "";
  $("destination-name").textContent = name || t(currentStatus === "searching" ? "scanning" : "empty");
  const retry = lastState?.retry;
  const sameTarget = retry && retry.ip === $("devices").value && retry.tabId === tabId;
  $("play-label").textContent = t(sameTarget && $("status").dataset.tone === "error" ? "retry" : "start");
}
function showSource() {
  const title = active ? stream?.title || t("capturedTab") : sourceTitle || t("currentTab");
  $("source").textContent = $("source").title = title;
}
function applyLanguage(value) {
  language = value === "de" ? "de" : "en";
  document.documentElement.lang = language;
  $("language").dataset.language = language;
  $("language-flag").src = "flags/" + language + ".svg";
  $("language").title = t("switchLanguage");
  $("language").setAttribute("aria-label", t("switchLanguage"));
  document.querySelectorAll("[data-i18n]").forEach(element => { element.textContent = t(element.dataset.i18n); });
  $("ip").setAttribute("aria-label", t("ip"));
  $("language-code").textContent = language.toUpperCase();
  showSource();
  updateMute();
  showStatus(currentStatus);
  updateGroupControls();
  updateMediaHint();
}
function validDevice(value) {
  const valid = value && typeof value.ip === "string" && typeof value.name === "string" && value.ip && value.ip.length <= 64 && value.name.length <= 256;
  return valid ? {ip: value.ip, name: value.name} : null;
}
// Preferred volume per room or group: {address: {name, volume}}. An entry only
// applies while the address still has the same name, so a room's volume is
// never reused for a group that later forms around it.
function validVolumes(value) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [ip, entry] of Object.entries(value).slice(-32)) {
    if (ip.length <= 64 && entry && typeof entry.name === "string" && entry.name.length <= 256 && Number.isInteger(entry.volume) && entry.volume >= 0 && entry.volume <= 100) {
      result[ip] = {name: entry.name, volume: entry.volume};
      if (entry.volume === 0 && Number.isInteger(entry.restore) && entry.restore > 0 && entry.restore <= 100) {
        result[ip].restore = entry.restore;
      }
    }
  }
  return result;
}
function savedVolume(option) {
  const entry = option && volumes[option.value];
  return entry && entry.name === option.textContent ? entry.volume : undefined;
}
function storeVolumes() { chrome.storage.local.set({volumes}).catch(() => {}); }
function rememberVolume(option, volume, restore) {
  delete volumes[option.value];  // Re-insert as newest; the oldest entries are dropped first.
  volumes[option.value] = {name: option.textContent, volume};
  if (restore) volumes[option.value].restore = restore;
  volumes = validVolumes(volumes);
  storeVolumes();
}
// Saved choice first: same address, then the group that now contains that room,
// then a unique name (the address may have changed). Otherwise keep the current
// selection or fall back to the first device.
function pickDevice(list, saved, current) {
  if (saved) {
    const match = list.find(device => device.ip === saved.ip) || list.find(device => device.members?.some(room => room.ip === saved.ip));
    if (match) return {ip: match.ip, matched: true};
    const named = list.filter(device => device.name === saved.name);
    if (named.length === 1) return {ip: named[0].ip, matched: true, moved: true};
  }
  return {ip: list.some(device => device.ip === current) ? current : list[0]?.ip || "", matched: false};
}
function rememberDevice() {
  const option = $("devices").selectedOptions[0];
  if (!option || (savedDevice?.ip === option.value && savedDevice.name === option.textContent)) return;
  savedDevice = {ip: option.value, name: option.textContent};
  chrome.storage.local.set({device: savedDevice}).catch(() => {});
}
async function send(type, data = {}) {
  const reply = await chrome.runtime.sendMessage({type, ...data});
  if (!reply?.ok) throw new Error(reply?.error || "noReply");
  return reply.result;
}
function render(state) {
  lastState = state;
  stream = state.stream;
  active = state.active;
  showSource();
  groupWorking = Boolean(state.groupBusy);
  showStatus(state.status);
  if (state.devices) {
    devices = state.devices;
    const selected = $("devices").value;
    $("devices").replaceChildren(...state.devices.map(device => {
      const option = document.createElement("option"); option.value = device.ip; option.textContent = device.name; option.dataset.volume = device.volume; return option;
    }));
    const choice = active && stream ? {ip: stream.ip} : pickDevice(devices, savedDevice, selected);
    if (choice.ip) $("devices").value = choice.ip;
    // Refresh a saved address or name that changed. A saved device that is
    // merely absent stays saved until the user picks or plays another one.
    if (choice.moved && volumes[savedDevice.ip]?.name === savedDevice.name && !volumes[choice.ip]) {
      volumes[choice.ip] = volumes[savedDevice.ip];  // Same device, new address.
      delete volumes[savedDevice.ip];
      storeVolumes();
    }
    if (choice.matched) rememberDevice();
    updateVolume();
    renderGroups();
  }
  updateControls();
}
function updateControls() {
  const locked = pending || groupWorking;
  const missing = !$("devices").value;
  $("start").hidden = active;
  $("stop").hidden = !active;
  $("start").disabled = active || locked || missing || !mediaReady();
  updateMediaHint();
  $("stop").disabled = !active || locked;
  $("refresh").disabled = $("add").disabled = $("ip").disabled = active || locked;
  $("devices").disabled = active || locked || missing;
  $("volume").disabled = locked || missing;
  updateMute();
  updateGroupControls();
}
function rooms() {
  return devices.flatMap(group => group.members || []).sort((a, b) => a.name.localeCompare(b.name));
}
function renderGroups() {
  const previous = $("group-main").value;
  $("group-main").replaceChildren(...rooms().map(room => {
    const option = document.createElement("option"); option.value = room.ip; option.textContent = room.name; return option;
  }));
  const selected = rooms().some(room => room.ip === previous) ? previous : $("devices").value;
  if (rooms().some(room => room.ip === selected)) $("group-main").value = selected;
  renderGroupRooms();
}
function renderGroupRooms() {
  const main = $("group-main").value;
  const group = devices.find(item => item.members?.some(room => room.ip === main));
  const selected = new Set((group?.members || []).map(room => room.ip));
  $("group-rooms").replaceChildren(...rooms().map(room => {
    const label = document.createElement("label");
    const input = document.createElement("input"); input.type = "checkbox"; input.value = room.ip;
    input.checked = selected.has(room.ip); input.disabled = room.ip === main;
    label.append(input, document.createTextNode(room.name)); return label;
  }));
  updateGroupControls();
}
function updateGroupControls() {
  const main = $("group-main").value;
  const group = devices.find(item => item.members?.some(room => room.ip === main));
  $("group-controls").disabled = pending || active || groupWorking || !main;
  $("group-dissolve").disabled = !group || group.members.length < 2;
  const hint = groupWorking ? "groupUpdating" : active ? "groupWhileStreaming" : !main ? "groupNoRooms" : "groupMainHint";
  if ($("group-hint").textContent !== t(hint)) $("group-hint").textContent = t(hint);
}
async function changeGroup(dissolve = false) {
  if (active || groupWorking) return;
  const ip = $("group-main").value;
  const members = dissolve ? [ip] : [...$("group-rooms").querySelectorAll("input:checked")].map(input => input.value);
  groupWorking = true;
  updateControls();
  showStatus("groupUpdating");
  try {
    render(await send("set-group", {ip, members, dissolve}));
    $("devices").value = ip;
    rememberDevice();
    updateVolume();
    $("groups").open = false;
  } finally {
    groupWorking = false;
    updateControls();
  }
}
function updateVolume() {
  const option = $("devices").selectedOptions[0];
  updateDestination();
  if (!option) {
    $("volume").value = 0;
    $("level").value = "–";
    return;
  }
  // While streaming, show what Sonos reported. Otherwise show the saved
  // preference, which is what the next stream will be set to.
  const volume = active ? option.dataset.volume : savedVolume(option) ?? option.dataset.volume;
  $("volume").value = volume;
  $("level").value = volume + " %";
  updateMute();
}
function restoreLevel() {
  const option = $("devices").selectedOptions[0];
  return savedVolume(option) === 0 ? volumes[option.value].restore : undefined;
}
function updateMute() {
  const muted = Boolean($("devices").value) && $("volume").value === "0";
  const restore = restoreLevel();
  let label = t("mute");
  if (muted) label = restore ? t("restore") + " (" + restore + " %)" : t("silent");
  $("mute").dataset.muted = String(muted);
  $("mute").disabled = $("volume").disabled || (muted && !restore);
  $("mute").title = label;
  $("mute").setAttribute("aria-label", label);
}
async function setVolume(volume, restore) {
  const option = $("devices").selectedOptions[0];
  try {
    await send("volume", {ip: option.value, volume});
    option.dataset.volume = volume;
    rememberVolume(option, volume, restore);
    showStatus(lastState.status);
  } finally {
    updateVolume();
  }
}
async function applySavedVolume() {
  const option = $("devices").selectedOptions[0], volume = savedVolume(option);
  if (volume === undefined || String(volume) === String(option.dataset.volume)) return;
  await send("volume", {ip: option.value, volume});
  option.dataset.volume = volume;
  updateVolume();
}
// Serialize popup commands. A poll started before a command must not undo its result.
async function action(task) {
  const focused = document.activeElement;
  revision++;
  pending = true;
  updateControls();
  try { await task(); }
  catch (error) {
    try { render(await send("state")); } catch { /* Keep the command error. */ }
    showStatus(error.message);
    $("status").scrollIntoView({block: "nearest"});
  } finally {
    pending = false;
    updateControls();
    if (focused && document.activeElement === document.body && focused !== document.body) {
      const transport = focused === $("start") || focused === $("stop");
      (transport ? $(active ? "stop" : "start") : focused).focus({preventScroll: true});
    }
  }
}
$("language").onclick = () => {
  applyLanguage(language === "en" ? "de" : "en");
  chrome.storage.local.set({language}).catch(error => showStatus(error.message));
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.language) applyLanguage(changes.language.newValue);
  if (area === "local" && changes.volumes) volumes = validVolumes(changes.volumes.newValue);
  if (area === "local" && changes.device) savedDevice = validDevice(changes.device.newValue);
});
async function discover(ip) {
  showStatus("searching");
  render(await send("devices", ip ? {ip} : {}));
}
$("refresh").onclick = () => action(() => discover());
$("address").onsubmit = event => {
  event.preventDefault();
  const ip = $("ip").value.trim();
  if (!ip) return showStatus("invalidIP");
  return action(async () => {
    await discover(ip);
    if (devices.length) $("manual").open = false;
  });
};
$("devices").onchange = () => { rememberDevice(); updateVolume(); $("group-main").value = $("devices").value; renderGroupRooms(); };
$("group-main").onchange = renderGroupRooms;
$("group-apply").onclick = () => action(() => changeGroup());
$("group-dissolve").onclick = () => action(() => changeGroup(true));
$("start").onclick = () => action(async () => {
  showStatus("starting");
  rememberDevice();
  render(await send("start", {tabId, title: sourceTitle, ip: $("devices").value}));
  await applySavedVolume();
});
$("stop").onclick = () => action(async () => {
  showStatus("stopping");
  render(await send("stop"));
});
$("volume").oninput = () => { $("level").value = $("volume").value + " %"; };
$("volume").onchange = () => action(() => setVolume(Number($("volume").value)));
$("mute").onclick = () => action(() => {
  const volume = Number($("volume").value);
  return volume ? setVolume(0, volume) : setVolume(restoreLevel());
});
for (const id of ["groups", "manual"]) {
  $(id).ontoggle = () => {
    if ($(id).open) $(id).scrollIntoView({block: "nearest"});
  };
}
action(async () => {
  const settings = await chrome.storage.local.get(["language", "device", "volumes"]);
  applyLanguage(settings.language);
  savedDevice = validDevice(settings.device);
  volumes = validVolumes(settings.volumes);
  if (settings.volumes !== undefined && JSON.stringify(volumes) !== JSON.stringify(settings.volumes)) {
    if (Object.keys(volumes).length) storeVolumes();
    else chrome.storage.local.remove("volumes").catch(() => {});
  }
  if (settings.device !== undefined && !savedDevice) chrome.storage.local.remove("device").catch(() => {});
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  tabId = tab?.id;
  sourceTitle = tab?.title || "";
  showSource();
  checkMedia();  // Not awaited: never delays the room list.
  // The worker answers at once with the rooms it remembers (shared by all tabs,
  // kept across restarts) and brings them up to date behind the scenes; the
  // poll below shows any change. Only an empty list is searched for here.
  const state = await send("state", {refresh: true});
  render(state);
  if (!state.devices.length && !active && !groupWorking) await discover();
});
let pollFailed = false;
setInterval(async () => {
  checkMedia();
  if (pending) return;
  const before = revision;
  try {
    const state = await send("state");
    if (pending || before !== revision) return;
    // A background search only redraws the rooms when they really changed, so
    // it never disturbs a selection, a slider or group boxes being edited.
    const listChanged = lastState && state.devicesAt !== lastState.devicesAt && JSON.stringify(state.devices) !== JSON.stringify(devices);
    if (!lastState || active !== state.active || groupWorking !== Boolean(state.groupBusy) || stream?.ip !== state.stream?.ip || listChanged) {
      render(state);
    } else if (pollFailed || state.status !== lastState.status) {
      lastState = state;
      showStatus(state.status);
    } else lastState = state;
    pollFailed = false;
  } catch (error) {
    if (before === revision) {
      pollFailed = true;
      showStatus(error.message);
    }
  }
}, 1000);
