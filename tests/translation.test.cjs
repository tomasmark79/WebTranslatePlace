const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const apiNamespace = process.env.WEBTRANSLATEPLACE_API_NAMESPACE || 'chrome';

function load(responses) {
  const requests = [];
  const context = vm.createContext({
    console, setTimeout,
    [apiNamespace]: { storage: { local: { get: async () => ({}) } }, runtime: { sendMessage: async message => {
      requests.push(message);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    } } }
  });
  const source = fs.readFileSync(require('node:path').join(__dirname, '../src/content.js'), 'utf8').split('// MAIN ENTRY POINT')[0];
  vm.runInContext(source + `\nCONFIG.POLL_INTERVAL_MS = 0;
    globalThis.service = TranslationService;
    globalThis.Translator = DiscordTranslator;
    globalThis.ElementTranslator = ElementTranslator;
    globalThis.config = CONFIG;`, context);
  return { context, requests };
}
const envelope = (body, ok = true, status = 200) => ({ ok, status, body });
const job = { status: 'pending', jobId: 'a'.repeat(32) };

test('překlad projde obálkou background skriptu a čekáním na úlohu', async () => {
  const { context, requests } = load([
    envelope(job, true, 202), envelope({ status: 'pending' }),
    envelope({ status: 'done', translatedText: 'Ahoj světe' })
  ]);
  assert.equal(await context.service.translate('Hello world'), 'Ahoj světe');
  assert.equal(requests[0].type, 'translation-request');
  assert.equal(requests[0].path, '/translate');
  assert.equal(requests[0].apiUrl, 'http://127.0.0.1:5001');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].body)), { q: 'Hello world', source: 'auto', target: 'cs' });
  assert.equal(requests[2].path, `/translations/${job.jobId}`);
  assert.equal(requests[2].body, undefined);
});

test('rozpracovaný překlad se předává během čekání', async () => {
  const { context } = load([
    envelope(job, true, 202), envelope({ status: 'pending', partialText: 'Ah' }),
    envelope({ status: 'pending', partialText: 'Aho' }),
    envelope({ status: 'done', translatedText: 'Ahoj' })
  ]);
  const progress = [];
  assert.equal(await context.service.translate('Hello', text => progress.push(text)), 'Ahoj');
  assert.deepEqual(progress, ['Ah', 'Aho']);
});

test('uložená adresa platí pro nové úlohy, polling zůstane na původním serveru', async () => {
  const { context, requests } = load([
    envelope(job), envelope({ status: 'done', translatedText: 'Ahoj' }),
    envelope(job), envelope({ status: 'done', translatedText: 'Zdravím' })
  ]);
  let apiUrl = 'https://first.example:8443/api';
  context[apiNamespace].storage.local.get = async () => ({ translationApiUrl: apiUrl });
  const sendMessage = context[apiNamespace].runtime.sendMessage;
  context[apiNamespace].runtime.sendMessage = async message => {
    apiUrl = 'http://second.example:5002';
    return sendMessage(message);
  };
  assert.equal(await context.service.translate('Hello'), 'Ahoj');
  assert.equal(requests[0].apiUrl, 'https://first.example:8443/api');
  assert.equal(requests[0].path, '/translate');
  assert.equal(requests[1].apiUrl, 'https://first.example:8443/api');
  assert.equal(requests[1].path, `/translations/${job.jobId}`);
  assert.equal(await context.service.translate('Hi'), 'Zdravím');
  assert.equal(requests[2].apiUrl, 'http://second.example:5002');
  assert.equal(requests[2].path, '/translate');
});

for (const [name, responses, error] of [
  ['nedostupný server', [{ ok: false, body: { error: 'Failed to fetch' } }], /Failed to fetch/],
  ['plná fronta', [envelope({ error: 'Fronta je plná' }, false, 429)], /Fronta/],
  ['chyba modelu', [envelope(job), envelope({ status: 'failed', error: 'Chyba modelu' })], /Chyba modelu/],
  ['prázdný překlad', [envelope(job), envelope({ status: 'done', translatedText: '' })], /did not return translated/],
  ['nevalid translation ID', [envelope({ status: 'pending', jobId: '../health' })], /valid translation ID/],
  ['neplatný JSON', [{ ok: false, body: { error: 'The translation server returned an invalid response.' } }], /invalid response/]
]) {
  test(name, async () => {
    const { context } = load(responses);
    await assert.rejects(context.service.translate('Hello'), error);
  });
}

test('čekání na překlad má konečný limit', async () => {
  const { context } = load([envelope(job)]);
  context.config.TRANSLATION_TIMEOUT_MS = -1;
  await assert.rejects(context.service.translate('Hello'), /Translation timed out/);
});

test('Discord waits for a four-minute translation and stops at fifteen minutes', async () => {
  for (const completes of [true, false]) {
    const { context } = load([]);
    let elapsed = 0;
    context.Date = { now: () => elapsed };
    context.config.POLL_INTERVAL_MS = 500;
    context.setTimeout = (callback, ms) => { elapsed += ms; callback(); };
    context[apiNamespace].runtime.sendMessage = async message => {
      return envelope(message.path === '/translate' ? job
        : completes && elapsed >= 240000
          ? { status: 'done', translatedText: 'Long translation' } : job);
    };
    if (completes) {
      assert.equal(await context.service.translate('Long text'), 'Long translation');
      assert.equal(elapsed, 240000);
    } else {
      await assert.rejects(context.service.translate('Long text'), /Translation timed out/);
      assert.equal(elapsed, 900000);
    }
  }
});

test('chyba ručního překladu umožní opakování a neuloží chybu do cache', async () => {
  const { context } = load([]);
  const translator = Object.create(context.Translator.prototype);
  Object.assign(translator, {
    messageTranslations: new Map(), translationCache: new Map(),
    extractCleanText: () => 'Hello',
    displaySingleTranslation: () => {},
    updateTranslation: () => {},
    translateText: async () => { throw new Error('Server neběží'); }
  });
  const flag = fakeElement('BUTTON');
  await translator.translateSingleMessage({}, '1', flag);
  assert.equal(flag.classList.contains('translating'), false);
  assert.equal(translator.translationCache.size, 0);
  assert.match(flag.title, /Server neběží/);
  translator.translateText = async () => 'Ahoj';
  translator.displaySingleTranslation = (_, text) => assert.equal(text, 'Ahoj');
  translator.removeTranslationIcon = () => {};
  await translator.translateSingleMessage({}, '1', flag);
  assert.equal(translator.translationCache.get('Hello'), 'Ahoj');
});

test('pomalý automatický překlad se při dalším cyklu nespustí podruhé', async () => {
  const { context } = load([]);
  const translator = Object.create(context.Translator.prototype);
  let finish;
  let calls = 0;
  translator.processMessageBatch = () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  const first = translator.processMessages();
  await translator.processMessages();
  assert.equal(calls, 1);
  finish();
  await first;
  assert.equal(translator.isTranslating, false);
  translator.processMessageBatch = async () => { throw new Error('failure'); };
  await assert.rejects(translator.processMessages(), /failure/);
  assert.equal(translator.isTranslating, false);
});

for (const site of ['https://discord.com/channels/1/2', 'https://app.element.io/#/room/example', 'https://chat.example.org/#/room/example']) {
test(`background reports API connection errors for ${site}`, async () => {
  let listener;
  const context = vm.createContext({
    console: { log() {}, debug() {}, warn() {}, error() {} },
    fetch: async () => { throw new TypeError('Failed to fetch'); },
    AbortSignal, URL,
    importScripts: file => vm.runInContext(
      fs.readFileSync(require('node:path').join(__dirname, '../src', file), 'utf8'), context),
    [apiNamespace]: {
      commands: { onCommand: { addListener() {} } },
      runtime: {
        onMessage: { addListener(fn) { listener = fn; } },
        onInstalled: { addListener() {} },
        getManifest: () => ({ version: 'test' })
      },
      storage: { local: { get: async () => ({}), set: async () => {} } }
    }
  });
  vm.runInContext(fs.readFileSync(require('node:path').join(__dirname, '../src/background.js'), 'utf8'), context);
  const reply = await new Promise(resolve => listener({
    type: 'translation-request',
    path: '/translate',
    body: { q: 'Hello', source: 'auto', target: 'cs' }
  }, { url: site }, resolve));
  assert.equal(reply.ok, false);
  assert.match(reply.body.error, /127\.0\.0\.1:5001.*Failed to fetch/);
});
}

function fakeStyle(initial = '') {
  const values = new Map(initial ? [['display', [initial, '']]] : []);
  return {
    getPropertyValue: key => values.get(key)?.[0] || '',
    getPropertyPriority: key => values.get(key)?.[1] || '',
    setProperty: (key, value, priority = '') => values.set(key, [value, priority]),
    removeProperty: key => values.delete(key)
  };
}

function fakeElement(tagName = 'DIV') {
  const attributes = new Map();
  const classes = new Set();
  return {
    tagName, textContent: '', isConnected: true, parentElement: null,
    style: fakeStyle(), hidden: false, children: [],
    classList: {
      add: name => classes.add(name), remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, active) => active ? classes.add(name) : classes.delete(name)
    },
    setAttribute: (key, value) => attributes.set(key, value),
    getAttribute: key => attributes.get(key),
    removeAttribute: key => attributes.delete(key),
    insertBefore(child, sibling) {
      const index = this.children.indexOf(sibling);
      child.parentElement = this;
      this.children.splice(index < 0 ? this.children.length : index, 0, child);
    },
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(child => child !== this);
        this.parentElement = null;
      }
      this.isConnected = false;
    },
    querySelector: () => null
  };
}

test('pole pro psaní se nezamění za odeslanou zprávu', () => {
  const { context } = load([]);
  const translator = Object.create(context.Translator.prototype);
  const editor = fakeElement();
  const draft = fakeElement();
  draft.className = 'markup';
  editor.insertBefore(draft);
  draft.closest = selector => selector.includes('[contenteditable]') ? editor : null;
  context.document = { body: fakeElement() };

  assert.equal(translator.isMessageBeingEdited(draft), true);
  assert.equal(translator.createFlagIcon(draft, 'draft'), null);
  assert.equal(editor.children.length, 1);

  const message = fakeElement();
  const messageContainer = fakeElement();
  messageContainer.role = 'article';
  messageContainer.insertBefore(message);
  message.closest = () => null;
  assert.equal(translator.isMessageBeingEdited(message), false);
});

test('ruční kliknutí zamění viditelný text a další kliknutí vrátí originál bez API', async () => {
  const { context } = load([]);
  context.document = { createElement: tag => fakeElement(tag.toUpperCase()), querySelectorAll: () => [] };
  const translator = Object.create(context.Translator.prototype);
  const parent = fakeElement();
  const original = fakeElement();
  original.textContent = 'Hello world';
  original.className = 'markupContent text16';
  original.style = fakeStyle('block');
  original.style.cssText = 'font-size: 15px; line-height: 20px;';
  parent.insertBefore(original);
  const iconContainer = fakeElement();
  const icon = fakeElement('BUTTON');
  icon.closest = () => iconContainer;
  parent.insertBefore(iconContainer);
  let calls = 0;
  Object.assign(translator, {
    context: { isInvalid: false }, messageTranslations: new Map(),
    translationCache: new Map(), processedMessages: new Set(),
    TRANSLATION_CLASS: 'discord-translator-translation',
    FLAG_CONTAINER_CLASS: 'discord-translator-flag-container',
    extractCleanText: () => 'Hello world',
    isMessageBeingEdited: () => false,
    translateText: async () => { calls++; return 'Ahoj světe'; }
  });

  await translator.translateSingleMessage(original, '1', icon);
  const state = translator.messageTranslations.get('1');
  assert.equal(parent.children[0], state.translatedElement);
  assert.equal(original.textContent, 'Hello world');
  assert.equal(original.style.getPropertyValue('display'), 'none');
  assert.equal(state.translatedElement.textContent, 'Ahoj světe');
  assert.equal(state.translatedElement.className, 'markupContent text16 discord-translator-translation');
  assert.equal(state.translatedElement.style.cssText, original.style.cssText);
  assert.equal(state.translatedElement.getAttribute('lang'), 'cs');
  assert.equal(icon.title, 'Show original');
  assert.equal(icon.classList.contains('translating'), false);
  assert.equal(icon.classList.contains('translation-complete'), true);
  assert.equal(icon.getAttribute('aria-busy'), 'false');
  assert.doesNotMatch(icon.innerHTML, /<animate/);
  assert.equal(icon.getAttribute('aria-pressed'), 'true');
  assert.equal(calls, 1);

  await translator.translateSingleMessage(original, '1', icon);
  assert.equal(original.style.getPropertyValue('display'), 'block');
  assert.equal(state.translatedElement.hidden, true);
  assert.equal(icon.title, 'Show translation');
  assert.equal(icon.classList.contains('translation-complete'), true);
  assert.equal(calls, 1);

  await translator.translateSingleMessage(original, '1', icon);
  assert.equal(original.style.getPropertyValue('display'), 'none');
  assert.equal(state.translatedElement.hidden, false);
  original.textContent = 'Edited original';
  translator.reconcileTranslations();
  assert.equal(original.style.getPropertyValue('display'), 'block');
  assert.equal(translator.messageTranslations.size, 0);
  assert.equal(parent.children.includes(state.translatedElement), false);
  // Obnovení kanálu musí také vrátit původní styl zprávy.
  original.textContent = 'Hello world';
  await translator.translateSingleMessage(original, '1', icon);
  translator.cleanupTranslations();
  assert.equal(original.style.getPropertyValue('display'), 'block');
  assert.equal(parent.children.includes(state.translatedElement), false);
  assert.equal(translator.messageTranslations.size, 0);
});

test('Discord keeps the original unchanged through partial API results and displays only the completed text', async () => {
  const { context } = load([]);
  context.document = { createElement: tag => fakeElement(tag.toUpperCase()) };
  const translator = Object.create(context.Translator.prototype);
  const parent = fakeElement();
  const original = fakeElement();
  original.textContent = 'Hello';
  parent.insertBefore(original);
  const icon = fakeElement('BUTTON');
  Object.assign(translator, {
    messageTranslations: new Map(), translationCache: new Map(),
    TRANSLATION_CLASS: 'discord-translator-translation',
    FLAG_CONTAINER_CLASS: 'discord-translator-flag-container',
    extractCleanText: () => 'Hello', isMessageBeingEdited: () => false
  });
  const responses = [job, { status: 'pending', partialText: 'Ah' },
    { status: 'pending', partialText: 'Aho' }, { status: 'done', translatedText: 'Ahoj' }];
  let requests = 0;
  context[apiNamespace].runtime.sendMessage = async () => {
    requests++;
    assert.equal(translator.messageTranslations.has('1'), false);
    assert.equal(icon.classList.contains('translating'), true);
    assert.equal(icon.classList.contains('translation-complete'), false);
    assert.equal(icon.getAttribute('aria-busy'), 'true');
    assert.equal(original.style.getPropertyValue('display'), '');
    assert.equal(original.textContent, 'Hello');
    assert.equal(parent.children.length, 1);
    // Clicking again while waiting must not duplicate the request.
    await translator.translateSingleMessage(original, '1', icon);
    return envelope(responses.shift());
  };
  await translator.translateSingleMessage(original, '1', icon);
  assert.equal(requests, 4);
  const state = translator.messageTranslations.get('1');
  const translatedElement = state.translatedElement;
  assert.equal(state.complete, true);
  assert.equal(icon.classList.contains('translating'), false);
  assert.equal(icon.classList.contains('translation-complete'), true);
  assert.equal(icon.getAttribute('aria-busy'), 'false');
  assert.doesNotMatch(icon.innerHTML, /<animate/);
  assert.equal(translatedElement.textContent, 'Ahoj');
  assert.equal(translator.translationCache.get('Hello'), 'Ahoj');
  assert.equal(original.style.getPropertyValue('display'), 'none');
  assert.equal(parent.children.length, 2);
  await translator.translateSingleMessage(original, '1', icon);
  assert.equal(original.style.getPropertyValue('display'), '');
  assert.equal(translatedElement.hidden, true);
  await translator.translateSingleMessage(original, '1', icon);
  assert.equal(translatedElement.hidden, false);
  assert.equal(icon.title, 'Show original');
  assert.equal(icon.classList.contains('translating'), false);
  assert.equal(icon.classList.contains('translation-complete'), true);
  assert.equal(icon.getAttribute('aria-busy'), 'false');
  assert.doesNotMatch(icon.innerHTML, /<animate/);
});

test('hotový překlad z cache má fajfku a žádnou nekonečnou SVG animaci', async () => {
  const { context } = load([]);
  context.document = { createElement: tag => fakeElement(tag.toUpperCase()) };
  const translator = Object.create(context.Translator.prototype);
  const parent = fakeElement();
  const original = fakeElement();
  original.textContent = 'Hello';
  parent.insertBefore(original);
  const icon = fakeElement('BUTTON');
  Object.assign(translator, {
    messageTranslations: new Map(), translationCache: new Map([['Hello', 'Ahoj']]),
    TRANSLATION_CLASS: 'discord-translator-translation',
    extractCleanText: () => 'Hello', isMessageBeingEdited: () => false,
    translateText: async () => assert.fail('Cache must not start a new request')
  });
  await translator.translateSingleMessage(original, 'cached', icon);
  assert.equal(icon.classList.contains('translating'), false);
  assert.equal(icon.classList.contains('translation-complete'), true);
  assert.equal(icon.getAttribute('data-translation-state'), 'done');
  assert.doesNotMatch(icon.innerHTML, /<animate/);
});


test('Discord uses the selected target and automatic source detection', async () => {
  const { context, requests } = load([envelope(job), envelope({ status: 'done', translatedText: 'Hallo' })]);
  context[apiNamespace].storage.local.get = async () => ({ translationTarget: 'en', discordTarget: 'de' });
  assert.equal(await context.service.translate('Hello'), 'Hallo');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].body)), { q: 'Hello', source: 'auto', target: 'de' });
});


test('Discord preserves the legacy shared language before separate settings are saved', async () => {
  const { context, requests } = load([envelope(job), envelope({ status: 'done', translatedText: 'Hallo' })]);
  context[apiNamespace].storage.local.get = async () => ({ translationTarget: 'de' });
  await context.service.translate('Hello');
  assert.equal(requests[0].body.target, 'de');
});

function groupedElement(specs) {
  const { context, requests } = load([]);
  const rows = [], messages = [], calls = [];
  const list = fakeElement();
  context.document = {
    getElementById: () => ({}), // Styles already present.
    createElement: tag => fakeElement(tag.toUpperCase()),
    querySelectorAll: () => rows
  };
  const translator = new context.ElementTranslator({ isInvalid: false, onInvalidated() {} });
  translator.isElementVisible = () => true;
  translator.extractCleanText = element => element.textContent;
  translator.createFlagElement = () => {
    const container = fakeElement('SPAN');
    container.firstElementChild = fakeElement('BUTTON');
    return container;
  };
  translator.translateText = async text => { calls.push(text); return `Translated: ${text}`; };
  for (const [text, header = false, separateList = false] of specs) {
    const row = fakeElement();
    row.closest = () => null;
    (separateList ? fakeElement() : list).insertBefore(row);
    row.setAttribute('data-event-id', `$event${rows.length}`);
    row.querySelector = selector => selector === translator.senderSelector ? row.sender : null;
    if (header) {
      row.sender = fakeElement('SPAN');
      row.insertBefore(row.sender);
      Object.defineProperty(row.sender, 'nextSibling', { get() {
        return row.children[row.children.indexOf(this) + 1] || null;
      } });
    }
    rows.push(row);
    if (text !== null) {
      const element = fakeElement();
      element.className = 'mx_MTextBody mx_EventTile_content';
      element.textContent = text;
      element.closest = selector => selector === translator.rowSelector ? row : null;
      row.insertBefore(element);
      messages.push(element);
    }
  }
  return { context, translator, rows, messages, calls, requests };
}

test('Element puts one shared Discord icon after each author, keeps continuations and attachment headers separate', async () => {
  const h = groupedElement([['One', true], ['Two'], [null, true], ['After attachment'], ['Thread orphan', false, true]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  assert.equal(h.translator.messageGroups.size, 2);
  const first = h.translator.messageGroups.get(h.rows[0]);
  const second = h.translator.messageGroups.get(h.rows[2]);
  assert.deepEqual([...first.messages], h.messages.slice(0, 2));
  assert.deepEqual([...second.messages], [h.messages[2]]);
  assert.equal(h.rows[0].children[1], first.container);
  assert.equal(first.container.classList.contains('wtp-element-control'), true);
  await h.translator.addGroupedFlagIcons(h.messages);
  assert.equal(h.rows[0].children.filter(node => node === first.container).length, 1);
  assert.equal(h.translator.messageGroups.get(h.rows[0]), first);
  await h.translator.translateMessageGroup(first);
  assert.deepEqual(h.calls, ['One', 'Two']);
  assert.equal(h.messages[0].style.getPropertyValue('display'), 'none');
  await h.translator.translateMessageGroup(first);
  assert.equal(h.messages[0].style.getPropertyValue('display'), '');
  assert.equal(h.calls.length, 2);
});

test('Element ignores edited messages, quotes and preview cards', () => {
  const h = groupedElement([['One', true]]);
  const message = h.messages[0];
  assert.equal(h.translator.shouldSkipMessage(message), false);
  h.rows[0].querySelector = () => ({});
  assert.equal(h.translator.shouldSkipMessage(message), true);
  h.rows[0].querySelector = () => null;
  const closest = message.closest;
  message.closest = selector => selector.includes('.mx_ReplyTile') ? {} : closest(selector);
  assert.equal(h.translator.shouldSkipMessage(message), true);
});

test('Element discards an in-flight result after a message edit and keeps avatars native', async () => {
  const h = groupedElement([['One', true]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  let finish;
  h.translator.translateText = () => new Promise(resolve => { finish = resolve; });
  const group = h.translator.messageGroups.get(h.rows[0]);
  const pending = h.translator.translateMessageGroup(group);
  h.messages[0].textContent = 'Edited';
  finish('Jedna');
  await pending;
  assert.equal(h.translator.messageTranslations.size, 0);
  assert.equal(h.translator.translationCache.size, 0);
  h.translator.handleAvatarClick({ preventDefault() { assert.fail('Avatar intercepted'); } });
});

test('Element room routing and invalidation follow hash routes on any domain', () => {
  const h = groupedElement([['One', true]]);
  h.context.window = { location: { hash: '#/room/#extensions:gnome.org' } };
  assert.equal(h.translator.getCurrentChannelId(), '#extensions:gnome.org');
  h.context.window.location.hash += '?via=gnome.org';
  assert.equal(h.translator.getCurrentChannelId(), '#extensions:gnome.org');
  h.context.window.location.hash = '#/room/#extensions:gnome.org/$event';
  assert.equal(h.translator.getCurrentChannelId(), '#extensions:gnome.org');
  h.translator.currentChannelId = '#extensions:gnome.org';
  h.context.window.location.hash = '#/room/!other:example.org';
  const revision = h.translator.stateRevision;
  assert.equal(h.translator.checkChannelChange(), true);
  assert.ok(h.translator.stateRevision > revision);
});

function groupedDiscord(specs) {
  const { context } = load([]);
  const rows = [], messages = [], calls = [];
  const list = fakeElement();
  const translator = Object.create(context.Translator.prototype);
  context.document = {
    createElement: tag => fakeElement(tag.toUpperCase()),
    querySelectorAll: selector => selector === '[id^="chat-messages-"]' ? rows : []
  };
  function add(text, header = false) {
    const row = fakeElement();
    row.querySelector = () => header ? {} : null;
    list.insertBefore(row);
    rows.push(row);
    if (text !== null) {
      const element = fakeElement();
      element.id = `message-content-${rows.length}`;
      element.textContent = text;
      element.closest = () => row;
      row.insertBefore(element);
      messages.push(element);
      return element;
    }
  }
  for (const [text, header] of specs) add(text, header);
  Object.assign(translator, {
    isActive: true, stateRevision: 0, context: { isInvalid: false },
    messageGroups: new Map(), messageTranslations: new Map(),
    translationCache: new Map(), processedMessages: new Set(),
    TRANSLATION_CLASS: 'discord-translator-translation',
    FLAG_CONTAINER_CLASS: 'discord-translator-flag-container',
    getMessageId: element => element.id,
    shouldSkipMessage: () => false, isMessageBeingEdited: () => false,
    isElementVisible: element => element.visible !== false,
    extractCleanText: element => element.textContent,
    createFlagIcon(element) {
      const container = fakeElement();
      container.firstElementChild = fakeElement('BUTTON');
      element.parentElement.insertBefore(container);
      return container;
    },
    translateText: async text => { calls.push(text); return `Translated: ${text}`; }
  });
  return { translator, rows, messages, calls, add };
}

function avatarClick(h, row = h.rows[0], options = {}) {
  const avatar = { closest: selector => selector === '[id^="chat-messages-"]' ? row : null };
  return { target: { closest: () => avatar }, button: 0,
    prevented: false, stopped: false,
    preventDefault() { this.prevented = true; },
    stopImmediatePropagation() { this.stopped = true; }, ...options };
}

test('first avatar click translates its block; subsequent clicks reach Discord during and after translation', async () => {
  const h = groupedDiscord([['One', true], ['Two', false], ['Other author', true]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  const icon = group.icon;
  let finish;
  const completed = new Promise(resolve => { finish = resolve; });
  h.translator.translateText = async text => {
    h.calls.push(text);
    return text === 'One' ? completed : 'Dva';
  };
  const translate = h.translator.translateMessageGroup.bind(h.translator);
  let pending;
  h.translator.translateMessageGroup = current => { pending = translate(current); return pending; };
  const first = avatarClick(h);
  h.translator.handleAvatarClick(first);
  assert.equal(first.prevented, true);
  assert.equal(first.stopped, true);
  assert.deepEqual(h.calls, ['One']);
  const second = avatarClick(h);
  h.translator.handleAvatarClick(second);
  assert.equal(second.prevented, false);
  assert.equal(second.stopped, false);
  assert.equal(group.showingTranslation, true);
  finish('Jedna');
  await pending;
  assert.deepEqual(h.calls, ['One', 'Two']);
  assert.equal(h.translator.messageTranslations.size, 2);
  const third = avatarClick(h);
  h.translator.handleAvatarClick(third);
  assert.equal(third.stopped, false);
  assert.equal(group.icon, icon);
  assert.equal(group.icon.getAttribute('data-translation-state'), 'done');
  await h.translator.translateMessageGroup(group);
  assert.equal(group.showingTranslation, false);
  assert.deepEqual(h.calls, ['One', 'Two']);
});

test('avatar handling leaves modified clicks, reply avatars, unrelated rows and disabled translation alone', async () => {
  const h = groupedDiscord([['One', true]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  for (const options of [{ button: 2 }, { ctrlKey: true }, { metaKey: true },
    { shiftKey: true }, { altKey: true }, { defaultPrevented: true },
    { target: { closest: () => null } },
    { target: { closest: () => ({ closest: () => ({}) }) } }]) {
    const event = avatarClick(h, h.rows[0], options);
    h.translator.handleAvatarClick(event);
    assert.equal(event.stopped, false);
    assert.equal(group.avatarClicked, undefined);
  }
  h.translator.handleAvatarClick(avatarClick(h, fakeElement()));
  h.translator.isActive = false;
  h.translator.handleAvatarClick(avatarClick(h));
  h.translator.isActive = true;
  h.translator.context.isInvalid = true;
  h.translator.handleAvatarClick(avatarClick(h));
  assert.deepEqual(h.calls, []);
  assert.equal(group.avatarClicked, undefined);
});

test('avatar keeps the default action when the icon has already translated the block', async () => {
  const h = groupedDiscord([['One', true]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  await h.translator.translateMessageGroup(group);
  const event = avatarClick(h);
  h.translator.handleAvatarClick(event);
  assert.equal(event.stopped, false);
  assert.equal(group.showingTranslation, true);
  assert.deepEqual(h.calls, ['One']);
});

test('one Discord icon covers thirty messages; author headers and attachment-only rows split blocks', async () => {
  const h = groupedDiscord([
    ...Array.from({ length: 30 }, (_, i) => [`Message ${i}`, i === 0]),
    [null, true], ['Another author', false], ['First author again', true]
  ]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const groups = [...h.translator.messageGroups.values()];
  assert.equal(groups.length, 3);
  assert.equal(groups[0].messages.length, 30);
  assert.equal(groups[1].messages[0].textContent, 'Another author');
  assert.equal(groups[2].messages.length, 1);
  await h.translator.addGroupedFlagIcons(h.messages);
  assert.equal(h.translator.messageGroups.size, 3);
  assert.equal(h.translator.messageGroups.get(h.rows[0]), groups[0]);
});

test('a group translates separate messages in order and toggles all originals without another request', async () => {
  const h = groupedDiscord([['One', true], ['Two', false], ['Other author', true]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  await h.translator.translateMessageGroup(group);
  assert.deepEqual(h.calls, ['One', 'Two']);
  assert.equal(h.translator.messageTranslations.size, 2);
  assert.equal(group.icon.getAttribute('data-translation-state'), 'done');
  for (const element of group.messages) {
    const state = h.translator.messageTranslations.get(element.id);
    assert.equal(state.translatedElement.textContent, `Translated: ${element.textContent}`);
    assert.equal(state.icon, group.icon);
    assert.equal(element.style.getPropertyValue('display'), 'none');
  }
  await h.translator.translateMessageGroup(group);
  for (const element of group.messages) assert.equal(element.style.getPropertyValue('display'), '');
  await h.translator.translateMessageGroup(group);
  assert.deepEqual(h.calls, ['One', 'Two']);
  assert.equal(h.translator.messageTranslations.has(h.messages[2].id), false);
});

test('new messages join the existing control and only missing translations are requested', async () => {
  const h = groupedDiscord([['One', true]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  await h.translator.translateMessageGroup(group);
  h.add('Two');
  await h.translator.addGroupedFlagIcons(h.messages);
  assert.equal(h.translator.messageGroups.size, 1);
  assert.equal(group.icon.getAttribute('data-translation-state'), 'idle');
  await h.translator.translateMessageGroup(group);
  assert.deepEqual(h.calls, ['One', 'Two']);
  assert.equal(group.icon.getAttribute('data-translation-state'), 'done');
});

test('group progress stays loading and toggling during translation applies to subsequent messages', async () => {
  const h = groupedDiscord([['One', true], ['Two', false]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  let finish;
  h.translator.translateText = (text, callback) => {
    h.calls.push(text);
    if (text === 'Two') return Promise.resolve('Dva');
    assert.equal(callback, undefined);
    return new Promise(resolve => { finish = resolve; });
  };
  const pending = h.translator.translateMessageGroup(group);
  assert.equal(h.translator.messageTranslations.size, 0);
  assert.equal(h.messages[0].style.getPropertyValue('display'), '');
  assert.equal(group.icon.getAttribute('data-translation-state'), 'loading');
  await h.translator.translateMessageGroup(group);
  assert.deepEqual(h.calls, ['One']);
  finish('Jedna');
  await pending;
  assert.deepEqual(h.calls, ['One', 'Two']);
  for (const state of h.translator.messageTranslations.values()) {
    assert.equal(state.showingTranslation, false);
    assert.equal(state.translatedElement.hidden, true);
  }
  assert.equal(group.icon.getAttribute('data-translation-state'), 'done');
});

test('a failed group message can be retried without removing the icon or retranslating successful messages', async () => {
  const h = groupedDiscord([['One', true], ['Two', false], ['Three', false]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  let fail = true;
  h.translator.translateText = async (text, progress) => {
    h.calls.push(text);
    if (text === 'Two' && fail) throw new Error('Offline');
    return `Translated: ${text}`;
  };
  await h.translator.translateMessageGroup(group);
  assert.equal(group.container.isConnected, true);
  assert.equal(group.icon.getAttribute('data-translation-state'), 'error');
  assert.equal(h.messages[1].style.getPropertyValue('display'), '');
  fail = false;
  await h.translator.translateMessageGroup(group);
  assert.deepEqual(h.calls, ['One', 'Two', 'Three', 'Two']);
  assert.equal(group.icon.getAttribute('data-translation-state'), 'done');
});

test('a channel change stops a group queue and discards the pending result', async () => {
  const h = groupedDiscord([['One', true], ['Two', false]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  let finish;
  h.translator.translateText = text => {
    h.calls.push(text);
    return new Promise(resolve => { finish = resolve; });
  };
  const pending = h.translator.translateMessageGroup(group);
  h.translator.stateRevision++;
  h.translator.cleanupTranslations();
  finish('Stale');
  await pending;
  assert.deepEqual(h.calls, ['One']);
  assert.equal(h.translator.messageTranslations.size, 0);
  assert.equal(h.translator.translationCache.size, 0);
});

test('scrolling moves the one group icon to a visible message and preserves its translations', async () => {
  const h = groupedDiscord([['One', true], ['Two', false]]);
  h.messages[0].visible = false;
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  assert.equal(group.container.parentElement, h.rows[1]);
  await h.translator.translateMessageGroup(group);
  await h.translator.translateMessageGroup(group);
  h.messages[0].visible = true;
  h.messages[1].visible = false;
  await h.translator.addGroupedFlagIcons(h.messages);
  assert.equal(group.container.parentElement, h.rows[0]);
  assert.equal(h.translator.messageGroups.size, 1);
  assert.equal(h.translator.messageTranslations.size, 2);
  for (const state of h.translator.messageTranslations.values()) assert.equal(state.showingTranslation, false);
});

test('editing a message while its group request is running discards the stale result', async () => {
  const h = groupedDiscord([['One', true], ['Two', false]]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  let finish;
  h.translator.translateText = text => text === 'Two' ? Promise.resolve('Dva') :
    new Promise(resolve => { finish = resolve; });
  const pending = h.translator.translateMessageGroup(group);
  h.messages[0].textContent = 'Edited';
  finish('Old text');
  await pending;
  assert.equal(h.translator.messageTranslations.has(h.messages[0].id), false);
  assert.equal(h.translator.translationCache.has('One'), false);
  assert.equal(h.translator.messageTranslations.get(h.messages[1].id).translation, 'Dva');
});

function autoTranslateDiscord(specs, toolbar = null) {
  const { context } = load([]);
  const rows = [], messages = [], calls = [];
  const list = fakeElement();
  const translator = Object.create(context.Translator.prototype);
  let currentPath = '/channels/1/100';
  context.window = { location: { get pathname() { return currentPath; } } };
  context.document = {
    createElement: tag => {
      const el = fakeElement(tag.toUpperCase());
      el.listeners = {};
      el.addEventListener = (type, fn) => { el.listeners[type] = fn; };
      return el;
    },
    querySelector: selector => {
      if (selector.includes('toolbar_')) return toolbar;
      return null;
    },
    querySelectorAll: selector => {
      if (selector === '[id^="chat-messages-"]') return rows;
      if (selector.includes('markup')) return messages;
      return [];
    }
  };
  function add(text, header = false, opts = {}) {
    const row = fakeElement();
    const numId = opts.numId ?? (rows.length + 1) * 10;
    const authorName = opts.author || null;
    const authorId = opts.authorId || null;
    row.id = `chat-messages-100-${numId}`;
    row.querySelector = selector => {
      if (selector.includes('message-username-') && authorName) {
        return { textContent: authorName, closest: () => null };
      }
      if (selector.includes('avatar_') && authorId) {
        return { getAttribute: attr => attr === 'src' ? `https://cdn.discordapp.com/avatars/${authorId}/abc.png` : null, closest: () => null };
      }
      if (header && (selector.includes('groupStart') || selector.includes('message-username-'))) {
        return authorName ? { textContent: authorName, closest: () => null } : {};
      }
      return null;
    };
    if (opts.prepend) {
      list.insertBefore(row, list.children[0] || null);
      rows.unshift(row);
    } else {
      list.insertBefore(row);
      rows.push(row);
    }
    if (text !== null) {
      const element = fakeElement();
      element.id = `message-content-${numId}`;
      element.textContent = text;
      element.closest = () => row;
      row.insertBefore(element);
      if (opts.prepend) {
        messages.unshift(element);
      } else {
        messages.push(element);
      }
      return element;
    }
  }
  for (const [text, header, opts] of specs) add(text, header, opts);
  Object.assign(translator, {
    supportsAutoTranslate: true,
    isActive: true, stateRevision: 0, context: { isInvalid: false },
    currentChannelId: '100',
    autoTranslateChannel: false,
    autoTranslateChannelBaseline: null,
    autoTranslateChannels: new Set(),
    autoTranslateAuthors: new Map(),
    autoTranslatedIds: new Set(),
    channelAutoToggle: null,
    messageGroups: new Map(), messageTranslations: new Map(),
    translationCache: new Map(), processedMessages: new Set(),
    TRANSLATION_CLASS: 'discord-translator-translation',
    FLAG_CONTAINER_CLASS: 'discord-translator-flag-container',
    FLAG_ICON_CLASS: 'discord-translator-flag-icon',
    CHANNEL_TOGGLE_CLASS: 'discord-translator-channel-auto-toggle',
    getMessageId: element => element.id,
    shouldSkipMessage: () => false, isMessageBeingEdited: () => false,
    isElementVisible: element => element.visible !== false,
    extractCleanText: element => element.textContent,
    createFlagIcon(element) {
      const container = fakeElement();
      container.firstElementChild = fakeElement('BUTTON');
      element.parentElement.insertBefore(container);
      return container;
    },
    translateText: async text => { calls.push(text); return `Translated: ${text}`; }
  });
  return {
    translator, context, rows, messages, calls, add, toolbar,
    setChannel: id => { currentPath = `/channels/1/${id}`; }
  };
}

const flushMicrotasks = () => new Promise(resolve => setImmediate(resolve));

test('double-click auto-translate tracks author, translates clicked group, skips older history, and toggles off', async () => {
  const h = autoTranslateDiscord([
    ['Alice old', true, { author: 'Alice', authorId: '111', numId: 100 }],
    ['Bob old', true, { author: 'Bob', authorId: '222', numId: 200 }],
    ['Alice clicked', true, { author: 'Alice', authorId: '111', numId: 300 }]
  ]);
  await h.translator.addGroupedFlagIcons(h.messages);
  const aliceOldGroup = h.translator.messageGroups.get(h.rows[0]);
  const bobOldGroup = h.translator.messageGroups.get(h.rows[1]);
  const aliceClickedGroup = h.translator.messageGroups.get(h.rows[2]);

  await h.translator.toggleAuthorAutoTranslate(aliceClickedGroup);
  assert.equal(h.translator.autoTranslateAuthors.has('user:111'), true);
  assert.deepEqual(h.calls, ['Alice clicked']);
  assert.equal(aliceOldGroup.icon.classList.contains('auto-translate-active'), true);
  assert.equal(aliceOldGroup.container.classList.contains('auto-translate-active'), true);
  assert.equal(aliceClickedGroup.icon.classList.contains('auto-translate-active'), true);
  assert.equal(bobOldGroup.icon.classList.contains('auto-translate-active'), false);
  assert.match(aliceOldGroup.icon.title, /Auto-translating Alice/);
  assert.match(bobOldGroup.icon.title, /Double-click to auto-translate Bob/);

  // Older message from Alice (lower ID than baseline) loaded on scroll must not translate.
  h.add('Alice history', true, { author: 'Alice', authorId: '111', numId: 50, prepend: true });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['Alice clicked']);

  // New message from Bob must not translate; new messages from Alice (same & new group) must translate.
  h.add('Bob new', true, { author: 'Bob', authorId: '222', numId: 400 });
  h.add('Alice continuation', false, { numId: 350 });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['Alice clicked']);

  h.add('Alice new group', true, { author: 'Alice', authorId: '111', numId: 500 });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['Alice clicked', 'Alice new group']);

  // Double-clicking again turns off auto-translate for Alice.
  await h.translator.toggleAuthorAutoTranslate(aliceClickedGroup);
  assert.equal(h.translator.autoTranslateAuthors.has('user:111'), false);
  assert.equal(aliceOldGroup.icon.classList.contains('auto-translate-active'), false);
  h.add('Alice after off', true, { author: 'Alice', authorId: '111', numId: 600 });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['Alice clicked', 'Alice new group']);
});

test('channel Auto toggle injects once, ignores existing/older messages, queues new ones in-flight, and toggles off', async () => {
  const toolbar = fakeElement();
  const h = autoTranslateDiscord([
    ['Existing Alice', true, { author: 'Alice', authorId: '111', numId: 100 }],
    ['Existing Bob', true, { author: 'Bob', authorId: '222', numId: 200 }]
  ], toolbar);

  h.translator.ensureChannelAutoToggle();
  h.translator.ensureChannelAutoToggle();
  assert.equal(toolbar.children.length, 1);
  const toggle = toolbar.children[0];
  assert.equal(toggle.className, 'discord-translator-channel-auto-toggle');
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');

  // Turn ON via click handler.
  toggle.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(h.translator.autoTranslateChannel, true);
  assert.equal(toggle.classList.contains('active'), true);
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, []);

  // Older history loaded on scroll is ignored.
  h.add('Older message', true, { author: 'Carol', authorId: '333', numId: 50, prepend: true });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, []);

  // New message starts translating; another message arriving in the same group while running gets queued.
  let finishFirst;
  h.translator.translateText = text => {
    h.calls.push(text);
    if (text === 'New 1') return new Promise(resolve => { finishFirst = resolve; });
    return Promise.resolve(`Translated: ${text}`);
  };
  h.add('New 1', true, { author: 'Carol', authorId: '333', numId: 300 });
  await h.translator.addGroupedFlagIcons(h.messages);
  assert.deepEqual(h.calls, ['New 1']);

  h.add('New 2', false, { numId: 301 });
  await h.translator.addGroupedFlagIcons(h.messages);
  finishFirst('Translated: New 1');
  await flushMicrotasks();
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['New 1', 'New 2']);

  // Turn OFF via click handler.
  toggle.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(h.translator.autoTranslateChannel, false);
  assert.equal(toggle.classList.contains('active'), false);
  h.add('After off', true, { author: 'Dave', authorId: '444', numId: 400 });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['New 1', 'New 2']);
});

test('channel change restores per-channel Auto and keeps persisted authors with fresh baselines', async () => {
  const toolbar = fakeElement();
  const h = autoTranslateDiscord([
    ['Alice msg', true, { author: 'Alice', authorId: '111', numId: 100 }]
  ], toolbar);
  h.translator.ensureChannelAutoToggle();
  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);

  h.translator.toggleChannelAutoTranslate();
  await h.translator.toggleAuthorAutoTranslate(group);
  assert.equal(h.translator.autoTranslateChannel, true);
  assert.equal(h.translator.autoTranslateChannels.has('100'), true);
  assert.equal(h.translator.autoTranslateAuthors.size, 1);
  assert.deepEqual(h.calls, ['Alice msg']);

  // Switching to channel 200 turns channel Auto off (not enabled for 200) and clears Alice's baseline.
  h.setChannel('200');
  assert.equal(h.translator.checkChannelChange(), true);
  assert.equal(h.translator.autoTranslateChannel, false);
  assert.equal(h.translator.channelAutoToggle, null);
  assert.equal(h.translator.autoTranslateAuthors.has('user:111'), true);
  assert.equal(h.translator.autoTranslateAuthors.get('user:111').seenIds, null);

  // In channel 200, Alice's existing message is not translated, only new ones are.
  h.messages.length = 0;
  h.rows.length = 0;
  h.add('Alice existing in ch2', true, { author: 'Alice', authorId: '111', numId: 500 });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['Alice msg']);
  assert.equal(h.translator.autoTranslateAuthors.get('user:111').maxNumericId, 500n);

  h.add('Alice new in ch2', true, { author: 'Alice', authorId: '111', numId: 501 });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['Alice msg', 'Alice new in ch2']);

  // Returning to channel 100 automatically restores channel Auto with a fresh baseline.
  h.setChannel('100');
  assert.equal(h.translator.checkChannelChange(), true);
  assert.equal(h.translator.autoTranslateChannel, true);
  assert.equal(h.translator.autoTranslateChannelBaseline, null);
  h.messages.length = 0;
  h.rows.length = 0;
  h.add('Bob existing in ch1', true, { author: 'Bob', authorId: '222', numId: 600 });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['Alice msg', 'Alice new in ch2']);
  assert.equal(h.translator.autoTranslateChannelBaseline.maxNumericId, 600n);

  h.add('Bob new in ch1', true, { author: 'Bob', authorId: '222', numId: 601 });
  await h.translator.addGroupedFlagIcons(h.messages);
  await flushMicrotasks();
  assert.deepEqual(h.calls, ['Alice msg', 'Alice new in ch2', 'Bob new in ch1']);

  // Disabling translator pauses active translation while preserving persisted channels and authors.
  h.translator.stopProcessing = () => {};
  h.translator.setActive(false);
  assert.equal(h.translator.autoTranslateChannel, false);
  assert.equal(h.translator.autoTranslateChannels.has('100'), true);
  assert.equal(h.translator.autoTranslateAuthors.has('user:111'), true);
  assert.equal(h.translator.autoTranslateAuthors.get('user:111').seenIds, null);
});

test('persisted per-channel Auto toggle survives Discord reload via storage.local', async () => {
  const stored = {};
  const toolbar = fakeElement();
  const h = autoTranslateDiscord([
    ['Existing msg', true, { author: 'Bob', authorId: '222', numId: 100 }]
  ], toolbar);
  Object.assign(h.context[apiNamespace], {
    runtime: { id: 'test' },
    storage: {
      local: {
        get: async keys => {
          const result = {};
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            if (key in stored) result[key] = stored[key];
          }
          return result;
        },
        set: async values => { Object.assign(stored, values); }
      }
    }
  });

  h.translator.ensureChannelAutoToggle();
  h.translator.toggleChannelAutoTranslate();
  await flushMicrotasks();
  assert.deepEqual([...stored.discordAutoTranslateChannels], ['100']);

  // Simulate reload on channel 100 with a fresh translator instance sharing the same storage.
  const reloaded = autoTranslateDiscord([
    ['Existing after reload', true, { author: 'Bob', authorId: '222', numId: 200 }]
  ], fakeElement());
  reloaded.translator.currentChannelId = null;
  reloaded.context.document.hidden = false;
  Object.assign(reloaded.context[apiNamespace], h.context[apiNamespace]);

  await reloaded.translator.checkState();
  assert.equal(reloaded.translator.autoTranslateChannels.has('100'), true);

  await reloaded.translator.processMessageBatch();
  await flushMicrotasks();
  assert.equal(reloaded.translator.autoTranslateChannel, true);
  assert.equal(reloaded.translator.channelAutoToggle.classList.contains('active'), true);
  assert.deepEqual(reloaded.calls, []);

  reloaded.add('New after reload', true, { author: 'Bob', authorId: '222', numId: 201 });
  await reloaded.translator.processMessageBatch();
  await flushMicrotasks();
  assert.deepEqual(reloaded.calls, ['New after reload']);

  // Switching to channel 200 keeps Auto OFF there.
  reloaded.setChannel('200');
  await reloaded.translator.processMessageBatch();
  assert.equal(reloaded.translator.autoTranslateChannel, false);
  assert.equal(reloaded.translator.channelAutoToggle.classList.contains('active'), false);

  // Returning to channel 100 and toggling OFF removes it from storage.
  reloaded.setChannel('100');
  await reloaded.translator.processMessageBatch();
  assert.equal(reloaded.translator.autoTranslateChannel, true);
  reloaded.translator.toggleChannelAutoTranslate();
  await flushMicrotasks();
  assert.deepEqual([...stored.discordAutoTranslateChannels], []);
});

test('persisted auto-translate authors survive Discord reload via storage.local', async () => {
  const stored = {};
  const toolbar = fakeElement();
  const h = autoTranslateDiscord([
    ['Alice first', true, { author: 'Alice', authorId: '111', numId: 100 }]
  ], toolbar);
  Object.assign(h.context[apiNamespace], {
    runtime: { id: 'test' },
    storage: {
      local: {
        get: async keys => {
          const result = {};
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            if (key in stored) result[key] = stored[key];
          }
          return result;
        },
        set: async values => { Object.assign(stored, values); }
      }
    }
  });

  await h.translator.addGroupedFlagIcons(h.messages);
  const group = h.translator.messageGroups.get(h.rows[0]);
  await h.translator.toggleAuthorAutoTranslate(group);
  await flushMicrotasks();
  assert.deepEqual({ ...stored.discordAutoTranslateAuthors }, { 'user:111': 'Alice' });

  // Simulate reload with a fresh translator instance sharing the same storage.
  const reloaded = autoTranslateDiscord([
    ['Alice existing', true, { author: 'Alice', authorId: '111', numId: 200 }]
  ]);
  Object.assign(reloaded.context[apiNamespace], h.context[apiNamespace]);
  await reloaded.translator.checkState();
  assert.equal(reloaded.translator.autoTranslateAuthors.has('user:111'), true);

  await reloaded.translator.addGroupedFlagIcons(reloaded.messages);
  await flushMicrotasks();
  assert.deepEqual(reloaded.calls, []);
  const reloadedGroup = reloaded.translator.messageGroups.get(reloaded.rows[0]);
  assert.equal(reloadedGroup.icon.classList.contains('auto-translate-active'), true);

  reloaded.add('Alice after reload', true, { author: 'Alice', authorId: '111', numId: 201 });
  await reloaded.translator.addGroupedFlagIcons(reloaded.messages);
  await flushMicrotasks();
  assert.deepEqual(reloaded.calls, ['Alice after reload']);

  // Toggling off removes Alice from storage.
  await reloaded.translator.toggleAuthorAutoTranslate(reloadedGroup);
  await flushMicrotasks();
  assert.deepEqual({ ...stored.discordAutoTranslateAuthors }, {});
});

test('hovering the translation icon shows a floating original bubble without layout shift', () => {
  const { context } = load([]);
  const timers = new Map();
  let nextTimerId = 1;
  context.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms });
    return id;
  };
  context.clearTimeout = id => { timers.delete(id); };

  const makeEventEl = tag => {
    const el = fakeElement(tag);
    el.listeners = new Map();
    el.children = [];
    el.appendChild = child => {
      el.children.push(child);
      child.parentElement = el;
      child.isConnected = true;
      return child;
    };
    el.remove = () => {
      if (el.parentElement) {
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
      }
      el.parentElement = null;
      el.isConnected = false;
    };
    el.addEventListener = (type, fn) => {
      if (!el.listeners.has(type)) el.listeners.set(type, new Set());
      el.listeners.get(type).add(fn);
    };
    el.removeEventListener = (type, fn) => {
      el.listeners.get(type)?.delete(fn);
    };
    el.emit = (type, event = {}) => {
      for (const fn of [...(el.listeners.get(type) || [])]) fn(event);
    };
    el.cloneNode = () => {
      const cloned = makeEventEl(el.tagName);
      cloned.textContent = el.textContent;
      cloned.id = el.id;
      return cloned;
    };
    el.removeAttribute = name => {
      if (name === 'id') el.id = '';
      el.attrs?.delete?.(name);
    };
    return el;
  };

  const body = makeEventEl('BODY');
  context.window = { innerWidth: 1200, innerHeight: 800 };
  context.document = {
    body,
    documentElement: { clientWidth: 1200, clientHeight: 800 },
    createElement: tag => makeEventEl(tag.toUpperCase()),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };

  const translator = Object.create(context.Translator.prototype);
  Object.assign(translator, {
    isActive: true,
    context: { isInvalid: false },
    messageTranslations: new Map(),
    messageGroups: new Map(),
    TRANSLATION_CLASS: 'discord-translator-translation',
    FLAG_CONTAINER_CLASS: 'discord-translator-flag-container',
    FLAG_ICON_CLASS: 'discord-translator-flag-icon',
    ORIGINAL_TOOLTIP_CLASS: 'discord-translator-original-tooltip',
    activeOriginalBubble: null,
    activeOriginalBubbleIcon: null,
    bubbleHideTimer: null,
    onBubbleScroll: null,
    getMessageId: el => el.id,
    isMessageBeingEdited: () => false,
    setFlagStatus() {}
  });

  const row = makeEventEl('DIV');
  const original = makeEventEl('DIV');
  original.id = 'msg-1';
  original.textContent = 'Original line 1\nOriginal line 2';
  row.appendChild(original);

  const container = translator.createFlagElement(original, 'msg-1');
  const icon = container.children[0];
  icon.closest = () => container;
  icon.getBoundingClientRect = () => ({ left: 900, top: 200, right: 924, bottom: 224 });

  // Untranslated icon hover does not create a bubble.
  icon.emit('mouseenter');
  assert.equal(body.children.length, 0);

  // Display translation and hover icon -> bubble mounts in document.body without altering message visibility.
  translator.displaySingleTranslation(original, 'Překlad řádek 1\nPřeklad řádek 2', 'msg-1', icon);
  const state = translator.messageTranslations.get('msg-1');
  icon.emit('mouseenter');
  assert.equal(body.children.length, 1);
  const bubble = body.children[0];
  assert.equal(bubble.className, 'discord-translator-original-tooltip');
  assert.equal(original.style.getPropertyValue('display'), 'none');
  assert.equal(state.translatedElement.hidden, false);
  const clonedOriginal = bubble.children[0].children[0];
  assert.equal(clonedOriginal.id, '');
  assert.equal(clonedOriginal.textContent, 'Original line 1\nOriginal line 2');
  assert.equal(clonedOriginal.style.getPropertyValue('display'), '');

  // Leaving icon schedules hide timer; entering bubble cancels it and keeps bubble open.
  icon.emit('mouseleave');
  assert.equal(timers.size, 1);
  bubble.emit('mouseenter');
  assert.equal(timers.size, 0);
  assert.equal(body.children.length, 1);

  // Leaving bubble and letting timer fire removes the bubble.
  bubble.emit('mouseleave');
  assert.equal(timers.size, 1);
  const pending = [...timers.values()][0];
  timers.clear();
  pending.fn();
  assert.equal(body.children.length, 0);

  // Re-open and verify toggling to originals closes the bubble immediately.
  icon.emit('mouseenter');
  assert.equal(body.children.length, 1);
  translator.setTranslationVisible(state, false);
  assert.equal(body.children.length, 0);
  assert.equal(translator.activeOriginalBubble, null);

  // Re-show translation, open bubble, and verify cleanupTranslations removes it.
  translator.setTranslationVisible(state, true);
  icon.emit('mouseenter');
  assert.equal(body.children.length, 1);
  translator.cleanupTranslations();
  assert.equal(body.children.length, 0);
  assert.equal(translator.activeOriginalBubble, null);
});

test('extractCleanText and filterFormattedText remove Discord DOM chrome and technical formatting', () => {
  const { context } = load([]);
  const translator = Object.create(context.Translator.prototype);

  // DOM node stripping.
  const usedSelectors = [];
  const fakeClone = {
    textContent: 'Hello world',
    querySelectorAll(selector) {
      usedSelectors.push(selector);
      if (selector.includes('emojiContainer')) return [];
      return [{ remove() { fakeClone.removed = (fakeClone.removed || 0) + 1; } }];
    }
  };
  const el = { cloneNode: () => fakeClone };
  assert.equal(translator.extractCleanText(el), 'Hello world');
  assert.equal(fakeClone.removed, 2);
  const allSelectors = usedSelectors.join(' ');
  for (const token of ['codeContainer', 'codeBlock', 'mention', 'timestamp_', 'edited_', 'time', 'svg', 'emojiContainer']) {
    assert.ok(allSelectors.includes(token), `Missing selector token: ${token}`);
  }

  // Raw text filtering.
  const mixed = [
    'Hello from Czechia!',
    '```js',
    'const x = 1;',
    '```',
    'Check `npm test` and https://example.com/a/b www.example.org',
    'Ping <@123456> in <#789012> at <t:1700000000:R> <:smile:999>',
    '{',
    '  "status": "ok",',
    '}',
    '[2027-01-02T12:00:00Z] [INFO] Started server',
    '    at Object.<anonymous> (/home/user/app.js:12:3)',
    '$ git status',
    '/usr/local/bin/node',
    '| --- | --- |',
    'All good now.'
  ].join('\n');
  assert.equal(
    translator.filterFormattedText(mixed),
    'Hello from Czechia!\nCheck   and  \nPing  in  at  \nAll good now.'
  );

  // Only formatted/technical/numeric/symbol content returns empty string.
  assert.equal(translator.filterFormattedText('https://example.com ```const a = 1;```'), '');
  assert.equal(translator.filterFormattedText('12345 67890 !@#'), '');
  assert.equal(translator.filterFormattedText('<@12345> <:wave:67890>'), '');
  assert.equal(translator.filterFormattedText('{\n  "key": "value"\n}'), '');
});

test('Unicode and Discord DOM emojis are preserved in place while only text is translated', async () => {
  const { context } = load([]);
  const makeNode = (tag, text = '') => {
    const el = fakeElement(tag);
    el.textContent = text;
    el.childNodes = [];
    el.appendChild = child => { el.childNodes.push(child); return child; };
    el.replaceChildren = () => { el.childNodes = []; };
    el.cloneNode = () => makeNode(tag, el.textContent);
    el.querySelectorAll = () => [];
    return el;
  };
  context.document = {
    createElement: tag => makeNode(tag.toUpperCase()),
    createTextNode: text => ({ nodeType: 3, textContent: text })
  };
  const renderText = node => node.childNodes.map(c =>
    c.nodeType === 3 ? c.textContent : (c.alt || `[${c.tagName}]`)
  ).join('');

  const translator = Object.create(context.Translator.prototype);
  const sent = [];
  Object.assign(translator, {
    isActive: true, stateRevision: 0, context: { isInvalid: false },
    messageTranslations: new Map(), translationCache: new Map(),
    TRANSLATION_CLASS: 'discord-translator-translation',
    FLAG_CONTAINER_CLASS: 'discord-translator-flag-container',
    isMessageBeingEdited: () => false,
    setFlagStatus() {},
    translateText: async text => {
      sent.push(text);
      return 'Miluji ⟦1⟧ moc';
    }
  });

  // Leading, inline, and trailing Unicode emojis.
  const parent = makeNode('DIV');
  const msg = makeNode('DIV', '👍 I love 🍕 so much 🔥');
  parent.insertBefore(msg);
  const flag = makeNode('BUTTON');
  await translator.translateSingleMessage(msg, 'emoji-1', flag);
  assert.deepEqual(sent, ['I love ⟦1⟧ so much']);
  assert.equal(renderText(translator.messageTranslations.get('emoji-1').translatedElement), '👍 Miluji 🍕 moc 🔥');

  // Emoji-only message produces empty text and is not sent to the API.
  const emojiOnly = makeNode('DIV', '😂🔥');
  assert.equal(translator.extractCleanText(emojiOnly), '');

  // Fallback when translator drops an inline emoji marker.
  translator.translateText = async () => 'Miluji moc';
  const msg2 = makeNode('DIV', 'I love 🍕 so much');
  parent.insertBefore(msg2);
  await translator.translateSingleMessage(msg2, 'emoji-2', flag);
  assert.equal(renderText(translator.messageTranslations.get('emoji-2').translatedElement), 'Miluji moc 🍕');

  // Discord DOM emoji nodes (img.emoji) are cloned and preserved in place.
  const makeDomEmoji = alt => {
    const node = {
      alt,
      tagName: 'IMG',
      parentElement: null,
      cloneNode() { return makeDomEmoji(alt); }
    };
    return node;
  };
  const domEmoji = makeDomEmoji(':party:');
  const domMsgClone = {
    textContent: 'Hello world',
    querySelectorAll(selector) {
      if (selector.includes('emojiContainer')) return [domEmoji];
      return [];
    }
  };
  domEmoji.replaceWith = token => { domMsgClone.textContent = `${token} Hello world`; };
  const domMsg = {
    isConnected: true,
    parentElement: parent,
    tagName: 'DIV',
    className: 'markup',
    style: { cssText: '', getPropertyValue: () => '', getPropertyPriority: () => '', setProperty() {}, removeProperty() {} },
    textContent: ':party: Hello world',
    cloneNode: () => domMsgClone
  };
  sent.length = 0;
  translator.translateText = async text => { sent.push(text); return 'Ahoj světe'; };
  await translator.translateSingleMessage(domMsg, 'emoji-dom', flag);
  assert.deepEqual(sent, ['Hello world']);
  assert.equal(renderText(translator.messageTranslations.get('emoji-dom').translatedElement), ':party: Ahoj světe');
});

test('inline code and code blocks are preserved intact without being translated', async () => {
  const { context } = load([]);
  const makeNode = (tag, text = '') => {
    const el = fakeElement(tag);
    el.textContent = text;
    el.childNodes = [];
    el.appendChild = child => { el.childNodes.push(child); return child; };
    el.replaceChildren = () => { el.childNodes = []; };
    el.cloneNode = () => makeNode(tag, el.textContent);
    el.querySelectorAll = () => [];
    return el;
  };
  context.document = {
    createElement: tag => makeNode(tag.toUpperCase()),
    createTextNode: text => ({ nodeType: 3, textContent: text })
  };
  const renderText = node => node.childNodes.map(c =>
    c.nodeType === 3 ? c.textContent : `<code>${c.textContent}</code>`
  ).join('');

  const translator = Object.create(context.Translator.prototype);
  const sent = [];
  Object.assign(translator, {
    isActive: true, stateRevision: 0, context: { isInvalid: false },
    messageTranslations: new Map(), translationCache: new Map(),
    TRANSLATION_CLASS: 'discord-translator-translation',
    FLAG_CONTAINER_CLASS: 'discord-translator-flag-container',
    isMessageBeingEdited: () => false,
    setFlagStatus() {},
    translateText: async text => {
      sent.push(text);
      return 'No, zdá se, že ano, stačí zkopírovat sekci ⟦0⟧ z ⟦1⟧ do ⟦2⟧ a je to.';
    }
  });

  const codeTexts = ['[clender]', '~/.local/state/noctalia/settings.toml', '~/.local/state/pollen/pollen.toml'];
  const codeNodes = codeTexts.map(t => {
    const node = makeNode('CODE', t);
    node.replaceWith = token => {
      clone.textContent = clone.textContent.replace(t, token);
    };
    return node;
  });
  const clone = {
    textContent: `nvm, apparently it is, just copy the ${codeTexts[0]} section from ${codeTexts[1]} to ${codeTexts[2]} and voila.`,
    querySelectorAll(selector) {
      if (selector.includes('codeContainer')) return codeNodes;
      return [];
    }
  };
  const parent = makeNode('DIV');
  const msg = {
    isConnected: true,
    parentElement: parent,
    tagName: 'DIV',
    className: 'markup',
    style: { cssText: '', getPropertyValue: () => '', getPropertyPriority: () => '', setProperty() {}, removeProperty() {} },
    textContent: clone.textContent,
    cloneNode: () => clone
  };
  const flag = makeNode('BUTTON');
  await translator.translateSingleMessage(msg, 'code-inline', flag);
  assert.deepEqual(sent, ['nvm, apparently it is, just copy the ⟦0⟧ section from ⟦1⟧ to ⟦2⟧ and voila.']);
  assert.equal(
    renderText(translator.messageTranslations.get('code-inline').translatedElement),
    'No, zdá se, že ano, stačí zkopírovat sekci <code>[clender]</code> z <code>~/.local/state/noctalia/settings.toml</code> do <code>~/.local/state/pollen/pollen.toml</code> a je to.'
  );

  // Code-only message (no surrounding prose) produces empty text and is skipped.
  const onlyCodeClone = {
    textContent: 'const x = 1;',
    querySelectorAll(selector) {
      if (selector.includes('codeContainer')) {
        const pre = makeNode('PRE', 'const x = 1;');
        pre.replaceWith = token => { onlyCodeClone.textContent = token; };
        return [pre];
      }
      return [];
    }
  };
  assert.equal(translator.extractCleanText({ cloneNode: () => onlyCodeClone }), '');
});

test('getCurrentChannelId handles guild/DM URLs and switching channels preserves Auto toggle and icons', async () => {
  const header = fakeElement('SECTION');
  const toolbar = fakeElement('DIV');
  header.insertBefore(toolbar);
  const h = autoTranslateDiscord([
    ['Hello in guild', true, { author: 'Alice', authorId: '111', numId: 100 }]
  ], toolbar);
  h.context.document.hidden = false;

  // Guild and DM URL detection.
  h.setChannel('200');
  assert.equal(h.translator.getCurrentChannelId(), '200');
  h.context.window = { location: { pathname: '/channels/@me/300' } };
  assert.equal(h.translator.getCurrentChannelId(), '300');

  // Auto toggle is inserted as sibling before toolbar inside header (outside React toolbar children).
  await h.translator.processMessageBatch();
  assert.equal(h.translator.channelAutoToggle.parentElement, header);
  assert.equal(header.children[0], h.translator.channelAutoToggle);
  assert.equal(header.children[1], toolbar);
  assert.equal(toolbar.children.length, 0);

  // Subsequent scan in same channel does not trigger channel change reset.
  assert.equal(h.translator.checkChannelChange(), false);

  // Switching to a new channel cleanly re-injects both Auto toggle and message icons.
  h.context.window = { location: { pathname: '/channels/1/400' } };
  await h.translator.processMessageBatch();
  assert.equal(h.translator.currentChannelId, '400');
  assert.equal(h.translator.channelAutoToggle.parentElement, header);
  assert.equal(h.translator.messageGroups.size, 1);
});

test('ElementTranslator disables auto-translate and keeps channel toolbar untouched', () => {
  const { context } = load([]);
  let queried = false;
  context.document = {
    getElementById: () => ({}),
    head: { appendChild() {} },
    querySelector: () => { queried = true; return fakeElement(); }
  };
  const translator = new context.ElementTranslator({ isInvalid: false, onInvalidated() {} });
  assert.equal(translator.supportsAutoTranslate, false);
  translator.ensureChannelAutoToggle();
  assert.equal(queried, false);
  assert.equal(translator.channelAutoToggle, null);
});
