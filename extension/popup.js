const $ = id => document.getElementById(id);
let tabId, active = false;
let language = "en", currentStatus = "ready", sourceTitle = "";
let devices = [], groupWorking = false, savedDevice = null, volumes = {};
const t = message => SonosI18n.translate(message, language);
function showStatus(message) {
  currentStatus = message;
  $("status").textContent = t(message);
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
  $("source").textContent = sourceTitle || t("currentTab");
  showStatus(currentStatus);
  updateGroupControls();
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
    if (ip.length <= 64 && entry && typeof entry.name === "string" && entry.name.length <= 256 && Number.isInteger(entry.volume) && entry.volume >= 0 && entry.volume <= 100) result[ip] = {name: entry.name, volume: entry.volume};
  }
  return result;
}
function savedVolume(option) {
  const entry = option && volumes[option.value];
  return entry && entry.name === option.textContent ? entry.volume : undefined;
}
function storeVolumes() { chrome.storage.local.set({volumes}).catch(() => {}); }
function rememberVolume(option, volume) {
  delete volumes[option.value];  // Re-insert as newest; the oldest entries are dropped first.
  volumes[option.value] = {name: option.textContent, volume};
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
  active = state.active;
  groupWorking = Boolean(state.groupBusy);
  showStatus(state.status);
  if (state.devices) {
    devices = state.devices;
    const selected = $("devices").value;
    $("devices").replaceChildren(...state.devices.map(device => {
      const option = document.createElement("option"); option.value = device.ip; option.textContent = device.name; option.dataset.volume = device.volume; return option;
    }));
    const choice = pickDevice(devices, savedDevice, selected);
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
  $("start").disabled = active || groupWorking || !$("devices").value;
  $("stop").disabled = !active || groupWorking;
  $("refresh").disabled = $("add").disabled = $("devices").disabled = active || groupWorking;
  $("volume").disabled ||= groupWorking;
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
  $("group-controls").disabled = active || groupWorking || !main;
  $("group-dissolve").disabled = !group || group.members.length < 2;
  $("group-hint").textContent = t(groupWorking ? "groupUpdating" : active ? "groupWhileStreaming" : !main ? "groupNoRooms" : "groupMainHint");
}
async function changeGroup(dissolve = false) {
  if (active || groupWorking) return;
  const ip = $("group-main").value;
  const members = dissolve ? [ip] : [...$("group-rooms").querySelectorAll("input:checked")].map(input => input.value);
  groupWorking = true;
  updateGroupControls();
  $("start").disabled = $("refresh").disabled = $("add").disabled = $("devices").disabled = $("volume").disabled = true;
  showStatus("groupUpdating");
  try {
    render(await send("set-group", {ip, members, dissolve}));
    $("devices").value = ip;
    rememberDevice();
    updateVolume();
  } catch (error) {
    try { render(await send("state")); } catch { /* Keep the original error. */ }
    showStatus(error.message);
  } finally {
    groupWorking = false;
    updateGroupControls();
  }
}
function updateVolume() {
  const option = $("devices").selectedOptions[0];
  $("volume").disabled = !option;
  if (!option) return;
  // While streaming, show what Sonos reported. Otherwise show the saved
  // preference, which is what the next stream will be set to.
  const volume = active ? option.dataset.volume : savedVolume(option) ?? option.dataset.volume;
  $("volume").value = volume; $("level").value = volume + " %";
}
async function applySavedVolume() {
  const option = $("devices").selectedOptions[0], volume = savedVolume(option);
  if (volume === undefined || String(volume) === String(option.dataset.volume)) return;
  await send("volume", {ip: option.value, volume});
  option.dataset.volume = volume;
  updateVolume();
}
async function action(task) {
  try { await task(); } catch (error) { showStatus(error.message); }
}
$("language").onclick = () => action(async () => {
  applyLanguage(language === "en" ? "de" : "en");
  await chrome.storage.local.set({language});
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.language) applyLanguage(changes.language.newValue);
  if (area === "local" && changes.volumes) volumes = validVolumes(changes.volumes.newValue);
  if (area === "local" && changes.device) savedDevice = validDevice(changes.device.newValue);
});
$("refresh").onclick = () => action(async () => { showStatus("searching"); render(await send("devices")); });
$("add").onclick = () => action(async () => render(await send("devices", {ip: $("ip").value.trim()})));
$("devices").onchange = () => { rememberDevice(); updateVolume(); $("group-main").value = $("devices").value; renderGroupRooms(); };
$("group-main").onchange = renderGroupRooms;
$("group-apply").onclick = () => changeGroup();
$("group-dissolve").onclick = () => changeGroup(true);
$("start").onclick = () => action(async () => { $("start").disabled = true; showStatus("starting"); rememberDevice(); try { render(await send("start", {tabId, ip: $("devices").value})); await applySavedVolume(); } finally { $("start").disabled = active || !$("devices").value; } });
$("stop").onclick = () => action(async () => render(await send("stop")));
$("volume").oninput = () => { $("level").value = $("volume").value + " %"; };
$("volume").onchange = () => action(async () => {
  const option = $("devices").selectedOptions[0], volume = Number($("volume").value);
  await send("volume", {ip: option.value, volume});
  option.dataset.volume = volume;
  rememberVolume(option, volume);
});
action(async () => {
  const settings = await chrome.storage.local.get(["language", "device", "volumes"]);
  applyLanguage(settings.language);
  savedDevice = validDevice(settings.device);
  volumes = validVolumes(settings.volumes);
  if (settings.volumes !== undefined && JSON.stringify(volumes) !== JSON.stringify(settings.volumes)) Object.keys(volumes).length ? storeVolumes() : chrome.storage.local.remove("volumes").catch(() => {});
  if (settings.device !== undefined && !savedDevice) chrome.storage.local.remove("device").catch(() => {});
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  tabId = tab?.id; sourceTitle = tab?.title || ""; $("source").textContent = sourceTitle || t("currentTab");
  const state = await send("state");
  render(state);
  if (!state.devices.length) { showStatus("searching"); render(await send("devices")); }
});
setInterval(() => action(async () => { const state = await send("state"); showStatus(state.status); if (active !== state.active || groupWorking !== Boolean(state.groupBusy)) render(state); }), 1000);
