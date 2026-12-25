const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('localization covers native errors and keeps diagnostic details intact', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync('extension/i18n.js', 'utf8'), context);
  const translate = vm.runInContext('SonosI18n.translate', context);
  assert.equal(translate('ready'), 'Ready');
  assert.equal(translate('ready', 'invalid'), 'Ready');
  assert.equal(translate('streaming', 'de'), 'Übertragung läuft');
  assert.equal(translate('Übertragung läuft'), 'Streaming');
  assert.equal(translate('Bitte eine private IPv4-Adresse des Sonos-Geräts eingeben'), 'Enter a private IPv4 address for the Sonos device');
  assert.equal(translate('FFmpeg beendet: encoder failed'), 'FFmpeg exited: encoder failed');
  assert.equal(translate('Audioverbindung unterbrochen (503)'), 'Audio connection interrupted (HTTP 503)');
  assert.equal(translate('Audio connection interrupted (HTTP 503)', 'de'), 'Audioverbindung unterbrochen (HTTP 503)');
  assert.equal(translate('Sonos lehnt Play ab (HTTP 500). UPnP-Einstellung prüfen. code 701'), 'Sonos rejected Play (HTTP 500). Check the UPnP setting. code 701');
  assert.equal(translate('Unknown OS detail: 123', 'de'), 'Unknown OS detail: 123');
  assert.equal(translate('help'), 'Setup & help');
  assert.equal(translate('setupHint', 'de'), 'Lokaler Helfer fehlt? Setup-Anleitung öffnen');
});

test('worklet batches stereo PCM, clips, duplicates mono and sends silence', () => {
  let Processor;
  const chunks = [];
  const sandbox = {
    AudioWorkletProcessor: class { constructor() { this.port = {postMessage: data => chunks.push(new Int16Array(data))}; } },
    registerProcessor: (name, type) => { assert.equal(name, 'pcm'); Processor = type; }
  };
  vm.runInNewContext(fs.readFileSync('extension/pcm-worklet.js', 'utf8'), sandbox);
  const processor = new Processor();
  // 75 render quanta = 9,600 frames = four 50 ms messages.
  for (let i = 0; i < 75; i++) processor.process([[new Float32Array(128).fill(2)]]);
  assert.equal(chunks.length, 4);
  assert.ok(chunks.every(chunk => chunk.length === 4800));  // 2,400 stereo frames
  assert.ok(chunks.every(chunk => chunk.every(value => value === 32767)));
  for (let i = 0; i < 75; i++) processor.process([[]]);
  assert.equal(chunks.length, 8);
  assert.ok(chunks.slice(4).every(chunk => chunk.every(value => value === 0)));
});

// Runs offscreen.js with a fake capture graph; uploads resolve only when the test says so.
async function offscreen() {
  let listener, clock = 0;
  const uploads = [], errors = [], nodes = [];
  const sandbox = {
    Uint8Array, Error,
    performance: {now: () => clock},
    chrome: {runtime: {
      onMessage: {addListener: callback => listener = callback},
      sendMessage: async message => { errors.push(message); }
    }},
    navigator: {mediaDevices: {getUserMedia: async () => ({
      getTracks: () => [{stop() {}}], getAudioTracks: () => [{addEventListener() {}}]
    })}},
    AudioContext: class {
      constructor() { this.state = 'running'; this.audioWorklet = {addModule: async () => {}}; this.destination = {}; }
      createMediaStreamSource() { return {connect() {}}; }
      async resume() {}
      async close() { this.state = 'closed'; }
    },
    AudioWorkletNode: class { constructor() { this.port = {}; nodes.push(this); } connect() {} disconnect() {} },
    AbortController,
    fetch: (url, options) => new Promise((resolve, reject) => {
      uploads.push({url, options, bytes: [...new Uint8Array(options.body)], resolve: (status = 204) => resolve({ok: status < 300, status})});
      options.signal.addEventListener('abort', () => reject(new Error('aborted')));
    })
  };
  vm.runInNewContext(fs.readFileSync('extension/offscreen.js', 'utf8'), sandbox);
  const started = await new Promise(resolve => listener(
    {target: 'offscreen', type: 'start', streamId: 'id', session: {upload: 'http://127.0.0.1:1234/pcm', token: 'secret'}}, {}, resolve));
  assert.equal(started.ok, true);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
  return {
    uploads, errors, settle,
    chunk: value => nodes[0].port.onmessage({data: new Uint8Array([value, value]).buffer}),
    advance: ms => clock += ms
  };
}

test('offscreen uploads at once, sends a backlog as one request and keeps the token in the header', async () => {
  const page = await offscreen();
  page.chunk(1);
  assert.equal(page.uploads.length, 1);  // nothing is held back to form a bigger batch
  assert.equal(page.uploads[0].url, 'http://127.0.0.1:1234/pcm');
  assert.equal(page.uploads[0].options.headers['X-Session-Token'], 'secret');
  assert.deepEqual(page.uploads[0].bytes, [1, 1]);
  for (const value of [2, 3, 4]) page.chunk(value);  // arrive while the first upload is in flight
  assert.equal(page.uploads.length, 1);
  page.uploads[0].resolve();
  await page.settle();
  assert.equal(page.uploads.length, 2);
  assert.deepEqual(page.uploads[1].bytes, [2, 2, 3, 3, 4, 4]);  // in order, one request
  page.uploads[1].resolve();
  await page.settle();
  assert.equal(page.uploads.length, 2);
  assert.deepEqual(page.errors, []);
});

test('offscreen drops the oldest audio when uploads fall behind instead of adding delay', async () => {
  const page = await offscreen();
  page.chunk(0);
  for (let value = 1; value <= 12; value++) page.chunk(value);  // 600 ms piles up behind one slow upload
  page.advance(1000);
  page.uploads[0].resolve();
  await page.settle();
  assert.deepEqual(page.errors, []);  // a slow moment does not end the stream
  // Only the newest 8 chunks (400 ms) survive.
  assert.deepEqual(page.uploads[1].bytes, [5, 6, 7, 8, 9, 10, 11, 12].flatMap(value => [value, value]));
});

test('offscreen reports a stalled or rejected upload', async () => {
  let page = await offscreen();
  for (let value = 0; value <= 8; value++) page.chunk(value);
  page.advance(5001);  // the helper has not answered for five seconds
  page.chunk(9);
  await page.settle();
  assert.deepEqual(page.errors.map(message => ({...message})), [{type: 'capture-error', error: 'Audioübertragung zu langsam'}]);
  page.chunk(10);  // ignored after the stop
  assert.equal(page.uploads.length, 1);

  page = await offscreen();
  page.chunk(1);
  page.uploads[0].resolve(403);
  await page.settle();
  assert.deepEqual(page.errors.map(message => ({...message})), [{type: 'capture-error', error: 'Audioverbindung unterbrochen (403)'}]);
});

test('worker starts helper after capture consent, stops and releases native port', async () => {
  let listener, hasDocument = false, failGroup = false;
  const calls = [];
  const ports = [];
  const chrome = {
    runtime: {
      id: 'test', lastError: undefined,
      onMessage: {addListener: callback => listener = callback},
      connectNative: () => {
        calls.push('connect');
        let onMessage, onDisconnect;
        const port = {
          onMessage: {addListener: callback => onMessage = callback},
          onDisconnect: {addListener: callback => onDisconnect = callback},
          postMessage: message => {
            calls.push(message.type);
            assert.equal('title' in message, false);
            if (message.type === 'set-group' && failGroup) {
              setImmediate(() => onMessage({id:message.id,error:'groupChangeFailed: speaker offline'}));
              return;
            }
            setImmediate(() => onMessage({id: message.id, result: ['discover','set-group'].includes(message.type) ? [{ip:'192.168.1.2',name:'Test',volume:25}] : message.type === 'start' ? {upload:'http://127.0.0.1:1234/pcm',token:'test'} : message.type === 'volume' ? message.volume : true}));
          },
          disconnect: () => { calls.push('disconnect'); setImmediate(onDisconnect); }
        };
        ports.push(port);
        return port;
      },
      sendMessage: async message => { calls.push('offscreen-' + message.type); return {ok:true}; }
    },
    tabCapture: {getMediaStreamId: async ({targetTabId}) => { assert.equal(targetTabId, 42); calls.push('capture'); return 'stream-id'; }},
    offscreen: {hasDocument: async () => hasDocument, createDocument: async () => { hasDocument = true; calls.push('document'); }},
    action: {setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}}
  };
  vm.runInNewContext(fs.readFileSync('extension/worker.js', 'utf8'), {chrome, setTimeout, clearTimeout, Map, Error});
  function send(message) { return new Promise(resolve => listener(message, {id:'test'}, resolve)); }
  assert.equal((await send({type:'devices'})).ok, true);
  assert.equal(calls.at(-1), 'disconnect');
  const grouped = await send({type:'set-group',ip:'192.168.1.2',members:['192.168.1.2'],dissolve:true});
  assert.equal(grouped.ok, true);
  assert.equal(grouped.result.groupBusy, false);
  assert.equal(calls.at(-1), 'disconnect');
  failGroup = true;
  const failedGroup = await send({type:'set-group',ip:'192.168.1.2',members:['192.168.1.2']});
  assert.equal(failedGroup.ok, false);
  const recovered = await send({type:'state'});
  assert.equal(recovered.result.groupBusy, false);
  assert.equal(recovered.result.devices[0].name, 'Test');
  assert.deepEqual(calls.slice(-3), ['set-group','discover','disconnect']);
  assert.equal((await send({type:'volume',ip:'192.168.1.2',volume:61})).result, 61);
  assert.equal(calls.at(-1), 'disconnect');
  assert.equal((await send({type:'state'})).result.devices[0].volume, 61);  // cache follows volume changes
  const started = await send({type:'start',tabId:42,ip:'192.168.1.2',title:'Live radio'});
  assert.equal(started.result.stream.title, 'Live radio');
  assert.equal(started.ok, true);
  assert.equal(started.result.active, true);
  assert.ok(calls.indexOf('capture') < calls.indexOf('start'));
  assert.equal((await send({type:'start',tabId:42,ip:'192.168.1.2'})).ok, false);
  const count = calls.filter(call => call === 'set-group').length;
  assert.equal((await send({type:'set-group',ip:'192.168.1.2',members:['192.168.1.2']})).ok, false);
  assert.equal(calls.filter(call => call === 'set-group').length, count);
  const stopped = await send({type:'stop'});
  assert.equal(stopped.result.active, false);
  assert.equal(stopped.result.stream, undefined);
  assert.equal(stopped.result.retry, undefined);
  await send({type:'start',tabId:42,ip:'192.168.1.2',title:'Radio'});
  const lost = await send({type:'capture-error', error:'noAudio'});
  assert.equal(lost.result.stream, undefined);
  assert.deepEqual({...lost.result.retry}, {ip:'192.168.1.2',tabId:42});
  const restarted = await send({type:'start',tabId:42,ip:'192.168.1.2'});
  assert.equal(restarted.result.retry, undefined);
  await send({type:'stop'});
  assert.equal(calls.at(-1), 'disconnect');
});

// Minimal DOM, just enough to run popup.js.
function popup({stored = {}, devices = [], onSend, transport, tab = {id: 7, title: 'Tab'}, media = {found: true}} = {}) {
  class Element {
    constructor(tag = 'div') {
      this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {};
      this.textContent = ''; this.disabled = false; this.index = 0; this.text = '';
    }
    scrollIntoView() {}
    replaceChildren(...children) { this.children = children; this.index = 0; }
    append(...children) { this.children.push(...children.filter(child => child instanceof Element)); }
    setAttribute(name, value) { this.attributes[name] = value; }
    querySelectorAll() { return this.children.flatMap(child => child.children).filter(child => child.checked); }
    get options() { return this.children; }
    get selectedOptions() { return this.children.length ? [this.children[this.index]] : []; }
    get value() { return this.tag === 'select' ? this.children[this.index]?.value ?? '' : this.text; }
    set value(value) {
      if (this.tag !== 'select') { this.text = String(value); return; }
      const index = this.children.findIndex(child => child.value === value);
      if (index >= 0) this.index = index;
    }
  }
  const elements = {devices: new Element('select'), 'group-main': new Element('select')};
  const document = {
    documentElement: {},
    getElementById: id => elements[id] ||= new Element(),
    querySelectorAll: () => [],
    createElement: tag => new Element(tag),
    createTextNode: text => text
  };
  const store = {...stored}, writes = [], sent = [];
  let state = {active: false, status: 'ready', devices, groupBusy: false};
  const chrome = {
    storage: {
      local: {
        get: async keys => Object.fromEntries([].concat(keys).filter(key => key in store).map(key => [key, store[key]])),
        set: async values => { writes.push(values); Object.assign(store, JSON.parse(JSON.stringify(values))); },
        remove: async key => { writes.push({remove: key}); delete store[key]; }
      },
      onChanged: {addListener: () => {}}
    },
    tabs: {query: async () => [tab], get: async () => ({id: tab.id, audible: media.audible})},
    // media.found: true/false is what the injected detector reports; null means injection is refused.
    scripting: {executeScript: async ({target, func}) => {
      assert.equal(target.tabId, tab.id);
      assert.equal(typeof func, 'function');
      if (media.found === null) throw new Error('Cannot access a chrome:// URL');
      return [{frameId: 0, result: false}, {frameId: 3, result: media.found}];
    }},
    runtime: {sendMessage: async message => {
      sent.push(message);
      if (transport) return transport(message);
      const next = onSend?.(message, state);
      if (next) state = {...state, ...next};
      return {ok: true, result: message.type === 'volume' ? message.volume : state};
    }}
  };
  let poll;
  const context = vm.createContext({document, chrome, setInterval: callback => poll = callback, console});
  vm.runInContext(fs.readFileSync('extension/i18n.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('extension/media.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('extension/popup.js', 'utf8'), context);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
  return {$: document.getElementById, store, writes, sent, settle, context, media, poll: () => poll()};
}
const room = (ip, name, volume = 20) => ({ip, name, volume, members: [{ip, uuid: ip, name}]});
const rooms = [room('192.168.1.2', 'Den', 11), room('192.168.1.3', 'Office', 22), room('192.168.1.4', 'Play Room', 33)];

test('popup restores the saved speaker by address and keeps volume and group controls consistent', async () => {
  const view = popup({stored: {language: 'de', device: {ip: '192.168.1.3', name: 'Office'}}, devices: rooms});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.3');
  assert.equal(view.$('volume').value, '22');
  assert.equal(view.$('level').value, '22 %');
  assert.equal(view.$('group-main').value, '192.168.1.3');
  const boxes = view.$('group-rooms').children.map(label => label.children[0]);
  assert.deepEqual(boxes.filter(box => box.checked).map(box => box.value), ['192.168.1.3']);
  assert.deepEqual(view.writes, []);  // nothing to rewrite, language untouched
  assert.equal(view.store.language, 'de');
});

test('popup saves the choice on change and on start, storing only address and name', async () => {
  const view = popup({devices: rooms});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.2');  // no saved value: first device
  assert.deepEqual(view.writes, []);
  view.$('devices').value = '192.168.1.4';
  view.$('devices').onchange();
  assert.deepEqual(view.store.device, {ip: '192.168.1.4', name: 'Play Room'});
  assert.equal(view.$('group-main').value, '192.168.1.4');
  assert.equal(view.$('volume').value, '33');
  view.$('devices').value = '192.168.1.3';  // selected without a change event
  view.$('start').onclick();
  await view.settle();
  assert.deepEqual(view.store.device, {ip: '192.168.1.3', name: 'Office'});
  assert.equal(view.sent.at(-1).ip, '192.168.1.3');
  view.$('refresh').onclick();
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.3');  // refresh keeps it
  assert.deepEqual(Object.keys(view.store), ['device']);
});

test('popup follows a changed address by unique name or group membership and replaces the stale value', async () => {
  let view = popup({stored: {device: {ip: '192.168.1.99', name: 'Play Room'}}, devices: rooms});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.4');
  assert.deepEqual(view.store.device, {ip: '192.168.1.4', name: 'Play Room'});

  const grouped = {ip: '192.168.1.2', name: 'Den + Office', volume: 15, members: [rooms[0].members[0], rooms[1].members[0]]};
  view = popup({stored: {device: {ip: '192.168.1.3', name: 'Office'}}, devices: [rooms[2], grouped]});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.2');  // Office now plays in Den's group
  assert.deepEqual(view.store.device, {ip: '192.168.1.2', name: 'Den + Office'});
});

test('popup falls back to the first device for unknown, ambiguous or malformed saved values', async () => {
  const twins = [room('192.168.1.2', 'Den'), room('192.168.1.3', 'Sonos'), room('192.168.1.4', 'Sonos')];
  let view = popup({stored: {device: {ip: '192.168.1.99', name: 'Sonos'}}, devices: twins});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.2');
  assert.deepEqual(view.store.device, {ip: '192.168.1.99', name: 'Sonos'});  // absent device stays remembered
  assert.equal(view.$('start').disabled, false);

  // The remembered speaker is restored once a later search finds it again.
  view = popup({stored: {device: {ip: '192.168.1.4', name: 'Play Room'}}, devices: rooms.slice(0, 2),
    onSend: message => message.type === 'devices' ? {devices: rooms} : undefined});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.2');
  view.$('refresh').onclick();
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.4');

  for (const device of ['192.168.1.3', {ip: 5, name: 'Office'}, {ip: '192.168.1.3'}, null]) {
    view = popup({stored: {language: 'de', device}, devices: rooms});
    await view.settle();
    assert.equal(view.$('devices').value, '192.168.1.2');
    assert.deepEqual(view.store, {language: 'de'});  // malformed value removed, language kept
  }
});

test('popup saves the main room after applying a group that changes the selection', async () => {
  const grouped = {ip: '192.168.1.3', name: 'Office + Play Room', volume: 40, members: [rooms[1].members[0], rooms[2].members[0]]};
  const view = popup({stored: {device: {ip: '192.168.1.2', name: 'Den'}}, devices: rooms,
    onSend: message => message.type === 'set-group' ? {devices: [rooms[0], grouped]} : undefined});
  await view.settle();
  view.$('group-main').value = '192.168.1.3';
  view.$('group-main').onchange();
  view.$('group-rooms').children.find(label => label.children[0].value === '192.168.1.4').children[0].checked = true;
  view.$('group-apply').onclick();
  await view.settle();
  assert.deepEqual([...view.sent.at(-1).members], ['192.168.1.3', '192.168.1.4']);
  assert.equal(view.$('devices').value, '192.168.1.3');
  assert.equal(view.$('volume').value, '40');
  assert.deepEqual(view.store.device, {ip: '192.168.1.3', name: 'Office + Play Room'});
});

test('popup saves volume per speaker, shows it when reopened and applies it only when playback starts', async () => {
  const onSend = message => message.type === 'start' ? {active: true} : undefined;
  let view = popup({stored: {device: {ip: '192.168.1.3', name: 'Office'}}, devices: rooms, onSend});
  await view.settle();
  view.$('volume').value = 47;
  view.$('volume').oninput();
  view.$('volume').onchange();
  await view.settle();
  assert.deepEqual({...view.sent.at(-1)}, {type: 'volume', ip: '192.168.1.3', volume: 47});
  assert.deepEqual(view.store.volumes, {'192.168.1.3': {name: 'Office', volume: 47}});
  const stored = JSON.parse(JSON.stringify(view.store));

  // Reopened later; Sonos now reports 22 again (changed elsewhere).
  view = popup({stored, devices: rooms, onSend});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.3');
  assert.equal(view.$('volume').value, '47');
  assert.equal(view.$('level').value, '47 %');
  assert.equal(view.sent.some(message => message.type === 'volume'), false);  // opening changes nothing on Sonos
  view.$('devices').value = '192.168.1.4';
  view.$('devices').onchange();
  assert.equal(view.$('volume').value, '33');  // no preference: live value
  view.$('devices').value = '192.168.1.3';
  view.$('devices').onchange();
  assert.equal(view.$('volume').value, '47');
  assert.equal(view.sent.some(message => message.type === 'volume'), false);  // selecting changes nothing either
  view.$('start').onclick();
  await view.settle();
  assert.deepEqual(view.sent.slice(-2).map(message => message.type), ['start', 'volume']);
  assert.equal(view.sent.at(-1).volume, 47);
  assert.equal(view.$('volume').value, '47');

  // Already at the preferred volume: starting sends no volume command.
  view = popup({stored, devices: [rooms[0], room('192.168.1.3', 'Office', 47)], onSend});
  await view.settle();
  view.$('start').onclick();
  await view.settle();
  assert.equal(view.sent.some(message => message.type === 'volume'), false);
});

test('popup never reuses a saved volume for another name, moves it with a changed address and drops malformed data', async () => {
  const volumes = {'192.168.1.3': {name: 'Office', volume: 47}};
  const grouped = {ip: '192.168.1.3', name: 'Office + Play Room', volume: 18, members: [rooms[1].members[0], rooms[2].members[0]]};
  let view = popup({stored: {device: {ip: '192.168.1.3', name: 'Office'}, volumes}, devices: [rooms[0], grouped]});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.3');
  assert.equal(view.$('volume').value, '18');  // the room's volume is not applied to the new group

  view = popup({stored: {device: {ip: '192.168.1.3', name: 'Office'}, volumes}, devices: [rooms[0], room('192.168.1.50', 'Office', 9)]});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.50');
  assert.equal(view.$('volume').value, '47');
  assert.deepEqual(view.store.volumes, {'192.168.1.50': {name: 'Office', volume: 47}});

  // Saved speaker gone: first device with its live volume; nothing is sent.
  view = popup({stored: {device: {ip: '192.168.1.99', name: 'Gone'}, volumes: {'192.168.1.99': {name: 'Gone', volume: 90}}}, devices: rooms});
  await view.settle();
  assert.equal(view.$('devices').value, '192.168.1.2');
  assert.equal(view.$('volume').value, '11');
  assert.equal(view.sent.some(message => message.type === 'volume'), false);

  view = popup({stored: {language: 'de', volumes: {'192.168.1.2': {name: 'Den', volume: 300}, '192.168.1.3': 'loud'}}, devices: rooms});
  await view.settle();
  assert.equal(view.$('volume').value, '11');
  assert.deepEqual(view.store, {language: 'de'});
  view = popup({stored: {volumes: {'192.168.1.2': {name: 'Den', volume: 30}, '192.168.1.3': {name: 'Office', volume: -1}}}, devices: rooms});
  await view.settle();
  assert.equal(view.$('volume').value, '30');
  assert.deepEqual(view.store.volumes, {'192.168.1.2': {name: 'Den', volume: 30}});
});

test('quick mute survives reopening and only restores the matching room after a click', async () => {
  let view = popup({devices: rooms});
  await view.settle();
  await view.$('mute').onclick();
  assert.equal(view.sent.at(-1).volume, 0);
  assert.deepEqual(view.store.volumes[rooms[0].ip], {name:'Den', volume:0, restore:11});
  view = popup({devices: rooms, stored: view.store});
  await view.settle();
  assert.equal(view.$('level').value, '0 %');
  assert.equal(view.sent.length, 1);
  view.$('devices').value = rooms[1].ip;
  view.$('devices').onchange();
  assert.equal(view.$('mute').title, 'Mute');
  view.$('devices').value = rooms[0].ip;
  view.$('devices').onchange();
  view.$('language').onclick();
  assert.equal(view.$('mute').title, 'Lautstärke wiederherstellen (11 %)');
  assert.equal(view.store.language, 'de');
  await view.$('mute').onclick();
  assert.equal(view.sent.at(-1).volume, 11);
  assert.deepEqual(view.store.volumes[rooms[0].ip], {name:'Den', volume:11});
});

test('failed mute leaves preference intact and exposes the error across polls', async () => {
  const view = popup({devices: rooms, onSend: m => {
    if (m.type === 'volume') throw Error('helperTimeout');
  }});
  await view.settle();
  await view.$('mute').onclick();
  await view.poll();
  assert.equal(view.$('level').value, '11 %');
  assert.equal(view.store.volumes, undefined);
  assert.equal(view.$('status').textContent, 'The helper is not responding');
  assert.equal(view.$('mute').disabled, false);
});

test('active destination overrides saved choice and retry is scoped to tab and room', async () => {
  let state = {active:true, status:'streaming', stream:{ip:rooms[1].ip,title:'Live concert',tabId:9}};
  const view = popup({devices: rooms, onSend: () => state});
  await view.settle();
  assert.equal(view.$('source').textContent, 'Live concert');
  assert.equal(view.$('devices').value, rooms[1].ip);
  assert.equal(view.$('start').hidden, true);
  assert.equal(view.$('stop').disabled, false);
  assert.deepEqual(view.writes, []);
  state = {active:false, stream:undefined, status:'noAudio', retry:{ip:rooms[1].ip,tabId:9}};
  await view.poll();
  assert.equal(view.$('source').textContent, 'Tab');
  assert.equal(view.$('play-label').textContent, 'Play on Sonos');
  state = {...state, status:'captureFailed', retry:{ip:rooms[1].ip,tabId:7}};
  await view.poll();
  assert.equal(view.$('play-label').textContent, 'Retry playback');
  view.$('devices').value = rooms[0].ip;
  view.$('devices').onchange();
  assert.equal(view.$('play-label').textContent, 'Play on Sonos');
});

test('empty discovery supports manual submission and keeps all popup hooks in markup', async () => {
  const html = fs.readFileSync('extension/popup.html', 'utf8');
  const js = fs.readFileSync('extension/popup.js', 'utf8');
  for (const [,id] of js.matchAll(/\$\("([^"]+)"\)/g)) assert.ok(html.includes('id="' + id + '"'), id);
  const view = popup({onSend: m => m.ip ? {devices:rooms, status:'connected'} : {status:'noDevices'}});
  await view.settle();
  assert.equal(view.$('start').disabled, true);
  assert.equal(view.$('refresh').disabled, false);
  view.$('ip').value = ' 192.168.1.2 ';
  await view.$('address').onsubmit({preventDefault() {}});
  assert.deepEqual({...view.sent.at(-1)}, {type:'devices', ip:rooms[0].ip});
  assert.equal(view.$('start').disabled, false);
});

test('popup links to the website setup guide, prominently when the helper is missing', async () => {
  const html = fs.readFileSync('extension/popup.html', 'utf8');
  const manifest = JSON.parse(fs.readFileSync('extension/manifest.json', 'utf8'));
  assert.equal(manifest.homepage_url, 'https://stream-to-sonos.graceliu.uk/');
  assert.match(html, /<a id="help"[^>]*href="https:\/\/stream-to-sonos\.graceliu\.uk\/download#store"/);
  assert.match(html, /<p id="setup-hint"[^>]*hidden/);
  assert.match(html, /<a id="setup-link"[^>]*href="https:\/\/stream-to-sonos\.graceliu\.uk\/download#store"/);
  assert.match(html, /data-i18n="help"/);
  assert.match(html, /data-i18n="setupHint"/);

  let view = popup({devices: rooms});
  await view.settle();
  assert.equal(view.$('setup-hint').hidden, true);

  for (const [status, message] of [
    ['helperMissing', 'Local helper not found. Run the local setup first.'],
    ['Specified native messaging host not found.', 'Local helper not found. Run the local setup first.'],
    ['helperDisconnected', 'Connection to the helper closed'],
  ]) {
    view = popup({devices: rooms, onSend: () => ({status})});
    await view.settle();
    assert.equal(view.$('status').textContent, message);
    assert.equal(view.$('setup-hint').hidden, false, status);
  }

  view = popup({devices: rooms, onSend: () => ({status: 'connected'})});
  await view.settle();
  assert.equal(view.$('setup-hint').hidden, true);
});

// --- Remembered rooms: shared by all tabs, kept across worker and Chrome restarts ---

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };

// Runs worker.js against a fake helper and fake chrome.storage.local. boot()
// again with the same harness simulates Chrome restarting the service worker.
function workerHarness({store = {}, helper} = {}) {
  const harness = {store, calls: [], clock: 1e12, helper: helper || (() => rooms), removed: []};
  const clone = value => JSON.parse(JSON.stringify(value));
  harness.boot = () => {
    let listener;
    const chrome = {
      runtime: {
        id: 'test', lastError: undefined,
        onMessage: {addListener: callback => listener = callback},
        connectNative: () => {
          let onMessage, onDisconnect, open = true;
          const index = harness.calls.filter(call => 'connect' in call).length;
          harness.calls.push({connect: index});
          return {
            onMessage: {addListener: callback => onMessage = callback},
            onDisconnect: {addListener: callback => onDisconnect = callback},
            postMessage: message => {
              harness.calls.push({port: index, ...clone(message)});
              Promise.resolve().then(() => harness.helper(message)).then(
                result => open && onMessage({id: message.id, result: clone(result)}),
                error => open && onMessage({id: message.id, error: error.message}));
            },
            disconnect: () => { open = false; harness.calls.push({disconnect: index}); setImmediate(onDisconnect); }
          };
        },
        sendMessage: async () => ({ok: true})
      },
      storage: {local: {
        get: async key => key in store ? {[key]: clone(store[key])} : {},
        set: async values => { Object.assign(store, clone(values)); },
        remove: async key => { harness.removed.push(key); delete store[key]; }
      }},
      tabCapture: {getMediaStreamId: async () => 'stream-id'},
      offscreen: {hasDocument: async () => true, createDocument: async () => {}},
      action: {setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}}
    };
    vm.runInNewContext(fs.readFileSync('extension/worker.js', 'utf8'),
      {chrome, setTimeout, clearTimeout, Map, Error, Date: {now: () => harness.clock}});
    // Chrome copies messages: neither side ever holds the other's objects.
    harness.transport = message => new Promise(resolve => listener(clone(message), {id: 'test'}, reply => resolve(clone(reply))));
    harness.send = harness.transport;
  };
  harness.requests = type => harness.calls.filter(call => call.type === type);
  harness.boot();
  return harness;
}

test('worker keeps the room list across a restart and refreshes it quietly on its own helper process', async () => {
  const worker = workerHarness();
  let reply = await worker.send({type: 'state', refresh: true});
  assert.deepEqual(reply.result.devices, []);        // nothing remembered: the popup searches itself
  assert.equal(worker.calls.length, 0);
  reply = await worker.send({type: 'devices'});
  assert.equal(reply.result.status, 'Verbunden');
  assert.deepEqual(worker.store.deviceCache, {at: 1e12, devices: rooms});
  assert.deepEqual(Object.keys(worker.store), ['deviceCache']);  // only the room list is stored

  // Chrome stops the idle service worker; the next popup wakes a new one.
  worker.calls.length = 0;
  worker.clock += 60000;
  worker.boot();
  worker.helper = () => [rooms[0], room('192.168.1.3', 'Office', 70), rooms[2]];
  reply = await worker.send({type: 'state', refresh: true});
  assert.deepEqual(reply.result.devices, rooms);     // at once, before any helper answer
  assert.equal(reply.result.devicesAt, 1e12);
  assert.equal(reply.result.status, 'Bereit');       // not "connected" until confirmed
  await settle();
  assert.deepEqual(worker.requests('discover'), [{port: 0, id: 'refresh', type: 'discover', ip: '', quick: true}]);
  assert.deepEqual(worker.calls.at(-1), {disconnect: 0});
  reply = await worker.send({type: 'state'});
  assert.equal(reply.result.devices[1].volume, 70);
  assert.equal(reply.result.devicesAt, worker.clock);
  assert.equal(reply.result.status, 'Verbunden');
  assert.equal(worker.store.deviceCache.devices[1].volume, 70);

  // A fresh list is not searched again, however often a popup opens.
  worker.clock += 14000;
  await worker.send({type: 'state', refresh: true});
  await settle();
  assert.equal(worker.requests('discover').length, 1);
  worker.clock += 2000;
  await worker.send({type: 'state', refresh: true});
  await worker.send({type: 'state', refresh: true});  // already running: not started twice
  await settle();
  assert.equal(worker.requests('discover').length, 2);
});

test('worker never shows an unconfirmed list as connected and drops a long unconfirmed one', async () => {
  const cache = () => ({deviceCache: {at: 1e12 - 3600000, devices: rooms}});
  for (const helper of [() => [], () => { throw new Error('Helper missing'); }]) {
    const worker = workerHarness({store: cache(), helper});
    await worker.send({type: 'state', refresh: true});
    await settle();
    const {result} = await worker.send({type: 'state'});
    assert.deepEqual(result.devices, rooms);            // options are not wiped by one failed search
    assert.equal(result.status, 'devicesStale');
    assert.equal(result.devicesAt, 1e12 - 3600000);     // still stale: the next open tries again
    assert.deepEqual(worker.store.deviceCache.devices, rooms);
    await worker.send({type: 'state', refresh: true});
    await settle();
    assert.equal(worker.requests('discover').length, 2);
  }
  const worker = workerHarness({store: {deviceCache: {at: 1e12 - 25 * 3600000, devices: rooms}}, helper: () => []});
  assert.deepEqual((await worker.send({type: 'state', refresh: true})).result.devices, rooms);
  await settle();
  const {result} = await worker.send({type: 'state'});
  assert.deepEqual(result.devices, []);
  assert.equal(result.status, 'Keine Geräte gefunden – IP manuell eingeben');
  assert.equal('deviceCache' in worker.store, false);
});

test('worker ignores and removes malformed, oversized or future-dated remembered lists', async () => {
  const bad = [
    'rooms', null, {at: 1e12 - 1, devices: 'x'}, {at: 1e12 - 1, devices: []}, {devices: rooms}, {at: 'now', devices: rooms},
    {at: 1e12 + 60000, devices: rooms},
    {at: 1e12 - 1, devices: [{ip: 'example.org', name: 'Den', volume: 5, members: []}]},
    {at: 1e12 - 1, devices: [{ip: '192.168.1.2', name: 'x'.repeat(5000), volume: 5, members: []}]},
    {at: 1e12 - 1, devices: [{ip: '192.168.1.2', name: 'Den', volume: 500, members: []}]},
    {at: 1e12 - 1, devices: [{ip: '192.168.1.2', name: 'Den', volume: 5, members: [{ip: '192.168.1.2', name: 7, uuid: 'A'}]}]},
    {at: 1e12 - 1, devices: [rooms[0], null]},
    {at: 1e12 - 1, devices: Array.from({length: 65}, (_, index) => room('192.168.1.' + index, 'Room ' + index))},
  ];
  for (const deviceCache of bad) {
    const worker = workerHarness({store: {deviceCache}});
    const {result} = await worker.send({type: 'state', refresh: true});
    assert.deepEqual(result.devices, [], JSON.stringify(deviceCache).slice(0, 80));
    assert.equal('deviceCache' in worker.store, false);
    await settle();
    assert.equal(worker.calls.length, 0);
  }
  // Unknown fields are not carried over from storage.
  const worker = workerHarness({store: {deviceCache: {at: 1e12 - 1, devices: [{...rooms[0], token: 'secret'}]}}});
  assert.deepEqual((await worker.send({type: 'state'})).result.devices, [rooms[0]]);
});

test('worker discards a quiet search overtaken by a volume, group or search command and never runs one while streaming', async () => {
  const stale = [room('192.168.1.2', 'Den', 99)];
  for (const command of [
    {type: 'volume', ip: '192.168.1.2', volume: 40},
    {type: 'set-group', ip: '192.168.1.2', members: ['192.168.1.2']},
    {type: 'devices'},
    {type: 'devices', ip: '192.168.1.2'},
  ]) {
    const worker = workerHarness({store: {deviceCache: {at: 1e12 - 60000, devices: rooms}}});
    let finish;
    worker.helper = message => message.id === 'refresh' ? new Promise(resolve => finish = resolve)
      : message.type === 'volume' ? message.volume : rooms.slice(0, 2);
    await worker.send({type: 'state', refresh: true});
    await settle();
    const reply = await worker.send(command);
    assert.equal(reply.ok, true, command.type);            // not delayed or refused by the quiet search
    assert.equal(worker.requests(command.type === 'devices' ? 'discover' : command.type).at(-1).port, 1);
    finish(stale);
    await settle();
    const {result} = await worker.send({type: 'state'});
    assert.equal(result.devices.some(device => device.volume === 99), false, command.type);
    assert.equal(worker.store.deviceCache.devices.some(device => device.volume === 99), false);
    if (command.type === 'volume') {
      assert.equal(result.devices[0].volume, 40);
      assert.equal(worker.store.deviceCache.devices[0].volume, 40);  // a reopened popup sees the new volume
      assert.equal(result.devices.length, 3);
    } else assert.equal(result.devices.length, 2);
  }

  const worker = workerHarness({store: {deviceCache: {at: 1e12 - 60000, devices: rooms}}});
  worker.helper = message => message.type === 'start' ? {upload: 'http://127.0.0.1:1/pcm', token: 't'} : true;
  const started = await worker.send({type: 'start', tabId: 4, ip: '192.168.1.3', title: 'Radio'});
  assert.equal(started.result.active, true);
  assert.deepEqual(started.result.devices, rooms);           // remembered rooms are there for the stream view
  await worker.send({type: 'state', refresh: true});
  await settle();
  assert.equal(worker.requests('discover').length, 0);
  assert.equal(worker.calls.filter(call => 'connect' in call).length, 1);
  assert.equal((await worker.send({type: 'state'})).result.status, 'Audiostream startet …');
});

test('worker clears the remembered list when a failed group change cannot be reconciled', async () => {
  const worker = workerHarness({store: {deviceCache: {at: 1e12 - 1000, devices: rooms}}});
  worker.helper = () => { throw new Error('groupChangeFailed: speaker offline'); };
  const reply = await worker.send({type: 'set-group', ip: '192.168.1.2', members: ['192.168.1.2', '192.168.1.3']});
  assert.equal(reply.ok, false);
  assert.deepEqual((await worker.send({type: 'state'})).result.devices, []);
  assert.equal('deviceCache' in worker.store, false);
});

test('popup shows remembered rooms at once, without searching, and keeps selection and saved volume through a refresh', async () => {
  const stored = {device: {ip: '192.168.1.3', name: 'Office'}, volumes: {'192.168.1.3': {name: 'Office', volume: 47}}};
  let state = {devices: rooms, devicesAt: 1, status: 'ready'};
  const view = popup({stored, devices: rooms, onSend: () => state});
  await view.settle();
  assert.deepEqual(view.sent.map(message => ({...message})), [{type: 'state', refresh: true}]);  // no blocking search
  assert.equal(view.$('status').textContent, 'Ready');
  assert.equal(view.$('devices').options.length, 3);
  assert.equal(view.$('devices').value, '192.168.1.3');
  assert.equal(view.$('volume').value, '47');
  assert.equal(view.$('start').disabled, false);
  assert.equal(view.$('refresh').disabled, false);

  // Same rooms confirmed: nothing is redrawn, so unsaved group boxes survive.
  const rendered = view.$('devices').options, boxes = view.$('group-rooms').children;
  state = {devices: JSON.parse(JSON.stringify(rooms)), devicesAt: 2, status: 'connected'};
  await view.poll();
  assert.equal(view.$('devices').options, rendered);
  assert.equal(view.$('group-rooms').children, boxes);
  assert.equal(view.$('status').textContent, 'Connected');

  // Rooms changed elsewhere: redrawn, selection and saved volume kept.
  state = {devices: [room('192.168.1.9', 'Attic', 5), ...rooms], devicesAt: 3, status: 'connected'};
  await view.poll();
  assert.deepEqual(view.$('devices').options.map(option => option.textContent), ['Attic', 'Den', 'Office', 'Play Room']);
  assert.equal(view.$('devices').value, '192.168.1.3');
  assert.equal(view.$('volume').value, '47');
  assert.deepEqual(view.store.device, {ip: '192.168.1.3', name: 'Office'});

  // A room the user picked meanwhile is not overridden by the next refresh.
  view.$('devices').value = '192.168.1.4';
  view.$('devices').onchange();
  state = {devices: [...rooms, room('192.168.1.9', 'Attic', 5)], devicesAt: 4, status: 'connected'};
  await view.poll();
  assert.equal(view.$('devices').value, '192.168.1.4');

  // Speakers stop answering: the rooms stay, the status says so.
  state = {...state, status: 'devicesStale'};
  await view.poll();
  assert.equal(view.$('devices').options.length, 4);
  assert.equal(view.$('status').textContent, 'Speakers are not answering – showing the last known rooms');
  assert.equal(view.$('status').dataset.tone, 'error');
  assert.equal(view.sent.some(message => message.type === 'devices' || message.type === 'volume'), false);
});

test('popups on different tabs share one remembered room list, also after a worker restart', async () => {
  const worker = workerHarness();
  const open = id => popup({tab: {id, title: 'Tab ' + id}, transport: worker.transport, stored: shared});
  const shared = {device: {ip: '192.168.1.4', name: 'Play Room'}};

  let view = open(11);                                   // first ever open: one visible search
  await settle();
  assert.deepEqual(view.sent.map(message => message.type), ['state', 'devices']);
  assert.equal(worker.requests('discover').length, 1);
  assert.equal(view.$('devices').value, '192.168.1.4');

  worker.clock += 5000;
  view = open(22);                                       // another tab, seconds later
  await settle();
  assert.deepEqual(view.sent.map(message => message.type), ['state']);
  assert.equal(view.$('devices').options.length, 3);
  assert.equal(view.$('devices').value, '192.168.1.4');
  assert.equal(view.$('source').textContent, 'Tab 22');  // only the source is per tab
  assert.equal(worker.requests('discover').length, 1);   // fresh: not even a quiet search

  worker.clock += 600000;
  worker.boot();                                         // idle worker was stopped
  worker.helper = () => [rooms[0], rooms[1], room('192.168.1.4', 'Play Room', 55)];
  view = open(33);
  await settle();
  assert.deepEqual(view.sent.map(message => message.type), ['state']);
  assert.equal(view.$('devices').options.length, 3);
  assert.equal(view.$('devices').value, '192.168.1.4');
  assert.equal(view.$('volume').value, '33');            // shown from memory first
  assert.deepEqual(worker.requests('discover').at(-1), {port: 1, id: 'refresh', type: 'discover', ip: '', quick: true});
  await view.poll();
  await settle();
  assert.equal(view.$('volume').value, '55');            // quiet search result arrives
  assert.equal(view.$('devices').value, '192.168.1.4');
  assert.equal(view.$('status').textContent, 'Connected');

  // Streaming from tab 33 is visible, with the same rooms, from tab 44.
  worker.helper = message => message.type === 'start' ? {upload: 'http://127.0.0.1:1/pcm', token: 't'} : true;
  view.$('start').onclick();
  await settle();
  const other = open(44);
  await settle();
  assert.equal(other.$('stop').hidden, false);
  assert.equal(other.$('source').textContent, 'Tab 33');
  assert.equal(other.$('devices').options.length, 3);
  assert.equal(other.$('devices').value, '192.168.1.4');
  assert.equal(worker.requests('discover').length, 2);
});

// --- Media detection ---

// A tiny DOM for the injected detector: elements with children and shadow roots.
function node(tag, properties = {}, children = []) {
  const all = root => root.children.flatMap(child => [child, ...all(child)]);
  const element = {tag, children, ...properties};
  element.querySelectorAll = selector => all(element).filter(item => selector === '*' || selector.split(', ').includes(item.tag));
  element.querySelector = selector => { assert.equal(selector, 'source[src]'); return all(element).find(item => item.tag === 'source' && item.src) || null; };
  return element;
}
function detect(...children) {
  const context = vm.createContext({document: node('#document', {}, children)});
  vm.runInContext(fs.readFileSync('extension/media.js', 'utf8'), context);
  return vm.runInContext('SonosMedia.detect()', context);
}

test('media detector finds playing and paused media, also in shadow roots, and ignores empty players', () => {
  assert.equal(detect(node('p'), node('div', {}, [node('img', {src: 'a.png'})])), false);
  assert.equal(detect(), false);
  assert.equal(detect(node('video', {currentSrc: 'blob:x', paused: false})), true);
  assert.equal(detect(node('div', {}, [node('audio', {src: 'a.mp3', paused: true})])), true);   // paused is playable
  assert.equal(detect(node('video', {srcObject: {}})), true);                                   // live stream
  assert.equal(detect(node('video', {}, [node('source', {src: 'a.webm'})])), true);
  assert.equal(detect(node('video'), node('audio', {}, [node('source')])), false);              // nothing to play
  const shadow = node('#shadow', {}, [node('div', {}, [node('video', {currentSrc: 'a.mp4', paused: true})])]);
  const nested = node('#shadow', {}, [node('x-player', {shadowRoot: shadow})]);
  assert.equal(detect(node('main', {}, [node('x-app', {shadowRoot: nested})])), true);
  assert.equal(detect(node('x-app', {shadowRoot: node('#shadow', {}, [node('video')])})), false);
});

test('Play on Sonos is offered only with media in the tab, with a localized hint otherwise', async () => {
  const html = fs.readFileSync('extension/popup.html', 'utf8');
  assert.match(html, /<button id="start"[^>]*aria-describedby="media-hint"/);
  assert.match(html, /<p id="media-hint" role="status" hidden>/);
  assert.ok(html.indexOf('media.js') < html.indexOf('popup.js'));
  const manifest = JSON.parse(fs.readFileSync('extension/manifest.json', 'utf8'));
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'tabCapture', 'offscreen', 'nativeMessaging', 'storage']);
  assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*']);  // no site access beyond the clicked tab

  let view = popup({devices: rooms});                    // media in a frame
  await view.settle();
  assert.equal(view.$('start').disabled, false);
  assert.equal(view.$('media-hint').hidden, true);
  assert.equal(view.$('start').title, '');

  view = popup({devices: rooms, media: {found: false}, stored: {language: 'de'}});
  await view.settle();
  assert.equal(view.$('start').disabled, true);
  assert.equal(view.$('media-hint').hidden, false);
  assert.equal(view.$('media-hint').textContent, 'Kein Video oder Audio auf dieser Seite gefunden. Eine Seite mit Medien öffnen oder die Wiedergabe im Tab starten.');
  assert.equal(view.$('start').title, view.$('media-hint').textContent);
  view.$('language').onclick();
  assert.equal(view.$('media-hint').textContent, 'No video or audio found on this page. Open a page with media, or start playback in the tab.');
  // Everything else stays usable.
  assert.equal(view.$('devices').disabled, false);
  assert.equal(view.$('volume').disabled, false);
  assert.equal(view.$('refresh').disabled, false);

  // The page gains a player while the popup is open, then loses it again.
  view.media.found = true;
  await view.poll();
  await view.settle();
  assert.equal(view.$('start').disabled, false);
  assert.equal(view.$('media-hint').hidden, true);
  view.media.found = false;
  await view.poll();
  await view.settle();
  assert.equal(view.$('start').disabled, true);
  // Sound from a place the detector cannot see (another site's frame, Web Audio) still counts.
  view.media.audible = true;
  await view.poll();
  await view.settle();
  assert.equal(view.$('start').disabled, false);
  assert.equal(view.$('media-hint').hidden, true);
});

test('restricted pages fail safely: no error, an honest hint, and the audible state as fallback', async () => {
  const errors = [];
  const original = console.error;
  console.error = (...values) => errors.push(values);
  process.on('unhandledRejection', error => errors.push(error));
  try {
    let view = popup({devices: rooms, media: {found: null}});
    await view.settle();
    assert.equal(view.$('start').disabled, true);
    assert.equal(view.$('media-hint').textContent, 'This page cannot be checked for media. Streaming becomes available once the tab plays sound.');
    assert.equal(view.$('status').textContent, 'Ready');   // not reported as an error
    assert.equal(view.$('devices').options.length, 3);
    view.media.audible = true;
    await view.poll();
    await view.settle();
    assert.equal(view.$('start').disabled, false);
    assert.equal(view.$('media-hint').hidden, true);

    view = popup({devices: rooms, tab: null, media: {found: true}});  // no tab at all
    await view.settle();
    assert.equal(view.$('start').disabled, true);
    assert.equal(view.$('media-hint').hidden, false);

    // While streaming, the stop button is never affected by the page's media.
    view = popup({devices: rooms, media: {found: false}, onSend: () => ({active: true, status: 'streaming', stream: {ip: rooms[0].ip, tabId: 7, title: 'Radio'}})});
    await view.settle();
    assert.equal(view.$('stop').disabled, false);
    assert.equal(view.$('media-hint').hidden, true);
  } finally { console.error = original; }
  assert.deepEqual(errors, []);
});
