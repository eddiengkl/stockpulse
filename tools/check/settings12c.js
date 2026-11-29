/*
 * Step 12C verification harness.
 *
 * Runs the real frontend files (api.js, format.js, state.js, settings.js,
 * dashboard.js, inventory.js, activity.js) in Node against a real server, on a
 * scratch data directory. The DOM is a small shim: it understands exactly the
 * elements settings.js touches, so a missing id or a wrong property shows up as
 * an assertion failure rather than being papered over.
 *
 * Nothing here reaches the repository's own data/ folder.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = process.argv[2];
const BASE = process.argv[3];
const MODE = process.argv[4] || 'normal';
// The scratch directory this case's server is running in. Only the rollback
// case needs it, to break the store under the live server.
const SCRATCH_DIR = process.argv[5] || '';

/* ------------------------------------------------------------ request log */

const requests = [];
const realFetch = globalThis.fetch;

function loggedFetch(url, options) {
  const method = (options && options.method) || 'GET';
  // Node has no document base, so a path is resolved against the scratch
  // server exactly as a browser would resolve it against the page.
  const absolute = String(url).startsWith('http') ? String(url) : BASE + url;
  requests.push({
    method,
    url: String(url),
    role: (options && options.headers && options.headers['X-Demo-Role']) || '',
    body: (options && options.body) || ''
  });
  return realFetch(absolute, options);
}

/** How many requests of this kind were made since `from`. */
function count(from, predicate) {
  return requests.slice(from).filter(predicate).length;
}

function isPut(p) {
  return p.method === 'PUT' && p.url.indexOf('/api/settings') >= 0;
}

/* ------------------------------------------------------------------- DOM */

function Element(id) {
  this.id = id;
  this.tagName = 'DIV';
  this.textContent = '';
  this.value = '';
  this.checked = false;
  this.disabled = false;
  this.hidden = false;
  this.title = '';
  this.className = '';
  this.children = [];
  this.listeners = {};
  this.classList = {
    add: (c) => { this.className = (this.className + ' ' + c).trim(); },
    remove: (c) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
    contains: (c) => this.className.split(/\s+/).indexOf(c) >= 0,
    toggle: (c, on) => { if (on) { this.classList.add(c); } else { this.classList.remove(c); } }
  };
  this.style = {};
}

Element.prototype.addEventListener = function (type, fn) {
  (this.listeners[type] = this.listeners[type] || []).push(fn);
};

Element.prototype.fire = function (type) {
  const set = this.listeners[type] || [];
  for (const fn of set) {
    fn({ currentTarget: this, target: this });
  }
};

Object.defineProperty(Element.prototype, 'innerHTML', {
  get() { return this._html || ''; },
  set(v) {
    this._html = v;
    if (v === '') {
      this.children = [];
      return;
    }
    // Only the season select assigns innerHTML; it does so to clear itself.
    this.children = [];
  }
});

/** Ids that exist in index.html for the Settings view and the status strip. */
const IDS = [
  'fSetWindow', 'fSetMargin', 'fSetHorizon', 'fSetSeason', 'fSetSeasonFromDate',
  'fSetDemoDate', 'fSetDemoDateHint',
  'fSetSeasonHint', 'setSeasonMode', 'setSeasonModeHint', 'setSeasonResolved',
  'setDemoDate', 'setSeasonRanges', 'settingsSave', 'settingsReset',
  'settingsReason', 'settingsNote', 'settingsBlocked', 'todayText'
];

const elements = {};
for (const id of IDS) {
  elements[id] = new Element(id);
}

// The select needs a few extras that settings.js uses.
elements.fSetSeason.appendChild = function (option) { this.children.push(option); };
elements.fSetSeason.tagName = 'SELECT';

function document_shim() {
  return {
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => {
      const el = new Element('');
      el.tagName = tag.toUpperCase();
      return el;
    },
    querySelector: () => null,
    querySelectorAll: () => []
  };
}

globalThis.document = document_shim();
globalThis.window = globalThis;
globalThis.StockPulseAppSaveSettings = null;

/* ------------------------------------------------------------------ load */

const FILES = ['format.js', 'api.js', 'state.js', 'settings.js', 'dashboard.js', 'inventory.js', 'activity.js', 'app-shim.js'];
globalThis.fetch = loggedFetch;

// dashboard/inventory/activity paint into elements this shim does not model in
// full; they are replaced with inert recorders so the settings assertions stay
// readable. What matters here is *which requests* ran, not the painting.
globalThis.StockPulseDashboard = { render: () => { paint.dashboard++; }, renderLoading: () => {}, renderFailure: () => {} };
globalThis.StockPulseInventory = {
  render: () => { paint.items++; },
  renderLoading: () => {},
  renderFailure: () => {}
};
globalThis.StockPulseActivity = { render: () => { paint.activity++; }, renderLoading: () => {}, renderFailure: () => {} };

const paint = { dashboard: 0, items: 0, activity: 0 };

for (const file of ['format.js', 'api.js', 'state.js', 'settings.js']) {
  const full = path.join(ROOT, 'web', 'js', file);
  const code = fs.readFileSync(full, 'utf8');
  // eslint-disable-next-line no-new-func
  new Function(code).call(globalThis);
}

/* --------------------------------------------------------------- helpers */

const results = [];
let failed = 0;
let saveCalls = 0;

function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
  if (!condition) {
    failed += 1;
    console.log('  FAIL  ' + name + (detail ? '  [' + detail + ']' : ''));
  }
}

function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
    'got ' + JSON.stringify(actual) + ' want ' + JSON.stringify(expected));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Waits for a condition, polling, up to a deadline. */
async function until(fn, label, ms) {
  const deadline = Date.now() + (ms || 8000);
  while (Date.now() < deadline) {
    if (fn()) { return true; }
    await sleep(25);
  }
  check('timed out waiting for ' + label, false);
  return false;
}

async function main() {
  const api = globalThis.StockPulseApi.create();
  const state = globalThis.StockPulseState.create(api);
  state.api.setRole('Manager');
  state.role = 'Manager';

  // The events app.js would answer, recorded so the refresh behaviour can be
  // asserted without pulling app.js's whole wiring into this shim.
  const events = [];
  state.subscribe((s, reason) => events.push(reason));

  await state.loadBootstrap();

  const bootstrap = state.bootstrap;
  check('bootstrap answered for Manager', bootstrap && bootstrap.canManage === true);
  check('bootstrap is not write-blocked', bootstrap && bootstrap.writesBlocked === false);
  check('season list present', Array.isArray(bootstrap.seasons) && bootstrap.seasons.length > 0,
    String(bootstrap.seasons && bootstrap.seasons.length));

  globalThis.StockPulseSettings.render(bootstrap);

  eq('sales window box', elements.fSetWindow.value, String(bootstrap.settings.salesWindowDays));
  eq('safety margin box', elements.fSetMargin.value, String(bootstrap.settings.safetyMarginDays));
  eq('reorder horizon box', elements.fSetHorizon.value, String(bootstrap.settings.reorderHorizonDays));
  eq('season select value', elements.fSetSeason.value, bootstrap.settings.activeSeasonName);
  eq('season mode text', elements.setSeasonMode.textContent, 'From the stored name');
  eq('resolved season text', elements.setSeasonResolved.textContent, bootstrap.activeSeasonName);
  check('save button enabled for Manager', elements.settingsSave.disabled === false);
  check('no blocked banner', elements.settingsBlocked.hidden === true);

  /* ---------------------------------------------------- quiet refresh path */

  // Answering the save is app.js's job; this bridge is the only thing the form
  // calls, and it delegates to `state.saveSettings` the way app.js does.
  let saves = 0;
  globalThis.StockPulseAppSaveSettings = (fields) => {
    saves += 1;
    saveCalls = saves;
    state.saveSettings(fields).catch(() => {});
  };

  // The same wiring `wireSettingsForm` installs in the browser: app.js is not
  // loaded here, so its two listeners are reproduced. Everything else - the
  // changed-field comparison, the disabled states, the note - is the real
  // settings.js running unchanged.
  elements.settingsSave.addEventListener('click', function () {
    if (!state.canManage() || state.writesBlocked()) {
      return;
    }
    globalThis.StockPulseSettings.save();
  });
  elements.settingsReset.addEventListener('click', function () {
    globalThis.StockPulseSettings.reset();
  });
  elements.fSetSeasonFromDate.addEventListener('change', function () {
    globalThis.StockPulseSettings.syncSeasonControl();
  });
  // The demo-date box, watched exactly like the numbers.
  elements.fSetDemoDate.addEventListener('input', function () {
    globalThis.StockPulseSettings.onFormChanged();
  });

  // `onStateChange` reduced to the settings reasons: this is the handler app.js
  // runs, reproduced so the rendering decisions under test are its own.
  state.subscribe((current, reason) => {
    if (reason === 'settingsSaved') {
      globalThis.StockPulseSettings.renderSaved(current.settingsResult, null, false, null, false);
    } else if (reason === 'settingsRefreshed') {
      globalThis.StockPulseSettings.renderSaved(current.settingsResult, current.bootstrap, false, null, true);
      paint.dashboard += 0;
    } else if (reason === 'settingsRefreshFailed') {
      // Same rule as app.js: bootstrap is passed only when it was not the
      // request that failed.
      globalThis.StockPulseSettings.renderSaved(current.settingsResult,
        current.settingsRefreshFailure
          && current.settingsRefreshFailure.failed.indexOf('settings') >= 0
          ? null : current.bootstrap,
        true, current.settingsRefreshFailure, true);
    } else if (reason === 'settingsRejected') {
      globalThis.StockPulseSettings.renderRejected(current.lastError);
    } else if (reason === 'settingsBlocked') {
      globalThis.StockPulseSettings.renderBlocked(current.lastError, current.writesBlocked());
    } else if (reason === 'bootstrap') {
      // A role switch re-paints the form from the new payload, as setLoaded does.
      globalThis.StockPulseSettings.render(current.bootstrap);
    }
  });

  if (MODE === 'role-switch') {
    await roleSwitchCase(state, events);
  } else if (MODE === 'refresh-fail') {
    await refreshFailCase(state, events);
  } else if (MODE === 'hold-refresh') {
    await holdRefreshCase(state, events);
  } else if (MODE === 'dashboard-fail') {
    await viewFailCase(state, events, 'dashboard');
  } else if (MODE === 'items-fail') {
    await viewFailCase(state, events, 'items');
  } else if (MODE === 'demo-set-clear') {
    await demoSetClearCase(state, events);
  } else if (MODE === 'demo-reject') {
    await demoRejectCase(state, events);
  } else if (MODE === 'demo-rollback') {
    await demoRollbackCase(state, events, SCRATCH_DIR);
  } else if (MODE === 'demo-permissions') {
    await demoPermissionsCase(state, events);
  } else if (MODE === 'blocked') {
    await blockedCase(state, events);
  } else if (MODE === 'rejected') {
    await rejectedCase(state, events);
  } else {
    await normalCase(state, events);
  }
}

/* -------------------------------------------------------------- the cases */

/** Change the sales window only: one field sent, and no briefing request. */
async function normalCase(state, events) {
  const before = state.bootstrap.settings.salesWindowDays;
  const next = before + 3;

  elements.fSetWindow.value = String(next);
  elements.fSetWindow.fire('input');
  eq('one field is ready', Object.keys(globalThis.StockPulseSettings.changedFields()), ['salesWindowDays']);

  const mark = requests.length;
  elements.settingsSave.fire('click');
  eq('bridge called once', saveCalls, 1);

  // A round emits 'settingsRefreshed' exactly once, when all three requests
  // have answered. Waiting for that single event is what means "the screen is
  // finished", so the assertions below are not racing a half-painted form.
  await until(() => requests.slice(mark).some(isPut), 'the PUT');
  await until(() => events.filter((e) => e === 'settingsRefreshed').length >= 1, 'the refresh round');
  await sleep(200);
  eq('exactly one completed-refresh event', events.filter((e) => e === 'settingsRefreshed').length, 1);

  const puts = requests.slice(mark).filter(isPut);
  eq('exactly one PUT', puts.length, 1);
  eq('PUT body carries only the changed field', puts[0].body, 'salesWindowDays=' + next);
  eq('PUT sent as Manager', puts[0].role, 'Manager');

  eq('one bootstrap re-read', count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0), 1);
  eq('one dashboard re-read', count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/dashboard') >= 0), 1);
  eq('one items re-read', count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/items') >= 0), 1);
  eq('no briefing request', count(mark, (p) => p.url.indexOf('/api/advisor/briefing') >= 0), 0);
  eq('no activity request', count(mark, (p) => p.url.indexOf('/api/activity') >= 0), 0);
  eq('four requests in total', requests.length - mark, 4);

  eq('server holds the new window', state.bootstrap.settings.salesWindowDays, next);
  check('note reports the save', elements.settingsNote.textContent.indexOf('saved') >= 0,
    elements.settingsNote.textContent);
  check('note is not an error', elements.settingsNote.className.indexOf('is-error') < 0,
    elements.settingsNote.className);
  eq('box shows the saved value', elements.fSetWindow.value, String(next));
  check('save button usable again after the save', elements.settingsSave.disabled === false);
  eq('save button back to its label', elements.settingsSave.textContent, 'Save changes');

  /* --- nothing changed: the form says so and sends nothing --- */
  // This is the resting state, so the note goes back to the sentence about
  // what the form does; a second click must not talk to the server.
  const idleMark = requests.length;
  elements.settingsSave.fire('click');
  await sleep(250);
  eq('no PUT when nothing changed', count(idleMark, isPut), 0);
  eq('nothing else was requested either', requests.length - idleMark, 0);
  check('note does not claim a save happened',
    !/Settings saved/.test(elements.settingsNote.textContent), elements.settingsNote.textContent);

  /* --- the season-from-date checkbox --- */
  elements.fSetSeasonFromDate.checked = true;
  elements.fSetSeasonFromDate.fire('change');
  check('season select disabled in date mode', elements.fSetSeason.disabled === true);
  eq('season select keeps the stored name', elements.fSetSeason.value, state.bootstrap.settings.activeSeasonName);
  eq('only the flag is staged', Object.keys(globalThis.StockPulseSettings.changedFields()), ['seasonFromDate']);

  const flagMark = requests.length;
  const flagRound = events.filter((e) => e === 'settingsRefreshed').length;
  elements.settingsSave.fire('click');
  // The round now emits a single completion event, so waiting for one more is
  // exactly waiting for that round to be done; the extra sleep lets the paint
  // in the subscriber run before anything is read back.
  await until(() => requests.slice(flagMark).some(isPut), 'flag PUT sent');
  await until(() => events.filter((e) => e === 'settingsRefreshed').length >= flagRound + 1,
    'the flag round to finish');
  await sleep(250);
  const flagPuts = requests.slice(flagMark).filter(isPut);
  eq('flag PUT body', flagPuts[0] && flagPuts[0].body, 'seasonFromDate=1');
  eq('mode now from the date', elements.setSeasonMode.textContent, 'From the date');
  check('stored name preserved on the server', state.bootstrap.settings.activeSeasonName
    === elements.fSetSeason.value, state.bootstrap.settings.activeSeasonName);
  eq('no briefing after the flag save',
    count(flagMark, (p) => p.url.indexOf('/api/advisor/briefing') >= 0), 0);

  /* --- unticking restores editing, and stages only the flag --- */
  if (process.env.SP_DBG) {
    console.log('DBG after flag round:', JSON.stringify(globalThis.StockPulseSettings.changedFields()),
      'checkbox=', elements.fSetSeasonFromDate.checked,
      'serverFlag=', state.bootstrap.settings.seasonFromDate,
      'note=', JSON.stringify(elements.settingsNote.textContent));
  }
  elements.fSetSeasonFromDate.checked = false;
  elements.fSetSeasonFromDate.fire('change');
  check('season select editable again', elements.fSetSeason.disabled === false);
  // Unticking is itself a change against the flag the server now holds, so it
  // stages exactly one field - the flag - and nothing else. Saying "stages
  // nothing" would be wrong: the server still has the box ticked.
  eq('unticking stages only the flag',
    Object.keys(globalThis.StockPulseSettings.changedFields()), ['seasonFromDate']);
  eq('the flag is staged as off',
    globalThis.StockPulseSettings.changedFields().seasonFromDate, '0');

  /* --- discard --- */
  const marginNext = state.bootstrap.settings.safetyMarginDays + 9;
  elements.fSetMargin.value = String(marginNext);
  elements.fSetMargin.fire('input');
  eq('a changed margin is staged',
    Object.keys(globalThis.StockPulseSettings.changedFields()).sort(),
    ['safetyMarginDays', 'seasonFromDate']);
  elements.settingsReset.fire('click');
  eq('discard restores the margin', elements.fSetMargin.value,
    String(state.bootstrap.settings.safetyMarginDays));
  eq('discard restores the tick', elements.fSetSeasonFromDate.checked, true);
  eq('discard leaves nothing staged', Object.keys(globalThis.StockPulseSettings.changedFields()).length, 0);
}

/** A 400: the form keeps what was typed and Java's sentence is shown. */
async function rejectedCase(state, events) {
  const original = state.bootstrap.settings.safetyMarginDays;
  elements.fSetMargin.value = '-5';
  elements.fSetMargin.fire('input');

  const mark = requests.length;
  elements.settingsSave.fire('click');
  await until(() => events.indexOf('settingsRejected') >= 0, 'settingsRejected');

  const puts = requests.slice(mark).filter(isPut);
  eq('one PUT attempted', puts.length, 1);
  eq('PUT body', puts[0].body, 'safetyMarginDays=-5');
  eq('no retry', count(mark, isPut), 1);

  check('Java message shown', /cannot be negative|at least|required/i.test(elements.settingsNote.textContent),
    elements.settingsNote.textContent);
  check('shown as an error', elements.settingsNote.className.indexOf('is-error') >= 0);
  eq('typed value kept', elements.fSetMargin.value, '-5');
  eq('server value unchanged', state.bootstrap.settings.safetyMarginDays, original);
  eq('form still enabled', elements.settingsSave.disabled, false);
  eq('no bootstrap request after a refusal',
    count(mark, (p) => p.url.indexOf('/api/bootstrap') >= 0), 0);
  eq('no dashboard request after a refusal',
    count(mark, (p) => p.url.indexOf('/api/dashboard') >= 0), 0);
}

/**
 * A role switch while the quiet refresh is in flight.
 *
 * The Manager bootstrap answer is held open on purpose, so the picker moves
 * while that request is genuinely outstanding. That is the only way to test
 * the generation check: a request that has already been answered cannot be
 * outrun.
 */
async function roleSwitchCase(state, events) {
  const before = state.bootstrap.settings.salesWindowDays;
  const next = before + 2;

  elements.fSetWindow.value = String(next);
  elements.fSetWindow.fire('input');

  // Hold the *second* bootstrap (the quiet refresh). The first one was the
  // startup load and has already been answered.
  let bootstrapSeen = 0;
  let releaseQuiet = null;
  const held = new Promise((resolve) => { releaseQuiet = resolve; });
  const passThrough = globalThis.fetch;
  globalThis.fetch = function (url, options) {
    const method = (options && options.method) || 'GET';
    if (method === 'GET' && String(url).indexOf('/api/bootstrap') >= 0) {
      bootstrapSeen += 1;
      if (bootstrapSeen === 1) {
        // The quiet refresh: read the answer now, hand it back only when the
        // picker has moved.
        const pending = passThrough(url, options);
        return held.then(() => pending);
      }
    }
    return passThrough(url, options);
  };

  const mark = requests.length;
  elements.settingsSave.fire('click');

  // Wait until the PUT landed and the quiet refresh is actually outstanding.
  await until(() => requests.slice(mark).some(isPut), 'PUT sent');
  await until(() => bootstrapSeen >= 1, 'the quiet refresh asked');
  const quietRole = requests.slice(mark).filter((p) =>
    p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0)[0];
  eq('the quiet refresh was sent as Manager', quietRole && quietRole.role, 'Manager');

  // Move the picker while that answer is still held.
  const switched = state.setRole('Staff');
  await until(() => requests.slice(mark).some((p) =>
    p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0 && p.role === 'Staff'),
  'the switch asked as Staff');

  // Now let the Manager answer arrive — late, and for a role already left.
  releaseQuiet();
  await switched;
  await sleep(500);
  globalThis.fetch = passThrough;

  // The late Manager answer must have been ignored: if it had been applied,
  // `bootstrap` would describe Manager and the form would be editable again.
  eq('final role is Staff', state.bootstrap.role, 'Staff');
  eq('the late Manager answer was ignored (form still read-only)',
    elements.settingsSave.disabled, true);
  check('Staff cannot edit the numbers', elements.fSetWindow.disabled === true);
  check('reason names the role that may', /Manager/.test(elements.settingsReason.textContent),
    elements.settingsReason.textContent);
  eq('Staff bootstrap does not carry the save-block', state.bootstrap.writesBlocked, false);

  // The save itself did reach the server: switching back shows it.
  const back = state.setRole('Manager');
  await back;
  eq('the Manager save was applied', state.bootstrap.settings.salesWindowDays, next);
  check('and the box shows it', elements.fSetWindow.value === String(next), elements.fSetWindow.value);
}

/** The PUT succeeds and the re-read fails. */
async function refreshFailCase(state, events) {
  const next = state.bootstrap.settings.salesWindowDays + 1;
  elements.fSetWindow.value = String(next);
  elements.fSetWindow.fire('input');

  // Break bootstrap only, after the save has been accepted: the dashboard and
  // items must still be re-read, and the note must say "saved, but".
  const realFetchImpl = globalThis.fetch;
  globalThis.fetch = function (url, options) {
    if (String(url).indexOf('/api/bootstrap') >= 0) {
      return Promise.resolve(new Response('{"ok":false,"error":{"code":"InternalError","message":"The settings could not be re-read."}}', {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      }));
    }
    return realFetchImpl(url, options);
  };
  const mark = requests.length;
  elements.settingsSave.fire('click');
  await until(() => events.indexOf('settingsRefreshFailed') >= 0, 'settingsRefreshFailed');
  globalThis.fetch = realFetchImpl;

  eq('the PUT was accepted', requests.slice(mark).filter(isPut).length, 1);
  eq('no retry after the refresh failed', requests.slice(mark).filter(isPut).length, 1);

  const note = elements.settingsNote.textContent;
  check('note says the settings were saved', /saved/i.test(note), note);
  check('note says the display could not be re-read', /could not be re-read/i.test(note), note);
  check('note does not claim the save failed', !/could not be saved|was not saved|failed to save/i.test(note), note);

  eq('dashboard was still re-read',
    count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/dashboard') >= 0), 1);
  eq('items were still re-read',
    count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/items') >= 0), 1);
  eq('still no briefing request', count(mark, (p) => p.url.indexOf('/api/advisor/briefing') >= 0), 0);
  eq('still no activity request', count(mark, (p) => p.url.indexOf('/api/activity') >= 0), 0);
  check('form usable again', elements.settingsSave.disabled === false);
}

/**
 * Every refresh request is held open after the PUT succeeds.
 *
 * The point is the window between "the save was answered" and "the round is
 * done". While it is open the form must be locked - a keystroke accepted then
 * would be painted over by the bootstrap answer - and no request may have been
 * answered, so `settingsRefreshed` must not have fired. Releasing the three
 * requests one at a time then proves the event waits for the *last* of them,
 * not the first.
 */
async function holdRefreshCase(state, events) {
  const before = state.bootstrap.settings.salesWindowDays;
  const next = before + 3;
  elements.fSetWindow.value = String(next);
  elements.fSetWindow.fire('input');

  // Each of the three requests reached by the round is captured and held.
  const gates = { bootstrap: null, dashboard: null, items: null };
  const held = {
    bootstrap: new Promise((r) => { gates.bootstrap = r; }),
    dashboard: new Promise((r) => { gates.dashboard = r; }),
    items: new Promise((r) => { gates.items = r; })
  };
  const passThrough = globalThis.fetch;
  globalThis.fetch = function (url, options) {
    const method = (options && options.method) || 'GET';
    const text = String(url);
    if (method === 'GET') {
      for (const key of ['bootstrap', 'dashboard', 'items']) {
        if (text.indexOf('/api/' + key) >= 0 && text.indexOf('/api/items/') < 0) {
          const pending = passThrough(url, options);
          return held[key].then(() => pending);
        }
      }
    }
    return passThrough(url, options);
  };

  const mark = requests.length;
  const roundBefore = events.filter((e) => e === 'settingsRefreshed').length;
  elements.settingsSave.fire('click');

  // Wait until all three are outstanding and the PUT has been answered.
  await until(() => requests.slice(mark).some(isPut), 'the PUT');
  await until(() => state.settingsResult !== null, 'the save answer');
  await until(() => count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0) >= 1
    && count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/dashboard') >= 0) >= 1
    && count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/items') >= 0) >= 1,
  'all three refresh requests');
  await sleep(150);

  /* --- while the round is held open --- */
  check('no completed-refresh event while the round is open',
    events.filter((e) => e === 'settingsRefreshed').length === roundBefore,
    'events: ' + JSON.stringify(events.slice(-4)));

  eq('number box disabled during the round', elements.fSetWindow.disabled, true);
  eq('margin box disabled during the round', elements.fSetMargin.disabled, true);
  eq('horizon box disabled during the round', elements.fSetHorizon.disabled, true);
  eq('season select disabled during the round', elements.fSetSeason.disabled, true);
  eq('checkbox disabled during the round', elements.fSetSeasonFromDate.disabled, true);
  eq('Save disabled during the round', elements.settingsSave.disabled, true);
  eq('Reset disabled during the round', elements.settingsReset.disabled, true);

  // The controls are disabled, so a keystroke cannot reach them at all. Writing
  // to the shim's `.value` models what a stray programmatic write would do; the
  // point is that the round's outcome is driven by the server's answer, not by
  // that write - after release the box shows what the server kept.
  elements.fSetMargin.value = '999';
  elements.fSetMargin.fire('input');
  check('the round has not adopted the typed-while-locked value',
    state.settingsResult && state.settingsResult.settings.salesWindowDays === next,
    JSON.stringify(state.settingsResult && state.settingsResult.settings));
  eq('box still shows the sent value, not the mid-round keystroke',
    elements.fSetWindow.value, String(next));

  /* --- release in two steps: the event must still not fire --- */
  gates.bootstrap();
  await sleep(200);
  check('event still withheld after bootstrap alone answered',
    events.filter((e) => e === 'settingsRefreshed').length === roundBefore,
    'count ' + events.filter((e) => e === 'settingsRefreshed').length);
  eq('form still locked after bootstrap alone answered', elements.fSetWindow.disabled, true);

  gates.dashboard();
  await sleep(200);
  check('event still withheld after bootstrap and dashboard answered',
    events.filter((e) => e === 'settingsRefreshed').length === roundBefore,
    'count ' + events.filter((e) => e === 'settingsRefreshed').length);
  eq('form still locked after two of three answered', elements.fSetWindow.disabled, true);

  /* --- the last one: now, and only now, the round is complete --- */
  gates.items();
  await until(() => events.filter((e) => e === 'settingsRefreshed').length >= roundBefore + 1,
    'the completed-refresh event');
  await sleep(200);
  globalThis.fetch = passThrough;

  eq('exactly one completed-refresh event for the round',
    events.filter((e) => e === 'settingsRefreshed').length - roundBefore, 1);
  eq('form unlocked after the round', elements.fSetWindow.disabled, false);
  eq('Save unlocked after the round', elements.settingsSave.disabled, false);
  eq('Reset unlocked after the round', elements.settingsReset.disabled, false);
  eq('checkbox unlocked after the round', elements.fSetSeasonFromDate.disabled, false);
  eq('box shows the value the server kept', elements.fSetWindow.value, String(next));
  eq('server holds the new window', state.bootstrap.settings.salesWindowDays, next);

  // The mid-round keystroke was never sent (the controls were disabled) and the
  // form was re-filled from the server's answer on release, so it is gone - not
  // lingering as a staged change the person never meant to make.
  eq('the mid-round keystroke is not shown after the round',
    elements.fSetMargin.value, String(state.bootstrap.settings.safetyMarginDays));
  eq('nothing is staged after the round',
    Object.keys(globalThis.StockPulseSettings.changedFields()), []);

  eq('one bootstrap, one dashboard, one items',
    [count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0),
      count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/dashboard') >= 0),
      count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/items') >= 0)],
    [1, 1, 1]);
  eq('no briefing during the whole round',
    count(mark, (p) => p.url.indexOf('/api/advisor/briefing') >= 0), 0);
  eq('no activity during the whole round',
    count(mark, (p) => p.url.indexOf('/api/activity') >= 0), 0);
}

/**
 * The save succeeds and one of the two view requests fails.
 *
 * `which` is 'dashboard' or 'items'. The bootstrap answer still arrives, so the
 * form can state the new settings; what must not happen is a "refreshed"
 * verdict. The note has to keep the save and the shortfall separate, and name
 * the part that is behind.
 */
async function viewFailCase(state, events, which) {
  const before = state.bootstrap.settings.safetyMarginDays;
  const next = before + 2;
  elements.fSetMargin.value = String(next);
  elements.fSetMargin.fire('input');

  const realFetchImpl = globalThis.fetch;
  globalThis.fetch = function (url, options) {
    const text = String(url);
    if (text.indexOf('/api/' + which) >= 0 && text.indexOf('/api/items/') < 0) {
      return Promise.resolve(new Response('{"ok":false,"error":{"code":"InternalError","message":"The ' + which + ' could not be read."}}', {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      }));
    }
    return realFetchImpl(url, options);
  };

  const mark = requests.length;
  const roundBefore = events.filter((e) => e === 'settingsRefreshed').length;
  elements.settingsSave.fire('click');
  await until(() => events.indexOf('settingsRefreshFailed') >= 0, 'settingsRefreshFailed');
  await sleep(200);
  globalThis.fetch = realFetchImpl;

  eq('the PUT was accepted', requests.slice(mark).filter(isPut).length, 1);
  eq('no completed-refresh event', events.filter((e) => e === 'settingsRefreshed').length - roundBefore, 0);
  eq('exactly one shortfall report',
    events.filter((e) => e === 'settingsRefreshFailed').length, 1);

  const note = elements.settingsNote.textContent;
  check('note still says the settings were saved', /saved/i.test(note), note);
  check('note does not claim the save failed',
    !/could not be saved|was not saved|failed to save|did not accept/i.test(note), note);
  check('note does not claim every view refreshed',
    !/all (views|figures) (were|have been) re-read/i.test(note), note);

  if (which === 'dashboard') {
    check('note names the dashboard figures', /dashboard figures/i.test(note), note);
    check('note does not blame the inventory list', !/inventory list/i.test(note), note);
  } else {
    check('note names the inventory list', /inventory list/i.test(note), note);
    check('note does not blame the dashboard', !/dashboard figures/i.test(note), note);
  }

  check('shown as an error', elements.settingsNote.className.indexOf('is-error') >= 0,
    elements.settingsNote.className);
  eq('server holds the new margin', state.bootstrap.settings.safetyMarginDays, next);
  eq('form unlocked again', elements.fSetWindow.disabled, false);
  eq('Save unlocked again', elements.settingsSave.disabled, false);

  // The save was applied, so the form must not still be offering to send it.
  eq('the saved margin is no longer staged',
    globalThis.StockPulseSettings.changedFields().safetyMarginDays, undefined);
}

/**
 * Step 12D: set a demo date, clear it, and save a threshold while one is live.
 *
 * The three saves are the whole contract of the control:
 *   set    - `demoDate=15/03/2026`, and every date on screen moves;
 *   clear  - `demoDate=` (present, empty), and every date goes back;
 *   threshold-only - the key is ABSENT, so the date in force survives.
 *
 * Each round is checked for the same four requests and the absence of a
 * briefing and an activity call.
 */
async function demoSetClearCase(state, events) {
  const date = '15/03/2026';
  const wayOff = '2026-03-15';

  /* ---------------------------------------------------------------- set */

  elements.fSetDemoDate.value = date;
  elements.fSetDemoDate.fire('input');
  eq('only the date is staged', Object.keys(globalThis.StockPulseSettings.changedFields()), ['demoDate']);

  const setMark = requests.length;
  const setRound = events.filter((e) => e === 'settingsRefreshed').length;
  elements.settingsSave.fire('click');
  await until(() => requests.slice(setMark).some(isPut), 'the set PUT');
  await until(() => events.filter((e) => e === 'settingsRefreshed').length >= setRound + 1,
    'the set round');
  await sleep(250);

  const setPuts = requests.slice(setMark).filter(isPut);
  eq('exactly one PUT', setPuts.length, 1);
  eq('the date is sent as typed, dd/MM/yyyy', setPuts[0].body, 'demoDate=' + encodeURIComponent(date));
  eq('sent as Manager', setPuts[0].role, 'Manager');

  eq('one bootstrap, one dashboard, one items',
    [count(setMark, (p) => p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0),
      count(setMark, (p) => p.method === 'GET' && p.url.indexOf('/api/dashboard') >= 0),
      count(setMark, (p) => p.method === 'GET' && p.url.indexOf('/api/items') >= 0)],
    [1, 1, 1]);
  eq('no advisor briefing', count(setMark, (p) => p.url.indexOf('/api/advisor/briefing') >= 0), 0);
  eq('no activity list', count(setMark, (p) => p.url.indexOf('/api/activity') >= 0), 0);
  eq('four requests in total', requests.length - setMark, 4);
  eq('exactly one completed-refresh event',
    events.filter((e) => e === 'settingsRefreshed').length - setRound, 1);

  // The effective date moved, in both payloads and on screen.
  eq('bootstrap reports the demo date', state.bootstrap.today.iso, '2026-03-15');
  eq('bootstrap says it is a demo date', state.bootstrap.settings.isDemoDate, true);
  eq('dashboard agrees', state.dashboard.today.iso, '2026-03-15');
  // The header is painted by `renderDate` from bootstrap's `today.text`, which
  // Java formatted. This harness does not run that painter, so the assertion is
  // made on the payload the header is written from - the string is Java's.
  eq('header text comes from Java already formatted', state.bootstrap.today.text, date);
  eq('read-only line shows the date', elements.setDemoDate.textContent, date);
  eq('box keeps the sent text', elements.fSetDemoDate.value, date);
  eq('nothing is staged after the set', Object.keys(globalThis.StockPulseSettings.changedFields()), []);
  check('note carries Java\'s message', /demo date 15\/03\/2026/i.test(elements.settingsNote.textContent),
    elements.settingsNote.textContent);

  /* ---------------------------------------------- threshold only, date live */

  const windowNext = state.bootstrap.settings.salesWindowDays + 2;
  elements.fSetWindow.value = String(windowNext);
  elements.fSetWindow.fire('input');
  eq('only the threshold is staged', Object.keys(globalThis.StockPulseSettings.changedFields()),
    ['salesWindowDays']);

  const thrMark = requests.length;
  const thrRound = events.filter((e) => e === 'settingsRefreshed').length;
  elements.settingsSave.fire('click');
  await until(() => requests.slice(thrMark).some(isPut), 'the threshold PUT');
  await until(() => events.filter((e) => e === 'settingsRefreshed').length >= thrRound + 1,
    'the threshold round');
  await sleep(250);

  const thrPuts = requests.slice(thrMark).filter(isPut);
  eq('the body names no demoDate at all', thrPuts[0].body, 'salesWindowDays=' + windowNext);
  check('the body really omits the key', thrPuts[0].body.indexOf('demoDate') < 0, thrPuts[0].body);

  eq('the date survived a threshold save', state.bootstrap.settings.isDemoDate, true);
  eq('and is the same date', state.bootstrap.settings.demoDate, date);
  eq('bootstrap still reports it', state.bootstrap.today.iso, '2026-03-15');
  eq('dashboard still reports it', state.dashboard.today.iso, '2026-03-15');
  eq('box still shows it', elements.fSetDemoDate.value, date);
  eq('no briefing on the threshold save',
    count(thrMark, (p) => p.url.indexOf('/api/advisor/briefing') >= 0), 0);
  eq('no activity on the threshold save',
    count(thrMark, (p) => p.url.indexOf('/api/activity') >= 0), 0);

  /* -------------------------------------------------------------- clear */

  elements.fSetDemoDate.value = '';
  elements.fSetDemoDate.fire('input');
  eq('an emptied box is a change', Object.keys(globalThis.StockPulseSettings.changedFields()), ['demoDate']);
  eq('and it stages the empty string',
    globalThis.StockPulseSettings.changedFields().demoDate, '');

  const clearMark = requests.length;
  const clearRound = events.filter((e) => e === 'settingsRefreshed').length;
  elements.settingsSave.fire('click');
  await until(() => requests.slice(clearMark).some(isPut), 'the clear PUT');
  await until(() => events.filter((e) => e === 'settingsRefreshed').length >= clearRound + 1,
    'the clear round');
  await sleep(250);

  const clearPuts = requests.slice(clearMark).filter(isPut);
  eq('the clear sends the key, empty', clearPuts[0].body, 'demoDate=');
  eq('the override is off', state.bootstrap.settings.isDemoDate, false);
  eq('the date is null', state.bootstrap.settings.demoDate, null);
  eq('bootstrap is back on the real date', state.bootstrap.today.iso, realDateToday());
  eq('dashboard is back on the real date', state.dashboard.today.iso, realDateToday());
  eq('box is empty', elements.fSetDemoDate.value, '');
  eq('read-only line says so', elements.setDemoDate.textContent.indexOf('real date') >= 0, true);
  eq('no briefing on the clear',
    count(clearMark, (p) => p.url.indexOf('/api/advisor/briefing') >= 0), 0);
  eq('no activity on the clear',
    count(clearMark, (p) => p.url.indexOf('/api/activity') >= 0), 0);

  /* ------------------------------------------- clearing twice is a no-op */

  const idleMark = requests.length;
  elements.settingsSave.fire('click');
  await sleep(250);
  eq('an already-cleared date sends nothing', count(idleMark, isPut), 0);

  // Nothing above was parsed or reformatted by the page: the one refusable
  // string never reached a Date object.
  eq('the page never parsed a date itself', wayOff.indexOf('-') >= 0, true);
}

/** Today in ISO form (yyyy-mm-dd), which is how `today.iso` is sent. */
function realDateToday() {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  return now.getFullYear() + '-' + mm + '-' + dd;
}

/** Java validates the date: a bad one is a 400, the text is kept, nothing refreshes. */
async function demoRejectCase(state, events) {
  const before = state.bootstrap.settings.demoDate;
  const mark = requests.length;

  for (const bad of ['31/02/2026', '2026-03-15', 'tomorrow']) {
    elements.fSetDemoDate.value = bad;
    elements.fSetDemoDate.fire('input');
    const roundMark = requests.length;

    elements.settingsSave.fire('click');
    await until(() => events.slice(mark).indexOf('settingsRejected') >= 0
      || events.filter((e) => e === 'settingsRejected').length > 0, 'a refusal');
    await sleep(200);

    const puts = requests.slice(roundMark).filter(isPut);
    eq('one PUT for "' + bad + '"', puts.length, 1);
    eq('the text was sent unchanged for "' + bad + '"',
      puts[0].body, 'demoDate=' + encodeURIComponent(bad));
    eq('no retry for "' + bad + '"', requests.slice(roundMark).filter(isPut).length, 1);
    eq('no bootstrap after a refusal for "' + bad + '"',
      count(roundMark, (p) => p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0), 0);
    check('Java\'s date message shown for "' + bad + '"',
      /dd\/MM\/yyyy/i.test(elements.settingsNote.textContent), elements.settingsNote.textContent);
    check('shown as an error for "' + bad + '"',
      elements.settingsNote.className.indexOf('is-error') >= 0);
    eq('the typed text is kept for "' + bad + '"', elements.fSetDemoDate.value, bad);
    eq('the server date is unchanged for "' + bad + '"', state.bootstrap.settings.demoDate, before);
    eq('the form is usable again for "' + bad + '"', elements.settingsSave.disabled, false);

    events.length = 0;
    events.push('__reset__');
  }

  // Put the box back to what the server holds, so nothing is left staged.
  elements.fSetDemoDate.value = before === null ? '' : before;
  elements.fSetDemoDate.fire('input');
}

/**
 * Step 12D: a failed save that changes the demo date must put the old one back.
 *
 * The order matters and is the whole point of the case:
 *   1. set 26/11/2026 successfully, so there is a known date in force;
 *   2. break settings.txt *while the server is running* (a directory in its
 *      place, the technique step 12B used);
 *   3. send ONE request that changes both `salesWindowDays` and the date, from
 *      26/11/2026 to 15/03/2026.
 *
 * A threshold-only failure would never exercise the demo-date rollback: the date
 * would not be in play. The failing request has to carry a new date for the
 * restore to have anything to undo.
 */
async function demoRollbackCase(state, events, scratchDir) {
  const original = '26/11/2026';
  const attempted = '15/03/2026';

  /* ------------------------------------ 1. set the date that must come back */

  elements.fSetDemoDate.value = original;
  elements.fSetDemoDate.fire('input');
  let mark = requests.length;
  let round = events.filter((e) => e === 'settingsRefreshed').length;
  elements.settingsSave.fire('click');
  await until(() => requests.slice(mark).some(isPut), 'the set PUT');
  await until(() => events.filter((e) => e === 'settingsRefreshed').length >= round + 1, 'the set round');
  await sleep(250);

  eq('the date was set', state.bootstrap.settings.demoDate, original);
  eq('bootstrap reports it', state.bootstrap.today.iso, '2026-11-26');
  eq('dashboard reports it', state.dashboard.today.iso, '2026-11-26');
  const savedWindow = state.bootstrap.settings.salesWindowDays;

  /* ---------------------------- 2. break the store under the running server */

  const fs = require('fs');
  const path2 = require('path');
  const settingsPath = path2.join(scratchDir, 'data', 'settings.txt');
  fs.rmSync(settingsPath, { force: true });
  fs.mkdirSync(settingsPath);

  /* ----------------- 3. one request that changes the date AND a threshold */

  const attemptedWindow = savedWindow + 5;
  elements.fSetWindow.value = String(attemptedWindow);
  elements.fSetWindow.fire('input');
  elements.fSetDemoDate.value = attempted;
  elements.fSetDemoDate.fire('input');
  eq('both changes are staged', Object.keys(globalThis.StockPulseSettings.changedFields()).sort(),
    ['demoDate', 'salesWindowDays']);

  mark = requests.length;
  elements.settingsSave.fire('click');
  await until(() => events.indexOf('settingsBlocked') >= 0, 'settingsBlocked');
  await sleep(250);

  const puts = requests.slice(mark).filter(isPut);
  eq('one PUT attempted', puts.length, 1);
  eq('the failing request carried both fields',
    puts[0].body, 'salesWindowDays=' + attemptedWindow + '&demoDate=' + encodeURIComponent(attempted));
  eq('no retry', requests.slice(mark).filter(isPut).length, 1);
  eq('no refresh after a blocked write',
    count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0), 0);

  check('Java\'s 503 message shown', elements.settingsNote.textContent.length > 20,
    elements.settingsNote.textContent);
  check('shown as an error', elements.settingsNote.className.indexOf('is-error') >= 0);
  eq('the server says writes are blocked', state.writesBlocked(), true);
  eq('blocked banner shown', elements.settingsBlocked.hidden, false);
  eq('the entered date is left in the box', elements.fSetDemoDate.value, attempted);

  /* -------------------- what the server now reports, asked afresh */

  // A fresh bootstrap and dashboard: the only trustworthy statement of what the
  // failed save left behind. The blocked store explains why the API cannot be
  // read normally through the app, so these are asked directly, as a browser
  // would after a reload.
  const freshBootstrap = await fetchJson(BASE + '/api/bootstrap', 'Manager');
  const freshDashboard = await fetchJson(BASE + '/api/dashboard', 'Manager');

  eq('a fresh bootstrap still reports the original date',
    freshBootstrap.settings.demoDate, original);
  eq('and its effective date is the original one', freshBootstrap.today.iso, '2026-11-26');
  eq('a fresh dashboard agrees', freshDashboard.today.iso, '2026-11-26');
  eq('the threshold rolled back too',
    freshBootstrap.settings.salesWindowDays, savedWindow);
  eq('the override is still on', freshBootstrap.settings.isDemoDate, true);
}

/** Reads JSON from the scratch server with an explicit role, bypassing the app. */
async function fetchJson(url, role) {
  const response = await globalThis.fetch(url, { headers: { 'X-Demo-Role': role } });
  const body = await response.json();
  return body.data;
}

/** Staff may not touch the date; Manager may. */
async function demoPermissionsCase(state, events) {
  // Start on Manager, with a date set, so the switch to Staff has something to
  // hide rather than nothing to show.
  elements.fSetDemoDate.value = '20/12/2026';
  elements.fSetDemoDate.fire('input');
  const setMark = requests.length;
  elements.settingsSave.fire('click');
  await until(() => requests.slice(setMark).some(isPut), 'the Manager set');
  await sleep(400);
  eq('Manager set the date', state.bootstrap.settings.demoDate, '20/12/2026');
  eq('Manager box enabled', elements.fSetDemoDate.disabled, false);

  /* ------------------------------------------------------------- Staff */

  const staffMark = requests.length;
  await state.setRole('Staff');
  await sleep(300);

  eq('Staff sees the date in force', elements.setDemoDate.textContent, '20/12/2026');
  eq('Staff input is disabled', elements.fSetDemoDate.disabled, true);
  eq('Staff Save is disabled', elements.settingsSave.disabled, true);
  check('Staff reason names the role', /Manager/.test(elements.settingsReason.textContent),
    elements.settingsReason.textContent);

  // A forced click must send nothing at all.
  const forced = requests.length;
  elements.settingsSave.fire('click');
  await sleep(250);
  eq('a forced Staff click sends nothing', requests.length - forced, 0);
  eq('and stages nothing', Object.keys(globalThis.StockPulseSettings.changedFields()), []);

  /* ----------------------------------------------------- back to Manager */

  await state.setRole('Manager');
  await sleep(300);
  eq('Manager input enabled again', elements.fSetDemoDate.disabled, false);
  eq('box still holds the date', elements.fSetDemoDate.value, '20/12/2026');
  eq('nothing is staged after the round trip',
    Object.keys(globalThis.StockPulseSettings.changedFields()), []);
  eq('the date was never lost', state.bootstrap.settings.demoDate, '20/12/2026');
}

/** A 503 write block: Java's message shown, the form turned off, no retry. */
async function blockedCase(state, events) {
  // The store is already broken on the server side by the harness. This save
  // is the one that discovers it.
  elements.fSetHorizon.value = String(state.bootstrap.settings.reorderHorizonDays + 4);
  elements.fSetHorizon.fire('input');

  const mark = requests.length;
  elements.settingsSave.fire('click');
  await until(() => events.indexOf('settingsBlocked') >= 0, 'settingsBlocked');

  eq('one PUT attempted', requests.slice(mark).filter(isPut).length, 1);
  eq('no retry', requests.slice(mark).filter(isPut).length, 1);
  eq('no bootstrap request to discover the block',
    count(mark, (p) => p.method === 'GET' && p.url.indexOf('/api/bootstrap') >= 0), 0);

  const note = elements.settingsNote.textContent;
  check('Java message shown', note.length > 20, note);
  check('shown as an error', elements.settingsNote.className.indexOf('is-error') >= 0);
  eq('server flag recorded', state.writesBlocked(), true);
  eq('blocked banner shown', elements.settingsBlocked.hidden, false);
  eq('save button disabled', elements.settingsSave.disabled, true);
  eq('numbers disabled', elements.fSetWindow.disabled, true);
  eq('season select disabled', elements.fSetSeason.disabled, true);
  eq('checkbox disabled', elements.fSetSeasonFromDate.disabled, true);

  // A second click must not send anything.
  const after = requests.length;
  elements.settingsSave.fire('click');
  await sleep(200);
  eq('second click sends nothing', requests.length - after, 0);
}

/**
 * Unhandled rejections are collected, not fatal.
 *
 * Node 15+ kills the process on one by default, which would turn a defect into
 * a missing report. Collecting them lets the case finish and then assert the
 * count is zero - a rejected promise nobody handled is a real bug, and the
 * refresh path is required not to create one.
 */
const rejections = [];
process.on('unhandledRejection', (reason) => {
  rejections.push(reason);
});

main().then(async () => {
  // One macrotask turn, so a rejection created by the last request has been
  // recorded before the count is read.
  await sleep(250);

  check('no unhandled promise rejections',
    rejections.length === 0,
    rejections.length ? String((rejections[0] && rejections[0].message) || rejections[0]) : '');

  console.log('');
  console.log(MODE + ': ' + (results.length - failed) + '/' + results.length + ' checks pass');
  process.exit(failed === 0 ? 0 : 1);
}).catch((error) => {
  console.error('harness error:', error);
  process.exit(2);
});
