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
function popup({stored = {}, devices = [], onSend} = {}) {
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
    tabs: {query: async () => [{id: 7, title: 'Tab'}]},
    runtime: {sendMessage: async message => {
      sent.push(message);
      const next = onSend?.(message, state);
      if (next) state = {...state, ...next};
      return {ok: true, result: message.type === 'volume' ? message.volume : state};
    }}
  };
  let poll;
  const context = vm.createContext({document, chrome, setInterval: callback => poll = callback, console});
  vm.runInContext(fs.readFileSync('extension/i18n.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('extension/popup.js', 'utf8'), context);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
  return {$: document.getElementById, store, writes, sent, settle, context, poll};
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
