/*
 * Gemini chat panel verification harness.
 *
 * Runs the real frontend files (api.js, format.js, chat.js) in Node against a
 * real StockPulse server on a scratch data directory. The AI is replaced by a
 * mocked /api/ai/chat response, so no Gemini request is made and no key is
 * needed.
 *
 * The DOM is a small shim that understands exactly the elements chat.js
 * touches, so a missing id or a wrong property fails an assertion rather than
 * being papered over.
 *
 * Usage: node tools/check/chat24.js <repoRoot> <baseUrl>
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = process.argv[2];
const BASE = process.argv[3];

/* ------------------------------------------------------------ request log */

const requests = [];
const realFetch = globalThis.fetch;

/**
 * Every request the panel makes, captured.
 *
 * /api/ai/chat is answered from `state.nextResponse` instead of reaching the
 * server, so the harness controls exactly what Java would have said. Every
 * other request goes to the real scratch server.
 */
const state = {
  nextResponse: null,
  chatCalls: 0
};

function loggedFetch(url, options) {
  const method = (options && options.method) || 'GET';
  const body = (options && options.body) || '';
  const entry = { method: method, url: String(url), body: body };
  requests.push(entry);

  if (String(url).indexOf('/api/ai/chat') >= 0) {
    state.chatCalls += 1;
    if (state.nextResponse === null) {
      return Promise.resolve(new Response(
        JSON.stringify({ ok: false, error: { code: 'NoMock', message: 'no mock set' } }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }));
    }
    const mock = state.nextResponse;
    if (mock.transportFailure) {
      return Promise.reject(new TypeError('fetch failed'));
    }
    return Promise.resolve(new Response(JSON.stringify(mock.body), {
      status: mock.status || 200,
      headers: { 'Content-Type': 'application/json' }
    }));
  }
  return realFetch(String(url).startsWith('http') ? String(url) : BASE + url, options);
}

/** The form fields of the last chat request, decoded. */
function lastChatFields() {
  for (let i = requests.length - 1; i >= 0; i--) {
    if (requests[i].url.indexOf('/api/ai/chat') >= 0) {
      return parseForm(requests[i].body);
    }
  }
  return null;
}

/** Every chat request body, decoded, oldest first. */
function allChatFields() {
  const out = [];
  for (const entry of requests) {
    if (entry.url.indexOf('/api/ai/chat') >= 0) {
      out.push(parseForm(entry.body));
    }
  }
  return out;
}

function parseForm(body) {
  const fields = {};
  if (!body) {
    return fields;
  }
  for (const part of String(body).split('&')) {
    if (!part) {
      continue;
    }
    const eq = part.indexOf('=');
    const key = decodeURIComponent((eq < 0 ? part : part.slice(0, eq)).replace(/\+/g, ' '));
    const value = eq < 0 ? '' : decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' '));
    fields[key] = value;
  }
  return fields;
}

/* -------------------------------------------------------------- DOM shim */

function Element(id) {
  this.id = id;
  this.tagName = 'DIV';
  this.textContent = '';
  this.value = '';
  this.disabled = false;
  this.hidden = false;
  this.className = '';
  this.scrollTop = 0;
  this.scrollHeight = 0;
  this.listeners = {};
  this.classList = {
    add: (c) => { this.className = (this.className + ' ' + c).trim(); },
    remove: (c) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
    contains: (c) => this.className.split(/\s+/).indexOf(c) >= 0
  };
}

Element.prototype.addEventListener = function (type, fn) {
  (this.listeners[type] = this.listeners[type] || []).push(fn);
};

Element.prototype.fire = function (type, extra) {
  const set = this.listeners[type] || [];
  const event = Object.assign({ type: type, preventDefault: () => {} }, extra || {});
  for (const fn of set.slice()) {
    fn(event);
  }
};

Element.prototype.focus = function () {};

Object.defineProperty(Element.prototype, 'innerHTML', {
  get() { return this._html || ''; },
  set(v) { this._html = v; }
});

/** Ids chat.js touches, plus the opener button. */
const IDS = [
  'askGeminiBtn', 'chatPanel', 'chatScrim', 'chatClose', 'chatClear',
  'chatMessages', 'chatNotice', 'chatContext', 'chatForm', 'chatInput',
  'chatSend', 'chatStatus', 'chatCounter', 'chatStorageNote'
];

function buildElements() {
  const map = {};
  for (const id of IDS) {
    const el = new Element(id);
    // The panel and scrim start hidden, as they do in index.html.
    if (id === 'chatPanel' || id === 'chatScrim' || id === 'chatNotice' || id === 'chatContext') {
      el.hidden = true;
    }
    if (id === 'chatInput') {
      el.tagName = 'TEXTAREA';
    }
    map[id] = el;
  }
  return map;
}

let elements = buildElements();

globalThis.document = {
  getElementById: (id) => elements[id] || null,
  createElement: (tag) => new Element(''),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {}
};

globalThis.window = globalThis;
globalThis.Event = function (type, opts) {
  this.type = type;
  this.cancelable = Boolean(opts && opts.cancelable);
};
globalThis.Response = require('node:util').types ? globalThis.Response : globalThis.Response;

/* ------------------------------------------------------- sessionStorage */

/**
 * A stand-in for sessionStorage, with a switch to make it throw.
 *
 * `storage.disabled = true` makes every call fail the way a browser with
 * storage switched off does, which is the path that must fall back to memory.
 */
const storage = {
  map: Object.create(null),
  disabled: false,
  getItem(key) {
    if (this.disabled) {
      throw new Error('storage disabled');
    }
    return Object.prototype.hasOwnProperty.call(this.map, key) ? this.map[key] : null;
  },
  setItem(key, value) {
    if (this.disabled) {
      throw new Error('storage disabled');
    }
    this.map[key] = String(value);
  },
  removeItem(key) {
    if (this.disabled) {
      throw new Error('storage disabled');
    }
    delete this.map[key];
  }
};

Object.defineProperty(globalThis, 'sessionStorage', {
  get() {
    if (storage.noAccess) {
      throw new Error('storage access denied');
    }
    return storage;
  },
  configurable: true
});

/* ------------------------------------------------------------ load files */

globalThis.fetch = loggedFetch;

const SOURCES = [
  path.join(ROOT, 'web', 'js', 'format.js'),
  path.join(ROOT, 'web', 'js', 'api.js'),
  path.join(ROOT, 'web', 'js', 'chat.js')
];

/** Loads the frontend files fresh, as a page load would. */
function loadPage() {
  elements = buildElements();
  for (const file of SOURCES) {
    const code = fs.readFileSync(file, 'utf8');
    // eslint-disable-next-line no-new-func
    new Function(code).call(globalThis);
  }
  const api = globalThis.StockPulseApi.create();
  return api;
}

/* --------------------------------------------------------------- helpers */

let failed = 0;
let passed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    return;
  }
  failed += 1;
  console.log('  FAIL  ' + name + (detail ? '   [' + detail + ']' : ''));
}

function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
    'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}

/** Waits for the promise chain inside chat.js to settle. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

/** Types a question and submits the form the way a click would. */
function ask(text) {
  elements.chatInput.value = text;
  elements.chatForm.fire('submit');
  return settle();
}

function replyBody(text, extra) {
  return {
    ok: true,
    data: Object.assign({
      chatAvailable: true,
      source: 'AI',
      reply: text,
      unavailable: null,
      model: 'gemini-3.8-flash',
      priorTurns: 0,
      contextProvided: true,
      contextItems: 5,
      contextAsOf: '29/11/2026'
    }, extra || {})
  };
}

/** The visible bubbles, as {role, text} read back from the rendered HTML. */
function bubbles() {
  const html = elements.chatMessages.innerHTML || '';
  const out = [];
  const re = /<div class="chat-bubble (is-user|is-model)"><div class="chat-bubble-label">([^<]*)<\/div><div class="chat-bubble-text">([\s\S]*?)<\/div><\/div>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({
      role: m[1] === 'is-user' ? 'user' : 'model',
      label: m[2],
      text: m[3].replace(/<\/?p>/g, ' ').replace(/\s+/g, ' ').trim()
    });
  }
  return out;
}

/* ------------------------------------------------------------------ main */

async function main() {
  console.log('=== StockPulse chat panel check (mocked /api/ai/chat) ===');
  console.log();

  console.log('-- 1. the panel opens from the Ask Gemini button --');
  let api = loadPage();
  globalThis.StockPulseChat.init(api);
  check('the panel starts hidden', elements.chatPanel.hidden === true);
  elements.askGeminiBtn.fire('click');
  check('the button opens the panel', elements.chatPanel.hidden === false);
  check('the button opens the scrim', elements.chatScrim.hidden === false);
  eq('the panel opens with no messages', bubbles().length, 0);
  check('the panel shows its empty state', (elements.chatMessages.innerHTML || '').indexOf('No questions yet') >= 0);
  check('the counter starts at 0 / 500', elements.chatCounter.textContent === '0 / 500');
  check('the storage note explains the tab scope',
    String(elements.chatStorageNote.textContent).toLowerCase().indexOf('tab') >= 0);
  elements.chatClose.fire('click');
  check('the close button hides the panel', elements.chatPanel.hidden === true);

  console.log();
  console.log('-- 2. one question, one mocked reply --');
  elements.askGeminiBtn.fire('click');
  state.nextResponse = { status: 200, body: replyBody('Reorder the milk: two litres left.') };
  await ask('What should I reorder?');
  let fields = lastChatFields();
  eq('the question is sent as "question"', fields.question, 'What should I reorder?');
  eq('turnCount is 0 for a first question', fields.turnCount, '0');
  check('no turn fields are sent with no history', fields.turn1Role === undefined);
  eq('one question and one reply are shown', bubbles().length, 2);
  eq('the first bubble is the user', bubbles()[0].role, 'user');
  eq('the first bubble is labelled You', bubbles()[0].label, 'You');
  eq('the second bubble is the model', bubbles()[1].role, 'model');
  eq('the second bubble is labelled Gemini', bubbles()[1].label, 'Gemini');
  eq('the reply text is shown', bubbles()[1].text, 'Reorder the milk: two litres left.');
  check('the send button is re-enabled', elements.chatSend.disabled === false);
  check('the input is re-enabled', elements.chatInput.disabled === false);
  eq('no notice is shown on success', elements.chatNotice.hidden, true);

  console.log();
  console.log('-- 3. the context line reports only what was sent --');
  const contextText = String(elements.chatContext.innerHTML || '');
  check('context shows the item count', contextText.indexOf('5 items') >= 0, contextText);
  check('context shows the date', contextText.indexOf('29/11/2026') >= 0, contextText);
  check('context says it was available, not that it was used',
    contextText.indexOf('was available') >= 0, contextText);
  check('context never says grounded', contextText.toLowerCase().indexOf('grounded') < 0);
  check('context never claims the model used the data',
    contextText.toLowerCase().indexOf('used your') < 0
    && contextText.toLowerCase().indexOf('based on your') < 0);

  console.log();
  console.log('-- 4. message ordering across several turns --');
  // The history at this point holds one exchange: the question from section 2
  // and its reply. So the second question carries both of them as prior turns.
  state.nextResponse = { status: 200, body: replyBody('Yes, the butter is low too.') };
  await ask('And the butter?');
  fields = lastChatFields();
  eq('the second request sends the first exchange', fields.turnCount, '2');
  eq('turn1 is the first question', fields.turn1Text, 'What should I reorder?');
  eq('turn1 role is user', fields.turn1Role, 'user');
  eq('turn2 is the first reply', fields.turn2Text, 'Reorder the milk: two litres left.');
  eq('turn2 role is model', fields.turn2Role, 'model');
  eq('the current question is not duplicated into a turn', fields.question, 'And the butter?');
  eq('four bubbles are shown', bubbles().length, 4);
  eq('bubble 3 is the second question', bubbles()[2].text, 'And the butter?');

  // A third turn: the second exchange must now be appended, oldest first.
  state.nextResponse = { status: 200, body: replyBody('The milk lasts about three days.') };
  await ask('How long will the milk last?');
  fields = lastChatFields();
  eq('the third request sends two exchanges', fields.turnCount, '4');
  eq('turn1 is still the first question', fields.turn1Text, 'What should I reorder?');
  eq('turn3 is the second question', fields.turn3Text, 'And the butter?');
  eq('turn3 role is user', fields.turn3Role, 'user');
  eq('turn4 is the second reply', fields.turn4Text, 'Yes, the butter is low too.');
  eq('turn4 role is model', fields.turn4Role, 'model');
  eq('the current question is still separate', fields.question, 'How long will the milk last?');

  console.log();
  console.log('-- 5. the six-turn cap keeps the request bounded --');
  // Push the conversation well past six turns. Each pass records a question and
  // its reply, so after six passes the history is much longer than the cap.
  for (let i = 0; i < 6; i++) {
    state.nextResponse = { status: 200, body: replyBody('Reply number ' + (i + 1) + '.') };
    await ask('Question number ' + (i + 1) + '?');
  }
  fields = lastChatFields();
  eq('turnCount never exceeds six', fields.turnCount, '6');
  check('no seventh turn field is sent', fields.turn7Role === undefined);
  // Only the last six messages are sent. The reply to the newest question does
  // not exist yet when that question is sent, so the newest turn is the reply to
  // the question before it.
  eq('the last prior turn is the newest message in history',
    fields.turn6Text, 'Reply number 5.');
  eq('the last prior turn keeps its role', fields.turn6Role, 'model');
  eq('the turn before it is the question that produced it',
    fields.turn5Text, 'Question number 5?');
  eq('the turn before that keeps its role', fields.turn5Role, 'user');
  check('the oldest turns are dropped, not the newest',
    fields.turn1Text !== 'What should I reorder?',
    fields.turn1Text);
  check('the conversation total is within the server limit',
    totalConversation(fields) <= 3500, String(totalConversation(fields)));

  console.log();
  console.log('-- 6. per-message and per-question limits --');
  // A 500-character question is accepted and sent intact.
  state.nextResponse = { status: 200, body: replyBody('Noted.') };
  const long = 'a'.repeat(500);
  await ask(long);
  fields = lastChatFields();
  eq('a 500-character question is sent in full', fields.question.length, 500);
  // Longer input is trimmed to the limit before sending, not rejected silently.
  state.nextResponse = { status: 200, body: replyBody('Noted.') };
  await ask('b'.repeat(700));
  fields = lastChatFields();
  eq('a 700-character question is trimmed to 500', fields.question.length, 500);
  // Every prior turn sent is within the per-message limit too.
  let oversize = 0;
  for (const key of Object.keys(fields)) {
    if (/^turn\d+Text$/.test(key) && fields[key].length > 500) {
      oversize += 1;
    }
  }
  eq('no prior turn exceeds 500 characters', oversize, 0);
  // The counter reflects the input and flags an overflow.
  elements.chatInput.value = 'c'.repeat(600);
  elements.chatInput.fire('input');
  check('the counter flags input over the limit',
    elements.chatCounter.className.indexOf('is-over') >= 0, elements.chatCounter.textContent);
  elements.chatInput.value = '';
  elements.chatInput.fire('input');
  eq('the counter returns to 0 / 500', elements.chatCounter.textContent, '0 / 500');

  console.log();
  console.log('-- 7. chatAvailable:false shows guidance and no fake reply --');
  const before = bubbles().length;
  state.nextResponse = {
    status: 200,
    body: {
      ok: true,
      data: {
        chatAvailable: false,
        source: 'NONE',
        reply: null,
        model: 'gemini-3.8-flash',
        priorTurns: 6,
        unavailable: {
          reason: 'NoKey',
          message: 'Gemini chat is unavailable: no AI key is configured on this server.',
          remediation: 'Put gemini.apiKey in ai.properties, or set GEMINI_API_KEY, then restart. Chat needs a key; there is no offline chat reply.'
        },
        contextProvided: false,
        contextItems: 0,
        contextAsOf: null
      }
    }
  };
  await ask('Is the milk still low?');
  eq('no reply bubble is added when chat is unavailable', bubbles().length, before + 1);
  const notice = String(elements.chatNotice.innerHTML || '');
  check('the notice is shown', elements.chatNotice.hidden === false);
  check('the notice carries Java\u2019s message',
    notice.indexOf('no AI key is configured') >= 0, notice);
  check('the notice carries the setup guidance',
    notice.indexOf('gemini.apiKey') >= 0 && notice.indexOf('GEMINI_API_KEY') >= 0, notice);
  check('the notice never shows a key value',
    notice.indexOf('gemini.apiKey=') < 0 && notice.indexOf('AIza') < 0);
  check('no rule-based text is invented as a reply',
    String(elements.chatMessages.innerHTML).indexOf('Written by StockPulse') < 0);
  check('the question is still shown as asked',
    bubbles()[bubbles().length - 1].role === 'user');

  console.log();
  console.log('-- 8. send failure and transport failure --');
  state.nextResponse = {
    status: 400,
    body: { ok: false, error: { code: 'InvalidInputException', message: 'The question is too long (501 characters; the limit is 500).', detail: 'field=question' } }
  };
  await ask('A question that Java refuses');
  const refused = String(elements.chatNotice.innerHTML || '');
  check('a 400 shows Java\u2019s message', refused.indexOf('too long') >= 0, refused);
  check('a 400 adds no reply bubble',
    bubbles()[bubbles().length - 1].role === 'user');
  check('the send button is usable again after a failure', elements.chatSend.disabled === false);

  state.nextResponse = { transportFailure: true };
  await ask('Another question');
  const offline = String(elements.chatNotice.innerHTML || '');
  check('a transport failure is reported', offline.length > 0, offline);
  check('a transport failure adds no reply bubble',
    bubbles()[bubbles().length - 1].role === 'user');

  console.log();
  console.log('-- 9. escaping of user and model text --');
  state.nextResponse = {
    status: 200,
    body: replyBody('<img src=x onerror=alert(1)> and <script>alert(2)</script>')
  };
  await ask('<b>bold?</b> <script>alert(3)</script>');
  const html = String(elements.chatMessages.innerHTML || '');
  check('a user angle bracket is escaped', html.indexOf('&lt;b&gt;bold?') >= 0, html.slice(-300));
  check('a user script tag is escaped', html.indexOf('<script>') < 0);
  check('a model img tag is escaped', html.indexOf('<img ') < 0);
  check('a model script tag is escaped', html.indexOf('<script>') < 0);
  check('the model text is still readable',
    bubbles()[bubbles().length - 1].text.indexOf('onerror=alert(1)') >= 0);
  check('the rendered html contains the escaped model text',
    html.indexOf('&lt;img src=x onerror=alert(1)&gt;') >= 0);

  console.log();
  console.log('-- 10. history lives in sessionStorage --');
  check('a conversation was saved to sessionStorage',
    storage.map['stockpulse.chat.v1'] !== undefined);
  check('nothing was written to localStorage',
    typeof globalThis.localStorage === 'undefined');
  const savedRaw = storage.map['stockpulse.chat.v1'];
  check('the saved entry is JSON, not a request body',
    savedRaw.indexOf('turnCount') < 0 && savedRaw.indexOf('question=') < 0);
  const savedBeforeReload = JSON.parse(savedRaw).length;

  console.log();
  console.log('-- 11. a reload restores the conversation --');
  // A reload keeps sessionStorage and rebuilds the DOM from scratch.
  api = loadPage();
  globalThis.StockPulseChat.init(api);
  eq('the restored history has the same length', globalThis.StockPulseChat.messages().length,
    savedBeforeReload);
  elements.askGeminiBtn.fire('click');
  const restored = bubbles();
  eq('the restored panel draws the conversation', restored.length, savedBeforeReload);
  eq('the first restored bubble is the first question', restored[0].text, 'What should I reorder?');
  eq('the last restored bubble keeps its role',
    restored[restored.length - 1].role, 'model');
  check('the storage note still says the tab keeps it',
    String(elements.chatStorageNote.textContent).toLowerCase().indexOf('tab') >= 0);

  // A question after the reload continues the restored conversation.
  state.nextResponse = { status: 200, body: replyBody('Continuing after the reload.') };
  await ask('Did the history survive?');
  fields = lastChatFields();
  check('the restored history is sent as prior turns',
    Number(fields.turnCount) > 0, fields.turnCount);
  // The restored conversation is longer than the six-turn cap and its total is
  // over 3500 characters, so the oldest turns are dropped. What proves the
  // history was restored is that the turns sent are the restored exchanges, and
  // that the newest one is the last message the reload brought back.
  const restoredBefore = globalThis.StockPulseChat.messages()
    .slice(0, globalThis.StockPulseChat.messages().length - 2);
  const newestRestored = restoredBefore[restoredBefore.length - 1];
  eq('the newest restored message is the last turn sent',
    fields['turn' + fields.turnCount + 'Text'], newestRestored.text);
  eq('the newest restored message keeps its role',
    fields['turn' + fields.turnCount + 'Role'], newestRestored.role);
  check('the turns sent are the restored tail, not a fresh start',
    JSON.stringify(fields).indexOf('Is the milk still low?') >= 0,
    JSON.stringify(fields).slice(0, 200));
  // The current question travels in `question`, so it must not also appear as a
  // turn - that would send it to Gemini twice.
  let priorTurnsJson = '{}';
  const turnOnly = {};
  for (const key of Object.keys(fields)) {
    if (/^turn\d+(Role|Text)$/.test(key)) {
      turnOnly[key] = fields[key];
    }
  }
  priorTurnsJson = JSON.stringify(turnOnly);
  check('the new question is not inside the prior turns',
    priorTurnsJson.indexOf('Did the history survive') < 0, priorTurnsJson.slice(0, 200));

  console.log();
  console.log('-- 12. storage unavailable falls back to memory --');
  storage.disabled = true;
  api = loadPage();
  globalThis.StockPulseChat.init(api);
  eq('with storage off the panel starts empty', globalThis.StockPulseChat.messages().length, 0);
  check('with storage off the note says memory only',
    String(elements.chatStorageNote.textContent).toLowerCase().indexOf('memory') >= 0,
    elements.chatStorageNote.textContent);
  elements.askGeminiBtn.fire('click');
  state.nextResponse = { status: 200, body: replyBody('Memory-only reply.') };
  await ask('Does this still work?');
  eq('with storage off a question still works', bubbles().length, 2);
  eq('with storage off the reply is shown', bubbles()[1].text, 'Memory-only reply.');
  // A reload with storage off cannot restore: that is the documented trade-off.
  api = loadPage();
  globalThis.StockPulseChat.init(api);
  eq('with storage off a reload starts empty', globalThis.StockPulseChat.messages().length, 0);
  storage.disabled = false;

  console.log();
  console.log('-- 13. storage access throwing is handled --');
  storage.noAccess = true;
  api = loadPage();
  globalThis.StockPulseChat.init(api);
  eq('a throwing storage getter does not break the panel',
    globalThis.StockPulseChat.messages().length, 0);
  check('a throwing storage getter is reported as memory',
    String(elements.chatStorageNote.textContent).toLowerCase().indexOf('memory') >= 0);
  storage.noAccess = false;

  console.log();
  console.log('-- 14. clearing the conversation --');
  api = loadPage();
  globalThis.StockPulseChat.init(api);
  elements.askGeminiBtn.fire('click');
  storage.map['stockpulse.chat.v1'] = JSON.stringify([
    { role: 'user', text: 'kept?' }, { role: 'model', text: 'yes' }
  ]);
  api = loadPage();
  globalThis.StockPulseChat.init(api);
  elements.askGeminiBtn.fire('click');
  check('a seeded conversation is restored', bubbles().length === 2);
  elements.chatClear.fire('click');
  eq('Clear empties the panel', globalThis.StockPulseChat.messages().length, 0);
  check('Clear removes the stored copy',
    JSON.parse(storage.map['stockpulse.chat.v1'] || '[]').length === 0);
  check('Clear restores the empty state',
    (elements.chatMessages.innerHTML || '').indexOf('No questions yet') >= 0);

  console.log();
  console.log('-- 15. role is not restricted, and no key is handled --');
  check('no role gate exists in the panel',
    fs.readFileSync(path.join(ROOT, 'web', 'js', 'chat.js'), 'utf8')
      .indexOf('ROLE_MANAGER') < 0);
  const chatSource = fs.readFileSync(path.join(ROOT, 'web', 'js', 'chat.js'), 'utf8');
  // The source mentions localStorage once, in a comment saying it is not used.
  // What matters is that no statement touches it, so the comment is stripped
  // before the search rather than the check being dropped.
  const chatCode = chatSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
  check('chat.js never reads or writes localStorage',
    chatCode.indexOf('localStorage') < 0);
  check('chat.js uses sessionStorage',
    chatCode.indexOf('sessionStorage') >= 0);
  check('chat.js contains no key-shaped string',
    chatCode.indexOf('AIza') < 0 && chatCode.indexOf('gemini.apiKey') < 0);
  // The request never carries a key, in a header or a body.
  const bodiesWithKey = requests.filter((r) => r.url.indexOf('/api/ai/chat') >= 0
    && r.body.indexOf('key') >= 0);
  eq('no chat request body mentions a key', bodiesWithKey.length, 0);

  console.log();
  console.log('Result: ' + passed + ' passed, ' + failed + ' failed.');
  if (failed > 0) {
    process.exit(1);
  }
}

/** The conversation total the server measures: question plus every prior turn. */
function totalConversation(fields) {
  let total = (fields.question || '').length;
  for (const key of Object.keys(fields)) {
    if (/^turn\d+Text$/.test(key)) {
      total += fields[key].length;
    }
  }
  return total;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
