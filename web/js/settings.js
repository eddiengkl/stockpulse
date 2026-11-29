/*
 * StockPulse — settings.js
 *
 * The Settings view: a form for the three thresholds and the season choice,
 * painted from /api/bootstrap and sent to PUT /api/settings.
 *
 * What this file does:
 *   - fills the controls from the bootstrap payload
 *   - works out which fields differ from what the server last reported, and
 *     sends only those
 *   - shows Java's own message for a refusal, keeping what was typed
 *   - disables the form when the server says writes are blocked
 *
 * What this file does NOT do: decide whether a value is acceptable. There is no
 * range check, no "must be at least 1", and no season-name matching here. A
 * number typed into a box is sent as typed; Java's setter refuses it and Java's
 * sentence is what the person reads. Copying the rules into JavaScript would
 * create a second opinion that could disagree with the one that actually saves.
 *
 * Two season names are on purpose kept apart, because they answer different
 * questions:
 *
 *   settings.activeSeasonName  - the name the server has stored in its settings
 *                                file. It is a stored value, not a description
 *                                of what is happening today.
 *   activeSeasonName (top level) - the season the server resolved for the
 *                                current date, or null when none applies.
 *
 * They are usually the same and can legitimately differ: when seasonFromDate
 * is on, the stored name is ignored and the season is chosen by month, so a
 * stored name can be present while nothing resolves. Neither value is ever
 * guessed at from the other, and no "None" is invented for the stored name -
 * null stays visible as "not saved", which is what Java said.
 *
 * Season mode has two states and one of them has no season name of its own:
 *
 *   checkbox off - the stored name is in force. The select offers exactly the
 *                  seasons Java listed, and the name it arrived with stays
 *                  selected. There is no blank entry: Java will not store an
 *                  empty name, so offering one would be offering a refusal.
 *   checkbox on  - the months pick the season and the stored name is unused.
 *                  The select is disabled but is NOT emptied: it keeps showing
 *                  the stored name, and that name is what is sent if the box is
 *                  unticked again before saving.
 *
 * The demo date is a session-only override with a text box in dd/MM/yyyy. The
 * form sends `demoDate` only when the box differs from what the server last
 * reported, so changing a threshold leaves the date in force exactly as it was;
 * an emptied box is itself a change and sends an empty string, which Java reads
 * as "no date". The separate "In force now" line under the box is Java's
 * statement of what is in effect and is never derived from the box.
 *
 * Season month ranges are edited here too (step 12E). Each season gets two
 * month selectors and its own save button, sent to PUT /api/seasons/{name}.
 * The selectors offer exactly the twelve months Java accepts, and both are
 * always sent because that route requires both. Creating, deleting and
 * renaming seasons are not offered: the server has no route for them, and the
 * name is the route's key rather than a value.
 */

(function (global) {
  'use strict';

  var Format = global.StockPulseFormat;

  /**
   * The last settings payload received, and the request state.
   *
   * `lastSent` is the payload the server answered with the last time it was
   * asked. The comparison that decides what to send is made against it rather
   * than against the form, so a failed save (whose answer changed nothing)
   * still knows what the server holds.
   */
  /**
   * The settings the server last reported, and the ones its last answer to a
   * save contained.
   *
   * `lastSettings` is what the form is filled from and what a discard puts
   * back. `lastSent` is the baseline the next comparison is made against; it is
   * set from a save answer so that saving one field does not immediately look
   * like a second change. Both are replaced together by every bootstrap
   * payload, because a bootstrap answer is a complete statement of what the
   * server holds - there is no path that leaves the two describing different
   * moments.
   */
  var lastSettings = null;
  var lastSent = null;
  var currentSeasons = [];
  var saving = false;

  /**
   * The season save currently in flight, or null.
   *
   * It holds the name and the exact pair that was sent, so the answer can be
   * matched to the row it belongs to and a refused request can be described
   * without reading the selectors again - by then they may hold a different
   * choice. It is cleared when the round ends, so a stale answer cannot be
   * attributed to a later attempt.
   */
  var seasonRound = null;

  /**
   * The server's answers about this role, kept apart from the settings block.
   *
   * `canManage` and `writesBlocked` sit at the top of the bootstrap payload,
   * not inside `settings`. They are recorded on every render so that the
   * controls, the save path and the wording all read the same two flags.
   */
  /**
   * Why the round that followed the last save fell short, or null.
   *
   * `{ failed: ['settings'|'dashboard'|'items'], error }`, set by the caller
   * from the state's own record. It is kept rather than passed through the
   * note so that the wording is written in one place, next to the rule that a
   * save and a refresh are two facts.
   */
  var refreshFailure = null;

  var permissions = { canManage: false, writesBlocked: false };

  /** Dom ids of the three number boxes and the request field each one sends. */
  var NUMBER_FIELDS = [
    { id: 'fSetWindow', field: 'salesWindowDays' },
    { id: 'fSetMargin', field: 'safetyMarginDays' },
    { id: 'fSetHorizon', field: 'reorderHorizonDays' }
  ];

  /**
   * The twelve months, in order, as the selectors offer them.
   *
   * This is presentation only. Java stores and validates a month as the number
   * `1`..`12` (`Season.checkMonth`), and the selector's value is that same
   * number; these labels are what a person reads. The list exists so the page
   * does not depend on the browser's locale to name a month, which would let
   * the screen and the server disagree about what "10" is called.
   */
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

  /* --------------------------------------------------------------- writing */

  function setText(id, text) {
    var element = document.getElementById(id);
    if (element) {
      element.textContent = text;
    }
  }

  /** Writes a value Java may have sent as null. */
  function setValueOrAbsent(id, value, absentText) {
    var element = document.getElementById(id);
    if (!element) {
      return;
    }
    if (value === null || value === undefined || value === '') {
      element.textContent = absentText;
      element.classList.add('is-unset');
    } else {
      element.textContent = Format.textOrEmpty(value);
      element.classList.remove('is-unset');
    }
  }

  /* ----------------------------------------------------------------- render */

  /**
   * Fills the view from the bootstrap payload.
   *
   * `data` is the whole payload: the settings live in `data.settings`, the
   * resolved season at the top level, the season list in `data.seasons`, and
   * `data.canManage` / `data.writesBlocked` decide whether the form is usable.
   *
   * This is only called at the two moments when re-filling the boxes is right:
   * a new bootstrap (startup or a role change) and the bootstrap that follows
   * a save. Nothing else re-renders the form, so an unsaved edit can never be
   * overwritten by a background refresh.
   */
  function render(data) {
    if (!data) {
      return;
    }

    var settings = data.settings;
    if (!settings) {
      // Java always sends this block; if it is missing the view says so
      // rather than showing numbers from nowhere.
      setText('settingsNote', 'The server did not send its settings.');
      return;
    }

    lastSettings = settings;
    lastSent = settings;
    currentSeasons = data.seasons || [];

    // While the form is locked mid-round the editable controls are left exactly
    // as they are: this answer arrived while the round was still running, and
    // re-filling the boxes now would overwrite whatever is on screen a moment
    // before the person could react to it. The read-only statements around them
    // (the resolved season, the demo date, the ranges) are painted as usual -
    // they are not editable, so repainting them loses nothing.
    if (!saving) {
      fillNumbers(settings);
      fillSeasonSelect(settings, data.seasons);
      renderSeasonMode(settings);
    }
    renderResolved(data.activeSeasonName);
    // `!saving` becomes `fillBox`: the read-only effective date is always
    // repainted, the editable box only when the form is not mid-round.
    renderDemoDate(settings, !saving);
    // The season rows follow the same rule as the number boxes: their saved
    // range is always repainted, their selectors only when the form is idle.
    renderSeasonRanges(data.seasons, !saving);

    // The permissions come from the same payload, so the form's state is
    // never a step behind the server's view of this role.
    renderAvailability(data);
    renderNote();
  }

  /**
   * One number box, unless the person is working in it.
   *
   * While the form is locked (`saving`) nothing is written here at all: the
   * round that follows a save re-fills from the server, and writing over a
   * control that is momentarily disabled would still be writing over a value
   * the person put there. When the form is idle the boxes are re-filled
   * freely, because that is a fresh statement of what the server holds.
   */
  function fillNumbers(settings) {
    if (saving) {
      return;
    }
    for (var i = 0; i < NUMBER_FIELDS.length; i++) {
      var element = document.getElementById(NUMBER_FIELDS[i].id);
      if (element) {
        var value = settings[NUMBER_FIELDS[i].field];
        element.value = (value === null || value === undefined) ? '' : String(value);
      }
    }
  }

  /**
   * The stored-name select, built from Java's list.
   *
   * Every option is a season Java named. When the stored name is not in that
   * list, it is added as a first option marked as unknown, and the select is
   * left on it: showing a different season as selected would claim the server
   * had stored something it did not. The value sent is still Java's name, so
   * leaving it alone sends nothing at all.
   */
  function fillSeasonSelect(settings, seasons) {
    var select = document.getElementById('fSetSeason');
    if (!select) {
      return;
    }

    var list = seasons || [];
    var stored = settings.activeSeasonName;
    select.innerHTML = '';

    var known = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i].name === stored) {
        known = true;
      }
    }

    if (stored !== null && stored !== undefined && stored !== '' && !known) {
      select.appendChild(optionFor(stored, stored + ' (not in the season list)', true));
    }

    for (var j = 0; j < list.length; j++) {
      select.appendChild(optionFor(list[j].name,
        list[j].name + ' (' + list[j].monthRange + ')', false));
    }

    if (stored !== null && stored !== undefined && stored !== '') {
      select.value = stored;
    }
  }

  function optionFor(value, text, isUnlisted) {
    var option = document.createElement('option');
    option.value = value;
    option.textContent = text;
    if (isUnlisted) {
      option.className = 'is-unset';
    }
    return option;
  }

  /**
   * The mode indicator, the checkbox and the select's availability.
   *
   * The flag on screen is always the server's, never the checkbox: while a
   * save is in flight and after one fails, the statement of which rule is in
   * force has to be the one Java last reported.
   *
   * The checkbox follows the payload, because this is only called at moments
   * when the payload is the truth: a bootstrap (startup or role change) and
   * the answer that follows a save, both of which the form is locked for. A
   * background refresh cannot reach this function while a round is running,
   * so a tick the person made is never overwritten by an older answer.
   */
  function renderSeasonMode(settings) {
    var fromDate = settings.seasonFromDate === true;
    var checkbox = document.getElementById('fSetSeasonFromDate');

    if (checkbox) {
      checkbox.checked = fromDate;
    }

    setValueOrAbsent('setSeasonMode', fromDate ? 'From the date' : 'From the stored name');
    setText('setSeasonModeHint', fromDate
      ? 'The server picks the season by the month of the effective date, so the stored name below is not in use.'
      : 'The server uses the stored name below. A season chosen by month is not in use.');

    var hint = document.getElementById('fSetSeasonHint');
    if (hint) {
      hint.textContent = fromDate
        ? 'Not in use while the season is chosen from the date. The stored name is kept, and is sent again if you untick the box.'
        : 'The season the server should use.';
    }

    syncSeasonControl();
  }

  /**
   * Which season controls accept input.
   *
   * Ticking the box turns the select off but leaves it showing the stored
   * name, so unticking restores exactly what was there. The checkbox itself
   * follows the same permission rules as the rest of the form.
   */
  function syncSeasonControl() {
    var select = document.getElementById('fSetSeason');
    var checkbox = document.getElementById('fSetSeasonFromDate');
    // `saving` is part of the rule: the checkbox is one of the controls the
    // round locks, and the select is only reachable when the checkbox is.
    var editable = canEdit() && !saving;

    if (checkbox) {
      checkbox.disabled = !editable;
    }
    if (select) {
      select.disabled = !editable || (checkbox ? checkbox.checked : false);
    }
  }

  /** The resolved season, from the top level of the payload. */
  function renderResolved(name) {
    setValueOrAbsent('setSeasonResolved', name, 'No season applies today');
  }

  /**
   * The demo date: the editable box, and the server's effective date beneath it.
   *
   * These are deliberately two separate statements. `#setDemoDate` is what Java
   * says is in force - it is painted from `isDemoDate` and `demoDate` and is
   * never derived from the box, so a half-typed date cannot appear to be live.
   * The box holds the text that would be sent; it is filled from the same
   * payload but is not what the read-only line reports.
   *
   * `fillBox` is false on the refresh that answers a save while the form is
   * still locked, for the same reason the number boxes are left alone: the
   * round must not overwrite what is on screen before the person can react.
   */
  function renderDemoDate(settings, fillBox) {
    if (settings.isDemoDate) {
      setValueOrAbsent('setDemoDate', settings.demoDate, 'Demo date is on but no date was sent');
    } else {
      setValueOrAbsent('setDemoDate', null, 'Not set - the real date is in use');
    }

    if (fillBox === false) {
      return;
    }
    var box = document.getElementById('fSetDemoDate');
    if (box) {
      // Java sends `demoDate` as null when no override is in force, and the
      // empty box is the same statement in the form's own terms.
      box.value = (settings.demoDate === null || settings.demoDate === undefined)
        ? '' : String(settings.demoDate);
    }
  }

  /**
   * The season ranges, using Java's own wording for each one.
   *
   * `monthRange` and `monthCount` are computed in Java, so they are printed
   * rather than rebuilt here.
   *
   * Each season is followed by two month selectors and its own save button.
   * The selectors offer exactly the twelve months Java accepts, and the values
   * sent are the month numbers `1`..`12` - the same numbers `Season` stores.
   * Nothing here decides whether the pair is acceptable: a season that ends
   * before it starts wraps past December, and the page must not "correct" that,
   * so the pair is sent as chosen and Java answers.
   *
   * `fillBoxes` is false during the round that follows a save, for the same
   * reason the number boxes are left alone then: repainting a selector while
   * the form is locked would replace a choice with the server's older one a
   * moment before the person could react.
   */
  function renderSeasonRanges(seasons, fillBoxes) {
    var holder = document.getElementById('setSeasonRows');
    if (!holder) {
      return;
    }

    if (!seasons || seasons.length === 0) {
      holder.textContent = 'No seasons are defined.';
      holder.className = 'season-rows is-unset';
      return;
    }
    holder.className = 'season-rows';

    // The rows are rebuilt only when the set of season names changed, so a
    // repaint after a save does not throw away a selector the person is
    // holding, and the elements keep their listeners.
    var sameNames = holder.children.length === seasons.length;
    for (var n = 0; sameNames && n < seasons.length; n++) {
      if (holder.children[n].getAttribute('data-season') !== seasons[n].name) {
        sameNames = false;
      }
    }
    if (!sameNames) {
      clearChildren(holder);
      for (var b = 0; b < seasons.length; b++) {
        holder.appendChild(buildSeasonRow(seasons[b]));
      }
    }

    for (var i = 0; i < seasons.length; i++) {
      paintSeasonRow(seasons[i], fillBoxes !== false);
    }
  }

  /** One season's editor: its name, Java's saved range, and the two selectors. */
  function buildSeasonRow(season) {
    var row = document.createElement('div');
    row.className = 'season-row';
    row.setAttribute('data-season', season.name);

    var head = document.createElement('div');
    head.className = 'season-row-head';

    var name = document.createElement('span');
    name.className = 'season-name';
    var saved = document.createElement('span');
    saved.className = 'season-saved';
    saved.setAttribute('data-role', 'saved');
    head.appendChild(name);
    head.appendChild(saved);

    var controls = document.createElement('div');
    controls.className = 'season-controls';

    controls.appendChild(buildMonthPick(season.name, 'start'));
    controls.appendChild(buildMonthPick(season.name, 'end'));

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn-quiet';
    button.id = seasonButtonId(season.name);
    button.setAttribute('data-season-save', season.name);
    button.textContent = 'Save range';
    button.disabled = true;
    button.addEventListener('click', function () {
      saveSeasonRange(season.name);
    });
    controls.appendChild(button);

    row.appendChild(head);
    row.appendChild(controls);
    return row;
  }

  /** A labelled month selector. `which` is "start" or "end". */
  function buildMonthPick(seasonName, which) {
    var wrap = document.createElement('label');
    wrap.className = 'season-pick';

    var caption = document.createElement('span');
    caption.className = 'season-pick-label';
    caption.textContent = (which === 'start') ? 'Start month' : 'End month';

    var select = document.createElement('select');
    select.className = 'input-clean';
    select.id = monthPickId(seasonName, which);
    select.setAttribute('data-season-pick', which);
    select.disabled = true;

    for (var m = 0; m < MONTHS.length; m++) {
      var option = document.createElement('option');
      // The value is the month number Java stores, one-based.
      option.value = String(m + 1);
      option.textContent = MONTHS[m];
      select.appendChild(option);
    }

    select.addEventListener('change', function () {
      onSeasonEdited(seasonName);
    });

    wrap.appendChild(caption);
    wrap.appendChild(select);
    return wrap;
  }

  /** Writes one row's name, the server's saved range, and (optionally) the pickers. */
  function paintSeasonRow(season, fillBoxes) {
    var row = seasonRow(season.name);
    if (!row) {
      return;
    }

    var name = row.querySelector('.season-name');
    if (name) {
      name.textContent = season.name;
    }

    // Java's own words for the range it holds. Printed, never rebuilt: "May"
    // for a one-month season and "Oct - Feb" for one that wraps, exactly as
    // `Season.monthRangeText` wrote them.
    var saved = row.querySelector('[data-role="saved"]');
    if (saved) {
      saved.textContent = season.monthRange + '  \u00b7  '
        + Format.count(season.monthCount) + ' month'
        + (season.monthCount === 1 ? '' : 's');
    }

    if (!fillBoxes) {
      return;
    }
    setMonthPick(season.name, 'start', season.startMonth);
    setMonthPick(season.name, 'end', season.endMonth);
  }

  function setMonthPick(seasonName, which, month) {
    var select = document.getElementById(monthPickId(seasonName, which));
    if (select) {
      select.value = (month === null || month === undefined) ? '' : String(month);
    }
  }

  function monthPickId(seasonName, which) {
    return 'fSeason_' + which + '_' + seasonName;
  }

  function seasonButtonId(seasonName) {
    return 'fSeasonSave_' + seasonName;
  }

  function seasonRow(seasonName) {
    var holder = document.getElementById('setSeasonRows');
    if (!holder) {
      return null;
    }
    for (var i = 0; i < holder.children.length; i++) {
      if (holder.children[i].getAttribute('data-season') === seasonName) {
        return holder.children[i];
      }
    }
    return null;
  }

  function clearChildren(element) {
    while (element.firstChild) {
      element.removeChild(element.firstChild);
    }
  }

  /**
   * What one season's editor differs from, in the route's field names.
   *
   * The comparison is against the payload the server last answered with, so a
   * refused attempt leaves the baseline where the server holds it. Both fields
   * are always included: `PUT /api/seasons/{name}` requires both, so sending
   * only the changed one would be refused for a missing field rather than for
   * what the person meant.
   */
  function seasonFields(seasonName) {
    var season = seasonByName(seasonName);
    var startBox = document.getElementById(monthPickId(seasonName, 'start'));
    var endBox = document.getElementById(monthPickId(seasonName, 'end'));
    if (!season || !startBox || !endBox) {
      return null;
    }
    return {
      startMonth: startBox.value,
      endMonth: endBox.value,
      start: Number(startBox.value) !== season.startMonth,
      end: Number(endBox.value) !== season.endMonth
    };
  }

  function seasonByName(seasonName) {
    for (var i = 0; i < currentSeasons.length; i++) {
      if (currentSeasons[i].name === seasonName) {
        return currentSeasons[i];
      }
    }
    return null;
  }

  /** True when at least one season's selectors differ from what the server holds. */
  function anySeasonDirty() {
    var seasons = currentSeasons || [];
    for (var i = 0; i < seasons.length; i++) {
      var fields = seasonFields(seasons[i].name);
      if (fields && (fields.start || fields.end)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Called when one season's selectors change.
   *
   * The row that changed decides only its own button; the note underneath is
   * about the threshold form, so it is only re-said when no season row is
   * waiting to be sent. Saying "Ready to save: 2 changed fields" because two
   * months were picked would describe a request this form is not going to
   * make - the ranges are sent per season, by their own buttons.
   */
  function onSeasonEdited() {
    applySeasonButtonState();
    if (anySeasonDirty()) {
      setNote('A season range has been changed. Save it with the button beside it, '
        + 'or Reset to put every season back to what the server holds.', '');
      return;
    }
    onFormChanged();
  }

  /** Each row's button is live only when that row has a change to send. */
  function applySeasonButtonState() {
    var seasons = currentSeasons || [];
    var editable = canEdit() && !saving;
    for (var i = 0; i < seasons.length; i++) {
      var button = document.getElementById(seasonButtonId(seasons[i].name));
      if (!button) {
        continue;
      }
      var fields = seasonFields(seasons[i].name);
      var changed = !!(fields && (fields.start || fields.end));
      button.disabled = !editable || !changed;
      button.textContent = changed ? 'Save range' : 'Range saved';
    }
  }

  /* ----------------------------------------------------------- permissions */

  /** True when the server said this role may change settings and saving works. */
  function canEdit() {
    return permissions.canManage && !permissions.writesBlocked;
  }

  /**
   * Applies `canManage` and `writesBlocked` to every control.
   *
   * A blocked server is what the last failed save left behind; the form says so
   * and refuses to send rather than letting someone fill it in and be told
   * again. `writesBlocked` is Java's flag, echoed by bootstrap, and it is the
   * only thing that turns the form off for this reason.
   */
  function renderAvailability(data) {
    permissions.canManage = data.canManage === true;
    permissions.writesBlocked = data.writesBlocked === true;

    // Three things decide whether a control accepts input: the role, the
    // server's write block, and whether a save-then-refresh round is running.
    // They are applied in one place so the controls cannot end up enabled by
    // one rule and disabled by another. `applyControlState` already includes
    // `saving`, so the round cannot be unlocked by a payload arriving mid-way.
    applyControlState();

    if (saving) {
      // The labels still say "Saving…" even though the values may have been
      // re-filled by this payload.
      setSaving(true);
    }

    var blocked = document.getElementById('settingsBlocked');
    if (blocked) {
      blocked.hidden = !permissions.writesBlocked;
    }

    var reason = !permissions.canManage
      ? 'Changing settings needs the Manager role.'
      : (permissions.writesBlocked
        ? 'Saving is blocked until the data files are recovered, so this form cannot be sent.'
        : '');
    setText('settingsReason', reason);
  }

  /** Every control the form owns, except the season select (handled separately). */
  function formControls() {
    var found = [];
    var ids = ['fSetWindow', 'fSetMargin', 'fSetHorizon', 'fSetDemoDate',
      'settingsSave', 'settingsReset'];
    for (var i = 0; i < ids.length; i++) {
      var element = document.getElementById(ids[i]);
      if (element) {
        found.push(element);
      }
    }
    return found;
  }

  /**
   * Every season editor control, gathered from the document rather than a list
   * of ids: the rows are built from Java's season list, so their ids depend on
   * the season names.
   *
   * They are returned by attribute, so a row added by a later bootstrap is
   * included without this function being told about it.
   */
  function seasonControls() {
    var found = [];
    var picks = document.querySelectorAll('#setSeasonRows [data-season-pick]');
    for (var i = 0; i < picks.length; i++) {
      found.push(picks[i]);
    }
    var buttons = document.querySelectorAll('#setSeasonRows [data-season-save]');
    for (var b = 0; b < buttons.length; b++) {
      found.push(buttons[b]);
    }
    return found;
  }

  /* ------------------------------------------------------------------- note */

  /**
   * The closing line, in its resting state.
   *
   * After a save, the message that comes back replaces this text; this is what
   * is said when nothing has been answered yet. It states what the values are
   * and what the form does and does not touch.
   */
  function renderNote() {
    if (saving) {
      return;
    }
    setText('settingsNote', restingNote());
  }

  /** The sentence the note shows when there is no answer to report. */
  function restingNote() {
    if (!permissions.canManage) {
      return 'These values decide how every figure on the dashboard and in the inventory is computed. '
        + 'Changing them needs the Manager role, so they are read-only here.';
    }
    if (permissions.writesBlocked) {
      return 'Saving is blocked by the server until the data files are recovered. '
        + 'The values shown are the ones it is still using.';
    }
    return 'Only the fields you change are sent, and the server checks every value. '
      + 'The demo date applies to this session only and returns to the real date when the server restarts.';
  }

  /* ------------------------------------------------------------------ save */

  /**
   * The fields that differ from the last payload the server answered with.
   *
   * Only differences are sent, because `PUT /api/settings` changes exactly the
   * fields present and leaves the rest alone. Sending an unchanged number
   * would be harmless but pointless; sending an unchanged season name would
   * re-assert a stored value the server already has.
   *
   * The numbers are compared as typed text against the value Java sent. A box
   * left empty is not compared away: an empty box is sent as an empty string so
   * Java answers "The field ... is required" rather than silently keeping the
   * old number, which would look like a save that did nothing.
   */
  function changedFields() {
    var fields = {};
    var base = lastSent || lastSettings || {};

    for (var i = 0; i < NUMBER_FIELDS.length; i++) {
      var spec = NUMBER_FIELDS[i];
      var element = document.getElementById(spec.id);
      if (!element) {
        continue;
      }
      var typed = element.value.trim();
      var stored = base[spec.field];
      var storedText = (stored === null || stored === undefined) ? '' : String(stored);
      if (typed !== storedText) {
        fields[spec.field] = typed;
      }
    }

    var select = document.getElementById('fSetSeason');
    var checkbox = document.getElementById('fSetSeasonFromDate');
    var baseFrom = base.seasonFromDate === true;

    // The select is disabled while the date is in force, but its value is the
    // stored name. It is sent only when it differs, so unticking the box and
    // saving sends the name that was already stored - harmless and explicit -
    // while ticking it alone sends only the flag.
    if (select && select.value !== (base.activeSeasonName === null
      || base.activeSeasonName === undefined ? '' : String(base.activeSeasonName))) {
      fields.activeSeasonName = select.value;
    }

    if (checkbox && checkbox.checked !== baseFrom) {
      fields.seasonFromDate = checkbox.checked ? '1' : '0';
    }

    // The demo date is sent only when the box was actually edited. This is the
    // rule that keeps a threshold save from disturbing the date in force: the
    // key is absent from the body, so Java's `body.has("demoDate")` is false and
    // it leaves the session date alone. An emptied box is a real change too, and
    // sends the empty string - Java reads that as "no date" - rather than
    // omitting the key, which would mean "leave it as it is".
    var demoBox = document.getElementById('fSetDemoDate');
    if (demoBox) {
      var typedDate = demoBox.value.trim();
      var storedDate = (base.demoDate === null || base.demoDate === undefined)
        ? '' : String(base.demoDate);
      if (typedDate !== storedDate) {
        fields.demoDate = typedDate;
      }
    }

    return fields;
  }

  /** True when nothing on the form differs from what the server holds. */
  function isDirty() {
    return Object.keys(changedFields()).length > 0;
  }

  /**
   * Called when the Save button is pressed.
   *
   * Sends only the fields that differ and hands them to app.js, which owns the
   * request. A form with nothing changed sends nothing: `PUT /api/settings`
   * with an empty body would report "Settings saved" for a request that
   * changed nothing, which reads as a save that silently failed.
   *
   * The form is locked for the whole round that follows the save, not just for
   * the PUT: `setSaving(true)` here disables every control, and nothing
   * re-enables them until `renderSaved` runs, which is when bootstrap, the
   * dashboard and the item list have all finished or failed. The reason is in
   * `setSaving`: that round re-fills this form, so an edit accepted during it
   * would be painted over without a word.
   */
  function save() {
    if (saving || !canEdit()) {
      return;
    }
    var fields = changedFields();
    if (Object.keys(fields).length === 0) {
      // Nothing to send. The note goes back to the resting sentence rather
      // than saying "nothing was sent", because that phrased it as an answer
      // when no question was asked - and leaving the previous "Settings
      // saved." there would read as a second save.
      setNote(restingNote(), '');
      return;
    }
    setSaving(true);
    if (global.StockPulseAppSaveSettings) {
      global.StockPulseAppSaveSettings(fields);
    } else {
      // Nothing to hand the request to. Unlocking is the only honest thing to
      // do: leaving the form disabled with no request behind it would look
      // like a save that never answers.
      setSaving(false);
    }
  }

  /** Puts the form back to what the server last reported. */
  function reset() {
    if (!lastSettings || saving) {
      return;
    }
    fillNumbers(lastSettings);
    fillSeasonSelect(lastSettings, currentSeasons);
    renderSeasonMode(lastSettings);
    renderDemoDate(lastSettings);
    renderSeasonRanges(currentSeasons, true);
    applySeasonButtonState();
    setNote(previewNote(), '');
  }

  /**
   * Saves one season's month range.
   *
   * Both months are always sent, because the route requires both. Nothing is
   * checked here beyond "is there a change to send": `13` cannot be chosen and
   * `abc` cannot be chosen either, because the selector only offers the twelve
   * months - but whether a chosen pair is acceptable is still Java's answer,
   * and a wrap (start after end) is a normal choice, not one to "fix".
   *
   * The whole form is locked for the round, not just this row: the bootstrap
   * that follows a save repaints every season from the server, so a change
   * accepted in another row during the round would be painted over without a
   * word. The same rule 12C applied to the number boxes applies to the seasons.
   */
  function saveSeasonRange(seasonName) {
    if (saving || !canEdit()) {
      return;
    }
    var fields = seasonFields(seasonName);
    if (!fields || (!fields.start && !fields.end)) {
      return;
    }

    seasonRound = {
      name: seasonName,
      fields: { startMonth: fields.startMonth, endMonth: fields.endMonth }
    };
    setSaving(true);
    if (global.StockPulseAppSaveSeason) {
      global.StockPulseAppSaveSeason(seasonName, seasonRound.fields);
    } else {
      seasonRound = null;
      setSaving(false);
    }
  }

  /* -------------------------------------------------------------- responses */

  /**
   * A save succeeded.
   *
   * `data` is `PUT /api/settings`'s payload: a message from Java and the
   * settings it now holds. `bootstrap` is the quiet bootstrap answer that
   * followed, when it arrived; it is what the mode indicator and the resolved
   * season are stated from, because those are bootstrap facts.
   *
   * `refreshFailed` separates the two facts that must never be merged: the
   * settings were saved, and the display could not be re-read. The sentence
   * says both, in that order.
   *
   * `finished` says whether the round that followed the save is over. It is
   * false when this is the answer to the PUT alone - the save is known, the
   * dashboard and the item list are still being re-read - and the form stays
   * locked until it is true. Unlocking on the PUT's answer would reopen the
   * boxes a moment before the bootstrap answer paints them, which is exactly
   * the window where a keystroke gets silently replaced.
   */
  function renderSaved(data, bootstrap, refreshFailed, failure, finished) {
    var message = (data && data.message) ? data.message : 'Settings saved.';
    refreshFailure = failure || null;

    if (data && data.settings) {
      // The save response is the server's own account of what it now holds, so
      // it becomes the baseline the next comparison is made against. Doing this
      // before `render` means the bootstrap that follows (when there is one)
      // cannot move the baseline backwards to a staler payload.
      lastSent = data.settings;
      lastSettings = data.settings;
    }

    if (bootstrap) {
      // `render` re-fills from the payload and re-applies the control state.
      // While `saving` is still true it leaves the editable controls untouched,
      // which is what is wanted when this is not the end of the round.
      render(bootstrap);
    } else if (data && data.settings) {
      // Without a bootstrap answer the mode is still the server's: the settings
      // block in the save response carries the flag it stored. `!saving` is
      // passed so the read-only line is painted now and the box is not.
      renderSeasonMode(data.settings);
      renderDemoDate(data.settings, !saving);
    }

    if (finished) {
      // The round is over, so the controls come back - and they come back
      // showing what the server now holds. `render` above skipped them while
      // `saving` was true, so the re-fill happens here, with the flag cleared.
      // This is not a silent overwrite of someone's edit: the controls were
      // disabled for the whole round, so any text in them was never sent and
      // was never accepted. Showing it still staged would offer to save a value
      // the server has already answered about.
      setSaving(false);
      var shown = (bootstrap && bootstrap.settings) || (data && data.settings);
      if (shown) {
        fillNumbers(shown);
        fillSeasonSelect(shown, (bootstrap && bootstrap.seasons) || currentSeasons);
        renderSeasonMode(shown);
        renderDemoDate(shown);
      }
    }

    if (refreshFailed) {
      // The save and the shortfall are two facts, and both are said. Java's own
      // message comes first because it is the one that is certainly true; the
      // second sentence names what is stale rather than blaming the save.
      setNote(message + ' ' + refreshShortfall(), 'error');
    } else {
      setNote(message, 'ok');
    }
  }

  /**
   * The sentence naming what could not be re-read.
   *
   * A round is a success only when bootstrap, the dashboard and the item list
   * all answered, so a shortfall can be any one of them. Naming the part that
   * failed is what stops "the other views could not be re-read" from being said
   * when the truth is that only the dashboard did not answer.
   */
  function refreshShortfall() {
    var names = [];
    var labels = (refreshFailure && refreshFailure.failed) || [];

    for (var i = 0; i < labels.length; i++) {
      if (labels[i] === 'settings') {
        names.push('the settings');
      } else if (labels[i] === 'dashboard') {
        names.push('the dashboard figures');
      } else if (labels[i] === 'items') {
        names.push('the inventory list');
      }
    }

    if (names.length === 0) {
      return 'The views that follow the settings could not be re-read, so they may still show the '
        + 'previous figures until the page is reloaded.';
    }

    var which;
    if (names.length === 1) {
      which = names[0];
    } else if (names.length === 2) {
      which = names[0] + ' and ' + names[1];
    } else {
      which = names[0] + ', ' + names[1] + ' and ' + names[2];
    }

    return 'The settings were saved, but ' + which + ' could not be re-read, so '
      + (names.length === 1 ? 'it may still show' : 'they may still show')
      + ' the previous figures until the page is reloaded.';
  }

  /**
   * A save was refused with a 400.
   *
   * Nothing on the form is cleared or replaced: the values typed are the ones
   * that were refused, and correcting one of them is the point. Java's message
   * is shown as sent, with the field name API.js appended when there is one.
   */
  function renderRejected(error) {
    setSaving(false);
    setNote(messageOf(error, 'The server did not accept these settings.'), 'error');
  }

  /**
   * A save failed with a 503 because writes are blocked.
   *
   * Java's message is the one shown. `writesBlocked` is then read from the
   * server rather than assumed: the flag arrives in the error detail this
   * request already carries, so the form turns itself off without a second
   * request and without retrying the write. `markBlocked` is called by app.js
   * once it has the flag.
   */
  function renderBlocked(error, writesBlocked) {
    setSaving(false);
    if (writesBlocked) {
      permissions.writesBlocked = true;
      // Same rule as everywhere else: the block is recorded, then the controls
      // are set from all three inputs at once.
      applyControlState();
      var blocked = document.getElementById('settingsBlocked');
      if (blocked) {
        blocked.hidden = false;
      }
    }
    setNote(messageOf(error, 'The settings could not be saved.'), 'error');
  }

  /**
   * A season range save succeeded.
   *
   * `data` is `PUT /api/seasons/{name}`'s payload: Java's message and the one
   * season it now holds. The seasons block in that answer becomes the local
   * baseline for that row, so the row does not keep offering to save a range
   * the server has already taken. `bootstrap` is the re-read that followed,
   * when it arrived; it replaces the whole list.
   *
   * The note is written from Java's message in both cases - it names the
   * season and the range it now covers, which is the fact that matters.
   */
  function renderSeasonSaved(data, bootstrap, refreshFailed, failure, finished) {
    var message = (data && data.message) ? data.message : 'The season was saved.';
    refreshFailure = failure || null;

    // Which season the note is about. Read here, at the top of the first
    // answer, because app.js clears the round once the re-read is over and the
    // shortfall sentence is written after that.
    var savedName = (data && data.season && data.season.name)
      ? data.season.name
      : (seasonRound ? seasonRound.name : 'the season');

    if (data && data.season) {
      adoptSeason(data.season);
    }

    if (bootstrap) {
      render(bootstrap);
    } else if (data && data.season) {
      // No bootstrap answer: the save's own season is enough to repaint that
      // row and its saved-range line. The other rows are left as they are -
      // their months did not change, so there is nothing to say about them.
      paintSeasonRow(seasonByName(data.season.name) || data.season, !saving);
    }

    if (finished) {
      setSaving(false);
      renderSeasonRanges((bootstrap && bootstrap.seasons) || currentSeasons, true);
      applySeasonButtonState();
    }

    if (refreshFailed) {
      setNote(message + ' ' + seasonShortfall(savedName), 'error');
    } else {
      setNote(message, 'ok');
    }
  }

  /**
   * Puts Java's answer for one season into the local baseline.
   *
   * The baseline is what the next comparison is made against, so it has to be
   * the server's values, not the ones that were typed. Derived fields
   * (`monthRange`, `monthCount`) are replaced too, so the saved-range line
   * never shows a range Java did not compute.
   */
  function adoptSeason(saved) {
    for (var i = 0; i < currentSeasons.length; i++) {
      if (currentSeasons[i].name === saved.name) {
        currentSeasons[i] = {
          name: saved.name,
          startMonth: saved.startMonth,
          endMonth: saved.endMonth,
          monthRange: saved.monthRange,
          monthCount: saved.monthCount
        };
        return;
      }
    }
    // A season the page had not been told about yet: keep Java's list order by
    // appending, rather than dropping the answer on the floor.
    currentSeasons.push(saved);
  }

  /** The sentence naming what could not be re-read after a season save. */
  function seasonShortfall(what) {
    var labels = (refreshFailure && refreshFailure.failed) || [];
    var names = [];
    for (var i = 0; i < labels.length; i++) {
      if (labels[i] === 'settings') {
        names.push('the season list and the resolved season');
      } else if (labels[i] === 'dashboard') {
        names.push('the dashboard figures');
      } else if (labels[i] === 'items') {
        names.push('the inventory list');
      }
    }
    var subject = what || (seasonRound ? seasonRound.name : 'the season');

    if (names.length === 0) {
      return 'The range for ' + subject + ' was saved, but the views that use it could not be '
        + 're-read, so they may still show the previous season until the page is reloaded.';
    }
    var which;
    if (names.length === 1) {
      which = names[0];
    } else if (names.length === 2) {
      which = names[0] + ' and ' + names[1];
    } else {
      which = names[0] + ', ' + names[1] + ' and ' + names[2];
    }
    return 'The range for ' + subject + ' was saved, but ' + which + ' could not be re-read, so '
      + (names.length === 1 ? 'it may still show' : 'they may still show')
      + ' the previous season until the page is reloaded.';
  }

  /**
   * A season save was refused.
   *
   * Nothing is put back: the selectors keep what was chosen. They can only hold
   * a month Java accepts as a number, so a refusal here is about the pair or
   * about the season - and Java's sentence says which. The row's button stays
   * live, because the change is still unsent.
   */
  function renderSeasonRejected(error) {
    setSaving(false);
    applySeasonButtonState();
    setNote(messageOf(error, 'The server did not accept this range.'), 'error');
  }

  /** Shown if bootstrap itself could not be loaded: nothing is editable. */
  function renderFailure(message) {
    permissions.canManage = false;
    permissions.writesBlocked = false;
    renderAvailability({ canManage: false, writesBlocked: false });
    setNote(message, 'error');
  }

  function messageOf(error, fallback) {
    return (error && error.describe) ? error.describe() : fallback;
  }

  /** Writes the note. `tone` is '', 'ok' or 'error'. */
  function setNote(text, tone) {
    var note = document.getElementById('settingsNote');
    if (!note) {
      return;
    }
    note.textContent = text || '';
    note.className = 'settings-note' + (tone ? ' is-' + tone : '');
  }

  /**
   * Marks the form busy or idle.
   *
   * `busy` is true from the moment Save is pressed until the round that
   * follows the save has finished - not merely until the PUT is answered.
   * While it is true every control the form owns is disabled (see
   * `renderAvailability`): the number boxes, the season select, the checkbox,
   * Save and Reset. That is deliberate. The refresh that follows a save
   * re-fills this form from the server's answer, so a keystroke accepted while
   * it is in flight would be silently replaced when that answer is painted -
   * the edit would vanish with no explanation. Locking the form for the whole
   * round means there is no such moment: what is on screen is what the server
   * last said, and the next edit starts from there.
   */
  function setSaving(busy) {
    saving = busy;
    var button = document.getElementById('settingsSave');
    if (button) {
      button.disabled = busy || !canEdit();
      button.textContent = busy ? 'Saving\u2026' : 'Save changes';
    }
    var resetBox = document.getElementById('settingsReset');
    if (resetBox) {
      resetBox.disabled = busy || !canEdit();
    }
    // The fields follow the same rule. `renderAvailability` owns the combined
    // answer (permissions, the write block and this flag); it is called from
    // both callers so the state is never left half-applied.
    applyControlState();
  }

  /** Disables or enables every control from permissions, the block and `saving`. */
  function applyControlState() {
    var editable = canEdit() && !saving;
    var elements = formControls();
    for (var i = 0; i < elements.length; i++) {
      elements[i].disabled = !editable;
    }
    var seasonElements = seasonControls();
    for (var s = 0; s < seasonElements.length; s++) {
      seasonElements[s].disabled = !editable;
    }
    // The per-row buttons have a second condition - their own row must hold a
    // change - so they are decided by the function that owns that rule, after
    // the lock has been applied.
    applySeasonButtonState();
    syncSeasonControl();
  }

  /* -------------------------------------------------------------- wiring */

  /** One place to say "the form may have changed". Called by app.js. */
  function onFormChanged() {
    if (!canEdit() || saving) {
      return;
    }
    setNote(previewNote(), '');
  }

  /** What the next save would send, said before it is sent. */
  function previewNote() {
    var fields = changedFields();
    var names = Object.keys(fields);
    if (names.length === 0) {
      return restingNote();
    }
    return 'Ready to save: ' + names.length + ' changed field'
      + (names.length === 1 ? '' : 's') + '. Only those are sent.';
  }

  global.StockPulseSettings = {
    render: render,
    renderFailure: renderFailure,
    renderSaved: renderSaved,
    renderSeasonSaved: renderSeasonSaved,
    renderRejected: renderRejected,
    renderSeasonRejected: renderSeasonRejected,
    renderBlocked: renderBlocked,
    save: save,
    saveSeasonRange: saveSeasonRange,
    reset: reset,
    isDirty: isDirty,
    changedFields: changedFields,
    onFormChanged: onFormChanged,
    syncSeasonControl: syncSeasonControl,
    seasonRoundName: function () {
      return seasonRound ? seasonRound.name : null;
    },
    endSeasonRound: function () {
      seasonRound = null;
    },
    isSaving: function () {
      return saving;
    }
  };
}(window));
