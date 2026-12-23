let stream, context, node, session, stopped = true, sending = false;
let queue = [], abort, lastSent = 0;
// Audio waiting behind the upload in flight. Beyond this the oldest chunk is
// dropped, so a slow moment costs a short gap instead of a permanent delay.
const MAX_QUEUED = 8;      // 8 x 50 ms = 400 ms
const STALL_MS = 5000;     // no successful upload for this long: give up
async function cleanup() {
  stopped = true;
  abort?.abort();
  node?.disconnect();
  stream?.getTracks().forEach(track => track.stop());
  if (context && context.state !== "closed") await context.close();
  stream = context = node = session = undefined;
  queue = [];
}
function takeQueued() {
  // Everything that piled up goes out in one request, to catch up at once.
  const parts = queue;
  queue = [];
  if (parts.length === 1) return parts[0];
  const data = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) { data.set(new Uint8Array(part), offset); offset += part.byteLength; }
  return data.buffer;
}
async function drain() {
  if (sending) return;
  sending = true;
  try {
    while (!stopped && queue.length) {
      const response = await fetch(session.upload, {
        method: "POST", headers: {"Content-Type": "application/octet-stream", "X-Session-Token": session.token},
        body: takeQueued(), signal: abort.signal
      });
      if (!response.ok) throw new Error("Audioverbindung unterbrochen (" + response.status + ")");
      lastSent = performance.now();
    }
  } catch (error) {
    if (!stopped) {
      await cleanup();
      chrome.runtime.sendMessage({type: "capture-error", error: error.message}).catch(() => {});
    }
  } finally { sending = false; }
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target !== "offscreen") return;
  (async () => {
    await cleanup();
    if (message.type === "stop") return;
    stream = await navigator.mediaDevices.getUserMedia({audio: {mandatory: {chromeMediaSource: "tab", chromeMediaSourceId: message.streamId}}, video: false});
    context = new AudioContext({sampleRate: 48000});
    await context.audioWorklet.addModule("pcm-worklet.js");
    session = message.session;
    abort = new AbortController();
    stopped = false;
    lastSent = performance.now();
    node = new AudioWorkletNode(context, "pcm", {numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2]});
    node.port.onmessage = event => {
      if (stopped) return;
      if (queue.length >= MAX_QUEUED) {
        if (performance.now() - lastSent > STALL_MS) {
          cleanup().then(() => chrome.runtime.sendMessage({type: "capture-error", error: "Audioübertragung zu langsam"}));
          return;
        }
        queue.shift();
      }
      queue.push(event.data);
      drain();
    };
    stream.getAudioTracks()[0].addEventListener("ended", () => {
      if (!stopped) chrome.runtime.sendMessage({type: "capture-error", error: "Quell-Tab geschlossen"}).catch(() => {});
    });
    const source = context.createMediaStreamSource(stream);
    source.connect(node);
    // The worklet produces silence locally; its graph stays active for capturing PCM.
    node.connect(context.destination);
    await context.resume();
  })().then(() => respond({ok: true}), async error => { await cleanup(); respond({ok: false, error: error.message}); });
  return true;
});
