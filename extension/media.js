// Tells whether a tab has something to play, so "Play on Sonos" is only
// offered where it can work. Uses the access the popup click grants to the
// current tab (activeTab); nothing is read from the page except this yes/no.
const SonosMedia = (() => {
  // Injected into the tab and its accessible frames: must not use anything outside itself.
  function detect() {
    const playable = element => Boolean(element.currentSrc || element.src || element.srcObject || element.querySelector("source[src]"));
    const roots = [document];
    let budget = 50000;  // elements looked at for shadow roots; keeps huge pages cheap
    while (roots.length) {
      const root = roots.pop();
      // Paused media counts: it is what the user is about to play.
      for (const element of root.querySelectorAll("video, audio")) {
        if (playable(element)) return true;
      }
      for (const element of root.querySelectorAll("*")) {
        if (--budget < 0) break;
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    return false;
  }
  // {found: true | false | null, audible}. null: the page cannot be inspected
  // (chrome://, the Web Store, the PDF viewer, …). Media in a frame of another
  // site is out of reach of activeTab; the tab's audible state covers it once
  // it plays. Never throws and never logs.
  async function inspect(tabId) {
    let found = null, audible = false;
    if (!Number.isInteger(tabId)) return {found, audible};
    try {
      const frames = await chrome.scripting.executeScript({target: {tabId, allFrames: true}, func: detect});
      found = frames.some(frame => frame?.result === true);
    } catch { /* Restricted page: fall back to the audible state. */ }
    try { audible = Boolean((await chrome.tabs.get(tabId)).audible); } catch { /* Tab closed. */ }
    return {found, audible};
  }
  return {detect, inspect};
})();
