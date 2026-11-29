/*
 * StockPulse — app.js
 *
 * Startup, the demo role picker, the displayed date, the view switcher and
 * the wiring for each screen's controls.
 *
 * What this file does:
 *   - loads GET /api/bootstrap on startup and keeps the answer in state.js
 *   - enables the Manager / Staff picker and re-fetches bootstrap when it changes
 *   - writes the effective date into the top bar, using today.text and
 *     today.weekday exactly as Java formatted them
 *   - switches between the four views, which are already laid out in the shell
 *   - loads the dashboard payload and the advisor briefing (step 3)
 *   - loads GET /api/items and wires the inventory toolbar (step 4)
 *   - opens the item detail drawer from a row and wires its close paths
 *     (step 5)
 *   - wires sales, undo-sale, delivery and waste recording inside the drawer,
 *     and the Add Item and Edit Item modals (steps 6 to 10)
 *   - loads GET /api/activity when the Activity view is opened (step 11)
 *   - prints the Settings view from the bootstrap payload (step 12A)
 *   - wires the Settings form: three thresholds and the season choice, saved
 *     with PUT /api/settings (step 12C)
 *
 * What this file does NOT do: decide any figure. It picks which values to
 * send to Java and hands the answers to the renderers. There is no arithmetic
 * and no filtering here.
 *
 * The Settings form sends only the fields that changed and lets Java validate
 * them. After a successful save, bootstrap, the dashboard and the item list
 * are re-read quietly; the AI briefing is not re-requested. The Add Item and
 * Edit Item controls are live for a Manager and stay disabled for Staff, who
 * Java refuses anyway.
 */

(function (global) {
  'use strict';

  var Api = global.StockPulseApi;
  var Format = global.StockPulseFormat;
  var StateFactory = global.StockPulseState;

  /** The heading each view shows. Static wording, not data. */
  var VIEW_TEXT = {
    dashboard: {
      title: 'Dashboard',
      subtitle: 'What needs attention today, across all tracked items.'
    },
    inventory: {
      title: 'Inventory',
      subtitle: 'Every tracked item, in the order the server returns them.'
    },
    activity: {
      title: 'Activity',
      subtitle: 'Every recorded action, newest first, as the server returns it.'
    },
    settings: {
      title: 'Settings',
      subtitle: 'The rules that decide how every figure is computed.'
    }
  };

  var state = null;

  /**
   * How long typing settles before the item list is re-requested.
   *
   * This delays a request; it does not filter anything. Every keystroke that
   * survives the delay is sent to Java as a search term.
   */
  var FILTER_DELAY_MS = 250;

  /* ------------------------------------------------------------------ boot */

  function boot() {
    var api = Api.create();
    state = StateFactory.create(api);

    wireRolePicker();
    wireNavigation();
    wireMobileMenu();
    wireInventoryFilters();
    wireDrawer();
    wireItemModal();
    wireSettingsForm();

    // The chat panel wires its own controls and restores its per-tab history.
    // Nothing is fetched here: no AI request happens until someone asks.
    if (global.StockPulseChat) {
      global.StockPulseChat.init(api);
    }

    state.subscribe(onStateChange);

    // Show a neutral placeholder rather than a stale dash while the first
    // bootstrap request is in flight.
    setDateNote('Loading…');
    setRoleNote('Loading the server\u2019s view of this role…');

    // `loadBootstrap` emits 'bootstrap' on success, and `onStateChange` answers
    // that event with `setLoaded()`. So the first load is driven by the
    // subscription above, not from here — doing both would fetch the dashboard
    // and the briefing twice on every page load.
    state.loadBootstrap().catch(function (error) {
      setFailed(error);
    });
  }

  /* ------------------------------------------------------------- rendering */

  /**
   * The single place a fresh bootstrap payload is acted on.
   *
   * 'bootstrap' is emitted on every successful load — the first one included —
   * so `setLoaded` is only ever reached from here. Neither the startup path nor
   * the role picker calls it directly; doing so would load the dashboard and
   * the briefing twice, because both events fire on a role change.
   */
  function onStateChange(current, reason) {
    if (reason === 'bootstrap') {
      setLoaded();
    } else if (reason === 'error') {
      // Bootstrap itself failed, so there are no settings to print. The view
      // says so using the same message the rest of the page reports.
      StockPulseSettings.renderFailure(
        describeError(current.lastError, 'The server\u2019s settings could not be loaded.'));
    } else if (reason === 'role') {
      // The new role's permissions are not known until bootstrap answers, so
      // the picker is briefly inert again rather than showing stale rights.
      setPickerBusy(true);
      setRoleNote('Switching role…');
    } else if (reason === 'view') {
      renderView(current.view);
      // Activity is read when the view is opened, not on startup: nothing on
      // the dashboard needs it. Entering it again re-reads the log, so an
      // action recorded since the last visit is on screen. A request already
      // in flight is joined rather than started twice.
      if (current.view === 'activity') {
        loadActivity();
      }
    } else if (reason === 'activityLoading') {
      StockPulseActivity.renderLoading();
    } else if (reason === 'activity') {
      StockPulseActivity.render(current.activity);
    } else if (reason === 'activityError') {
      StockPulseActivity.renderFailure(describeError(current.lastError, 'The recorded actions could not be loaded.'));
    } else if (reason === 'items') {
      // The one and only place the table is painted. State emits this after
      // every successful item request — the first load and every filter
      // change alike — so the two paths cannot drift apart.
      StockPulseInventory.render(current.items);
    } else if (reason === 'itemsLoading') {
      StockPulseInventory.renderLoading();
    } else if (reason === 'itemsError') {
      showItemsFailure(current.lastError);
    } else if (reason === 'dashboard') {
      // A refresh after a stock change. The briefing is not re-requested: the
      // cached one is re-rendered with the new figures, so the AI text stays
      // as it was until something asks for a new briefing.
      StockPulseDashboard.render(current.dashboard, current.briefing);
      // The dashboard payload carries the effective date the figures were
      // computed for, which is the date shown in the top bar. Repainting it
      // here keeps that bar right after anything that re-reads the dashboard —
      // a settings save most of all, since a demo date changes the effective
      // date without changing the role and so never passes through the
      // bootstrap event. The value is Java's `today`, not a clock reading.
      if (current.dashboard) {
        renderDate(current.dashboard.today);
      }
    } else if (reason === 'detailLoading') {
      openDrawerShell();
      StockPulseDrawer.renderLoading(current.detailId);
      setEditItemAvailability();
    } else if (reason === 'detail') {
      StockPulseDrawer.render(current.detail);
      // The sale controls act on the item just rendered, so they are bound to
      // it here rather than left pointing at whatever was shown before. When
      // this render is the refresh after a sale, the answer on screen is kept.
      StockPulseActions.bindItem(current.detail, current.canManage(), current.keepSaleNote);
      setEditItemAvailability();
    } else if (reason === 'detailError') {
      StockPulseDrawer.renderFailure(current.detailId, describeError(current.lastError, 'This item could not be loaded.'));
      StockPulseActions.reset();
      setEditItemAvailability();
    } else if (reason === 'detailClosed') {
      StockPulseActions.reset();
      closeDrawerShell();
      setEditItemAvailability();
    } else if (reason === 'saleBusy') {
      StockPulseActions.setBusy(true);
    } else if (reason === 'saleDone') {
      StockPulseActions.setBusy(false);
      StockPulseActions.showSaleResult(current.saleResult);
    } else if (reason === 'undoDone') {
      StockPulseActions.setBusy(false);
      StockPulseActions.showUndoResult(current.undoResult);
    } else if (reason === 'saleFailed') {
      StockPulseActions.setBusy(false);
      StockPulseActions.showFailure(current.lastError);
    } else if (reason === 'deliveryBusy') {
      StockPulseActions.setDeliveryBusy(true);
    } else if (reason === 'deliveryDone') {
      StockPulseActions.setDeliveryBusy(false);
      StockPulseActions.showDeliveryResult(current.deliveryResult);
    } else if (reason === 'deliveryFailed') {
      StockPulseActions.setDeliveryBusy(false);
      StockPulseActions.showDeliveryFailure(current.lastError);
    } else if (reason === 'wasteBusy') {
      StockPulseActions.setWasteBusy(true);
    } else if (reason === 'wasteDone') {
      StockPulseActions.setWasteBusy(false);
      StockPulseActions.showWasteResult(current.wasteResult);
    } else if (reason === 'wasteFailed') {
      StockPulseActions.setWasteBusy(false);
      StockPulseActions.showWasteFailure(current.lastError);
    } else if (reason === 'addItemBusy') {
      setItemSaving(true);
    } else if (reason === 'addItemDone') {
      setItemSaving(false);
      onItemAdded(current.addItemResult);
    } else if (reason === 'addItemFailed') {
      setItemSaving(false);
      // The modal stays open with what was typed still in it, so a wrong price
      // can be corrected without re-entering the rest.
      setItemNote(describeError(current.lastError, 'The item could not be added.'), 'error');
    } else if (reason === 'editItemBusy') {
      setItemSaving(true);
    } else if (reason === 'editItemDone') {
      setItemSaving(false);
      onItemEdited(current.editItemResult);
    } else if (reason === 'editItemFailed') {
      setItemSaving(false);
      setItemNote(describeError(current.lastError, 'The changes could not be saved.'), 'error');
    } else if (reason === 'settingsBusy') {
      // The form has already marked itself busy; nothing to draw.
    } else if (reason === 'settingsSaved') {
      // The PUT succeeded. Everything that follows is about the display, not
      // about the save: see 'settingsRefreshed' / 'settingsRefreshFailed'.
      // `finished` is false: the round is still running, so the form stays
      // locked and the note is written but the boxes are not reopened yet.
      StockPulseSettings.renderSaved(current.settingsResult, null, false, null, false);
    } else if (reason === 'settingsRefreshed') {
      // Bootstrap, dashboard and the item list have all been re-read - this is
      // the single event that says so. The Settings view keeps Java's message;
      // the dashboard is repainted from the new payload with the cached
      // briefing, which was not re-requested. `finished` is true: the form
      // comes back now, after the payload it is filled from.
      StockPulseSettings.renderSaved(current.settingsResult, current.bootstrap, false, null, true);
      StockPulseDashboard.render(current.dashboard, current.briefing);
    } else if (reason === 'settingsRefreshFailed') {
      // The save worked and at least one re-read did not. Said in that order,
      // and with the part that fell short named, so it cannot be mistaken for
      // a failed save. `current.bootstrap` is passed only when bootstrap itself
      // answered: a bootstrap that failed has nothing to paint from, and the
      // save response's own settings block is enough to state the mode.
      StockPulseSettings.renderSaved(current.settingsResult,
        current.settingsRefreshFailure
          && current.settingsRefreshFailure.failed.indexOf('settings') >= 0
          ? null : current.bootstrap,
        true, current.settingsRefreshFailure, true);
    } else if (reason === 'settingsRejected') {
      StockPulseSettings.renderRejected(current.lastError);
    } else if (reason === 'settingsBlocked') {
      StockPulseSettings.renderBlocked(current.lastError, current.writesBlocked());
      setAddItemAvailability();
    } else if (reason === 'seasonBusy') {
      // The form has already locked itself; nothing to draw.
    } else if (reason === 'seasonSaved') {
      // The range was saved. `finished` is false: the round that re-reads
      // bootstrap, the dashboard and the items is still running, so the form
      // stays locked and the row is not reopened yet.
      StockPulseSettings.renderSeasonSaved(current.seasonResult, null, false, null, false);
    } else if (reason === 'seasonRefreshed') {
      // Bootstrap, dashboard and items all answered. The seasons block in the
      // new bootstrap is what repaints the rows - including the resolved
      // season, which is Java's answer and never computed here.
      StockPulseSettings.renderSeasonSaved(current.seasonResult, current.bootstrap,
        false, null, true);
      StockPulseSettings.endSeasonRound();
      StockPulseDashboard.render(current.dashboard, current.briefing);
    } else if (reason === 'seasonRefreshFailed') {
      // Saved, but a re-read did not answer. Said in that order, with the part
      // that fell short named, so it cannot be mistaken for a failed save.
      StockPulseSettings.renderSeasonSaved(current.seasonResult,
        current.seasonRefreshFailure
          && current.seasonRefreshFailure.failed.indexOf('settings') >= 0
          ? null : current.bootstrap,
        true, current.seasonRefreshFailure, true);
      StockPulseSettings.endSeasonRound();
    } else if (reason === 'seasonRejected') {
      StockPulseSettings.endSeasonRound();
      StockPulseSettings.renderSeasonRejected(current.lastError);
    } else if (reason === 'seasonBlocked') {
      StockPulseSettings.endSeasonRound();
      StockPulseSettings.renderBlocked(current.lastError, current.writesBlocked());
      setAddItemAvailability();
    }
  }

  /** Applies everything the bootstrap payload authorises. */
  function setLoaded() {
    var data = state.bootstrap;
    if (!data) {
      return;
    }

    renderDate(data.today);
    renderRolePicker(data.role);
    renderRoleNote(data);
    setPickerBusy(false);
    setAddItemAvailability();
    clearStatus();

    // Settings are part of the bootstrap payload, so they are painted here
    // rather than requested separately. A new payload also re-states the
    // role's permissions, so the form's controls follow the new role.
    StockPulseSettings.render(data);

    loadDashboard();
    loadItems();

    // A role change made while Activity is on screen re-reads the log once,
    // here, after the new role's bootstrap answer has arrived. Switching to
    // Activity later loads it on entry instead, so this is the only path that
    // fires an activity request outside the view switch.
    state.refreshActivityIfShowing();
  }

  /* ----------------------------------------------------------------- activity */

  /**
   * Asks for GET /api/activity.
   *
   * Called when the Activity view is entered, and after a bootstrap answer
   * that arrives while it is on screen. The request itself and the painting
   * are done elsewhere: `loadActivity` decides whether a call is needed at
   * all, and the 'activity' / 'activityError' events paint the result, so the
   * first visit and every later one take the same path.
   *
   * The rejection is swallowed because the event has already reported it.
   */
  function loadActivity() {
    state.loadActivity().catch(function () {
      // Reported by the 'activityError' event handled in `onStateChange`.
    });
  }

  /* --------------------------------------------------------------- dashboard */

  /**
   * Loads the dashboard and the advisor briefing, then hands both to the
   * renderer.
   *
   * The two requests are independent, so they run together. The dashboard is
   * required; the briefing is not — if it fails, the KPI strip and the queues
   * are still worth showing, so the failure is reported in the advisor card
   * instead of blanking the page.
   */
  function loadDashboard() {
    var dashboardPromise = state.loadDashboard();
    var briefingPromise = state.loadBriefing();

    dashboardPromise.then(function () {
      StockPulseDashboard.render(state.dashboard, state.briefing);
    }, function (error) {
      showDashboardFailure(error);
    });

    briefingPromise.then(function (briefing) {
      StockPulseDashboard.render(state.dashboard, briefing);
    }, function (error) {
      showBriefingFailure(error);
    });
  }

  function showDashboardFailure(error) {
    var message = (error && error.describe) ? error.describe() : 'The figures could not be loaded.';

    // Every KPI goes back to a dash: leaving a previous role's numbers on
    // screen would be worse than showing nothing.
    var figures = document.querySelectorAll('[data-figure]');
    for (var i = 0; i < figures.length; i++) {
      if (figures[i].classList.contains('kpi-value')) {
        figures[i].textContent = Format.DASH;
      }
    }

    paintEmpty('restockQueue', 'The restock queue could not be loaded.');
    paintEmpty('expiryQueue', 'The expiry watch could not be loaded.');
    setStatus(message);
  }

  function showBriefingFailure(error) {
    var message = (error && error.describe) ? error.describe() : 'The advisor could not be reached.';
    StockPulseDashboard.render(null, {
      source: 'RULES',
      unavailable: {
        message: message,
        remediation: 'The rule summary below is still written by StockPulse\u2019s own rules, not by AI.'
      }
    });
  }

  function paintEmpty(containerId, message) {
    var container = document.getElementById(containerId);
    if (container) {
      container.innerHTML = '<p class="empty-note">' + Format.escapeHtml(message) + '</p>';
    }
  }

  /* ---------------------------------------------------------------- inventory */

  /**
   * Loads the item list for the current filters.
   *
   * The filters themselves are applied by Java: this function only decides
   * which words to send. There is no filtering of rows after the response —
   * whatever Java returns is drawn, in the order it returned it.
   *
   * Neither the redraw nor the failure message happens here. `loadItems` only
   * starts the request; the 'items' / 'itemsLoading' / 'itemsError' events
   * that follow are what paint the table. A filter change made from the
   * toolbar therefore takes exactly the same route as the first load, and
   * there is no second painting path that could go stale.
   *
   * The rejection is swallowed because the event has already reported it;
   * letting it through as well would print the same failure twice.
   */
  function loadItems() {
    state.loadItems().catch(function () {
      // Reported by the 'itemsError' event handled in `onStateChange`.
    });
  }

  function showItemsFailure(error) {
    var message = (error && error.describe)
      ? error.describe()
      : 'The item list could not be loaded.';
    StockPulseInventory.renderFailure(message);
  }

  /**
   * The search box, the category box and the status pills.
   *
   * Search and category are debounced: typing "Dairy" should ask Java once,
   * not five times. The status pills are immediate — a click is a single
   * decision.
   *
   * Nothing is filtered here. Each handler only records the new filter value
   * and lets `state.setItemFilters` re-ask the server; the resulting 'items'
   * event repaints the table. The catch is empty for the same reason as in
   * `loadItems` — the failure is already reported by 'itemsError'.
   */
  function wireInventoryFilters() {
    var search = document.getElementById('invSearch');
    if (search) {
      var searchTimer = null;
      search.addEventListener('input', function () {
        if (searchTimer) {
          clearTimeout(searchTimer);
        }
        searchTimer = setTimeout(function () {
          searchTimer = null;
          state.setItemFilters({ search: search.value.trim() }).catch(ignoreItemsFailure);
        }, FILTER_DELAY_MS);
      });
    }

    var category = document.getElementById('invCategory');
    if (category) {
      var categoryTimer = null;
      category.addEventListener('input', function () {
        if (categoryTimer) {
          clearTimeout(categoryTimer);
        }
        categoryTimer = setTimeout(function () {
          categoryTimer = null;
          state.setItemFilters({ category: category.value.trim() }).catch(ignoreItemsFailure);
        }, FILTER_DELAY_MS);
      });
    }

    var pills = document.querySelectorAll('#invStatusFilters .filter-pill[data-status]');
    for (var i = 0; i < pills.length; i++) {
      pills[i].addEventListener('click', function (event) {
        var button = event.currentTarget;
        var status = button.getAttribute('data-status');
        setActivePill(button);
        state.setItemFilters({ status: status }).catch(ignoreItemsFailure);
      });
    }
  }

  /** The 'itemsError' event carries the message; this only stops the noise. */
  function ignoreItemsFailure() {
    // Deliberately empty.
  }

  /** Exactly one status pill is active at a time. */
  function setActivePill(activeButton) {
    var pills = document.querySelectorAll('#invStatusFilters .filter-pill[data-status]');
    for (var i = 0; i < pills.length; i++) {
      var isActive = pills[i] === activeButton;
      if (isActive) {
        pills[i].classList.add('active');
      } else {
        pills[i].classList.remove('active');
      }
      pills[i].setAttribute('aria-pressed', isActive ? 'true' : 'false');
    }
  }

  /* ------------------------------------------------------------------ drawer */

  /** The element that had focus before the drawer opened, restored on close. */
  var focusBeforeDrawer = null;

  /**
   * Wires the drawer: opening from a row, and the three ways to close it.
   *
   * Nothing here fetches anything. The close paths all call
   * `state.closeDetail()`, which discards the payload and emits
   * 'detailClosed'; the shell is hidden in response to that event, so the
   * drawer cannot be left open while the state says it is closed.
   */
  function wireDrawer() {
    StockPulseInventory.setSelectHandler(openItem);

    var submit = document.getElementById('saleSubmit');
    if (submit) {
      submit.addEventListener('click', submitSale);
    }

    var undo = document.getElementById('undoSaleBtn');
    if (undo) {
      undo.addEventListener('click', submitUndo);
    }

    var delivery = document.getElementById('deliverySubmit');
    if (delivery) {
      delivery.addEventListener('click', submitDelivery);
    }

    var waste = document.getElementById('wasteSubmit');
    if (waste) {
      waste.addEventListener('click', submitWaste);
    }

    var wasteBatch = document.getElementById('wasteBatch');
    if (wasteBatch) {
      wasteBatch.addEventListener('change', function () {
        // The picker's hint follows the chosen batch. `state.detail` is the
        // payload the drawer is currently bound to, so the figures in the hint
        // are the ones Java sent for this item.
        if (state.detail) {
          StockPulseActions.updateWasteBatchHint(state.detail);
        }
      });
    }

    var close = document.getElementById('drawerClose');
    if (close) {
      close.addEventListener('click', requestClose);
    }

    var scrim = document.getElementById('drawerScrim');
    if (scrim) {
      scrim.addEventListener('click', requestClose);
    }

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && isDrawerOpen()) {
        event.preventDefault();
        requestClose();
      }
    });
  }

  /** Opens the drawer for one item. Called with the id from the picked row. */
  function openItem(itemId) {
    focusBeforeDrawer = document.activeElement;

    // The shell is opened and the loading state drawn by the 'detailLoading'
    // event that `openDetail` emits, not here. Doing it in both places would
    // be two paths that could disagree about what the drawer is showing.
    state.openDetail(itemId).catch(function () {
      // Reported by the 'detailError' event handled in `onStateChange`.
    });
  }

  function requestClose() {
    state.closeDetail();
  }

  /**
   * Sends the sale form to Java.
   *
   * The two values are passed through as typed. No conversion, no rounding, no
   * check that the quantity is available - the server validates the number and
   * decides whether the stock covers it, and its refusal is shown as sent.
   */
  function submitSale() {
    var itemId = StockPulseActions.boundItemId();
    if (!itemId) {
      return;
    }

    var qtyField = document.getElementById('saleQty');
    var priceField = document.getElementById('salePrice');
    var qty = qtyField ? qtyField.value.trim() : '';
    var price = priceField ? priceField.value.trim() : '';

    if (qty === '') {
      // The one check this page makes: an empty box is not a number to send.
      StockPulseActions.showFailure({
        describe: function () { return 'Enter the quantity sold.'; }
      });
      return;
    }

    state.recordSale(itemId, qty, price).then(function () {
      if (qtyField) {
        qtyField.value = '';
      }
      if (priceField) {
        priceField.value = '';
      }
    }).catch(function () {
      // Reported by the 'saleFailed' event in `onStateChange`.
    });
  }

  /** Asks Java to undo the most recent sale of the item on screen. */
  function submitUndo() {
    var itemId = StockPulseActions.boundItemId();
    var button = document.getElementById('undoSaleBtn');
    // The button is hidden for a role that cannot undo; a hidden control must
    // not act even if it is reached another way.
    if (!itemId || (button && button.hidden)) {
      return;
    }
    state.undoSale(itemId).catch(function () {
      // Reported by the 'saleFailed' event in `onStateChange`.
    });
  }

  /**
   * Sends the delivery form to Java.
   *
   * Quantity, unit cost and the expiry date are passed through exactly as
   * typed, in the format the server reads (`dd/MM/yyyy`). This function does
   * not parse the date, check the cost, or decide whether an expiry is needed:
   * Java answers all three, and its refusal is shown as it was sent.
   *
   * The empty-box check is the same one the sale form makes — an empty field is
   * not a value to send — and it covers quantity and cost only. A blank expiry
   * is a real choice the server understands ("no expiry"), so it is passed on.
   */
  function submitDelivery() {
    var itemId = StockPulseActions.boundItemId();
    if (!itemId) {
      return;
    }

    var qtyField = document.getElementById('deliveryQty');
    var costField = document.getElementById('deliveryCost');
    var expiryField = document.getElementById('deliveryExpiry');

    var qty = qtyField ? qtyField.value.trim() : '';
    var cost = costField ? costField.value.trim() : '';
    var expiry = expiryField ? expiryField.value.trim() : '';

    if (qty === '') {
      StockPulseActions.showDeliveryFailure({
        describe: function () { return 'Enter the quantity received.'; }
      });
      return;
    }

    if (cost === '') {
      StockPulseActions.showDeliveryFailure({
        describe: function () { return 'Enter the unit cost.'; }
      });
      return;
    }

    state.receiveDelivery(itemId, qty, cost, expiry).then(function () {
      if (qtyField) {
        qtyField.value = '';
      }
      if (costField) {
        costField.value = '';
      }
      if (expiryField) {
        expiryField.value = '';
      }
    }).catch(function () {
      // Reported by the 'deliveryFailed' event in `onStateChange`.
    });
  }

  /**
   * Sends the waste form to Java.
   *
   * The batch, quantity and reason are passed through as chosen and typed. This
   * function does not check that the batch belongs to the item, that it has
   * that much left, or that the reason is acceptable - Java does all three, and
   * its refusal is shown as sent. The only local check is that a batch is
   * chosen and the quantity box is not empty, since an empty box is not a
   * number to send.
   */
  function submitWaste() {
    var itemId = StockPulseActions.boundItemId();
    if (!itemId) {
      return;
    }

    var select = document.getElementById('wasteBatch');
    var qtyField = document.getElementById('wasteQty');
    var reasonField = document.getElementById('wasteReason');

    var batchId = select ? select.value : '';
    var qty = qtyField ? qtyField.value.trim() : '';
    var reason = reasonField ? reasonField.value.trim() : '';

    if (!batchId) {
      StockPulseActions.showWasteFailure({
        describe: function () { return 'Choose the batch the waste came from.'; }
      });
      return;
    }

    if (qty === '') {
      StockPulseActions.showWasteFailure({
        describe: function () { return 'Enter the quantity wasted.'; }
      });
      return;
    }

    state.recordWaste(itemId, batchId, qty, reason).then(function () {
      if (qtyField) {
        qtyField.value = '';
      }
      if (reasonField) {
        reasonField.value = '';
      }
    }).catch(function () {
      // Reported by the 'wasteFailed' event in `onStateChange`.
    });
  }

  function isDrawerOpen() {
    var drawer = document.getElementById('itemDrawer');
    return Boolean(drawer) && !drawer.hidden;
  }

  function openDrawerShell() {
    var drawer = document.getElementById('itemDrawer');
    var scrim = document.getElementById('drawerScrim');
    if (drawer) {
      drawer.hidden = false;
    }
    if (scrim) {
      scrim.hidden = false;
    }
    // Focus moves into the drawer so a keyboard user is not left behind it.
    var close = document.getElementById('drawerClose');
    if (close) {
      close.focus();
    }
  }

  function closeDrawerShell() {
    var drawer = document.getElementById('itemDrawer');
    var scrim = document.getElementById('drawerScrim');
    if (drawer) {
      drawer.hidden = true;
    }
    if (scrim) {
      scrim.hidden = true;
    }
    // Return focus to whatever opened the drawer - normally the row itself.
    if (focusBeforeDrawer && typeof focusBeforeDrawer.focus === 'function') {
      focusBeforeDrawer.focus();
    }
    focusBeforeDrawer = null;
  }

  /** The Java message for a failure, or a plain fallback. */
  function describeError(error, fallback) {
    return (error && error.describe) ? error.describe() : fallback;
  }

  /**
   * The date the figures are for, exactly as Java wrote it.
   *
   * Java sends three fields: `text` ("26/11/2026"), `weekday` ("Thursday") and
   * `iso`. This page joins the two words Java produced and formats nothing
   * itself — there is no date parsing here, so a locale cannot drift between
   * the server and the screen.
   */
  function renderDate(today) {
    if (!today) {
      setDateNote('Date not supplied');
      return;
    }
    var weekday = today.weekday ? today.weekday : '';
    var text = Format.text(today.text);
    var label = weekday ? weekday + ' \u00B7 ' + text : text;

    setDateNote(label);
    var pill = document.getElementById('todayText');
    if (pill) {
      // The ISO date goes on the title so the exact day is unambiguous on
      // hover, again without this page formatting anything.
      pill.title = today.iso ? 'Server date: ' + today.iso : '';
    }
  }

  function setDateNote(label) {
    var element = document.getElementById('todayText');
    if (element) {
      element.textContent = label;
    }
  }

  /** Marks the picker button for the role the server says is in force. */
  function renderRolePicker(role) {
    var buttons = roleButtons();
    for (var i = 0; i < buttons.length; i++) {
      var button = buttons[i];
      var isActive = button.getAttribute('data-role') === role;
      button.classList.toggle('active', isActive);
      button.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      button.disabled = false;
    }
  }

  /**
   * States what this role can do, using the server's own wording where it
   * matters. `canManage` and `writesBlocked` are the server's answers, not
   * this page's opinion of them.
   */
  function renderRoleNote(data) {
    var parts = [];
    parts.push(data.canManage
      ? 'This role may change stock, items and settings.'
      : 'This role may record sales, deliveries and waste, but not add or edit items.');

    if (data.writesBlocked) {
      parts.push('Saving is currently blocked because the last save failed, so every form is disabled.');
    }

    // The server's own sentence about what the picker is. Keeping it verbatim
    // means the page cannot drift into implying this is a login.
    if (data.notAuthentication) {
      parts.push(data.notAuthentication);
    }

    setRoleNote(parts.join(' '));
  }

  function setRoleNote(message) {
    var element = document.querySelector('.role-note');
    if (element) {
      element.textContent = message;
    }
  }

  function setPickerBusy(busy) {
    var buttons = roleButtons();
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].disabled = busy;
      if (busy) {
        buttons[i].setAttribute('aria-busy', 'true');
      } else {
        buttons[i].removeAttribute('aria-busy');
      }
    }
  }

  function roleButtons() {
    return document.querySelectorAll('.role-option[data-role]');
  }

  /* ------------------------------------------------------------- add item */

  /**
   * The fields of the add-item form, in the names Java reads.
   *
   * Each entry maps a DOM id to its request field. The list is the whole
   * contract of POST /api/items: `itemId`, `itemType`, `name`, `category`,
   * `unit`, `sellingPrice`, `unitCost`, `shelfLifeDays`, `packSize`,
   * `supplierName`, `leadTimeDays`, plus the optional `season` and
   * `seasonalMultiplier`.
   *
   * `required` here means "this box must not be empty before the request is
   * sent", which is the same courtesy the sale and delivery forms make. It is
   * not a validation rule: whether a value is acceptable is Java's call, and a
   * numeric field that is present but wrong is still sent to be refused.
   */
  var ADD_ITEM_FIELDS = [
    { id: 'fItemId', field: 'itemId', numeric: false, required: true },
    { id: 'fItemType', field: 'itemType', numeric: false, required: true },
    { id: 'fName', field: 'name', numeric: false, required: true },
    { id: 'fCategory', field: 'category', numeric: false, required: true },
    { id: 'fUnit', field: 'unit', numeric: false, required: true },
    { id: 'fSellingPrice', field: 'sellingPrice', numeric: true, required: true },
    { id: 'fUnitCost', field: 'unitCost', numeric: true, required: true },
    { id: 'fShelfLife', field: 'shelfLifeDays', numeric: true, required: true },
    { id: 'fPackSize', field: 'packSize', numeric: true, required: true },
    { id: 'fSupplier', field: 'supplierName', numeric: false, required: true },
    { id: 'fLeadTime', field: 'leadTimeDays', numeric: true, required: true },
    { id: 'fSeason', field: 'season', numeric: false, required: false },
    { id: 'fMultiplier', field: 'seasonalMultiplier', numeric: true, required: false }
  ];

  /**
   * Which field of the item detail payload fills which box.
   *
   * Java's own values, copied across unchanged: no conversion, no rounding and
   * no defaults. `seasonName` is the one exception handled by hand below,
   * because `null` means "no season" and has to become the None option.
   */
  var EDIT_PREFILL = [
    { id: 'fItemId', from: 'itemId', kind: 'text' },
    { id: 'fItemType', from: 'itemType', kind: 'select' },
    { id: 'fName', from: 'name', kind: 'text' },
    { id: 'fCategory', from: 'category', kind: 'text' },
    { id: 'fUnit', from: 'unit', kind: 'text' },
    { id: 'fSellingPrice', from: 'sellingPrice', kind: 'number' },
    { id: 'fUnitCost', from: 'unitCost', kind: 'number' },
    { id: 'fShelfLife', from: 'shelfLifeDays', kind: 'number' },
    { id: 'fPackSize', from: 'packSize', kind: 'number' },
    { id: 'fSupplier', from: 'supplierName', kind: 'text' },
    { id: 'fLeadTime', from: 'leadTimeDays', kind: 'number' }
  ];

  /**
   * The item being edited, or null when the modal is adding.
   *
   * Held here rather than in state.js because it is a fact about the open
   * dialog, not about the data: nothing outside this file reads it.
   */
  var editingItemId = null;

  /** The wording the modal shows in each mode. */
  var MODAL_TEXT = {
    add: {
      title: 'Add item',
      save: 'Save item',
      note: 'Every rule is checked in Java. If a value is refused, the reason it gives is shown here.',
      idHint: 'Required by the server. It is the key this item is stored under and cannot be changed later.',
      typeHint: 'Fixed once the item is added, because its records were made against this type.'
    },
    edit: {
      title: 'Edit item',
      save: 'Save changes',
      note: 'The id and type are fixed. Every other rule is checked in Java, and any refusal is shown here.',
      idHint: 'Fixed. It is the key this item is stored under, so changing it would orphan its batches, sales and waste records.',
      typeHint: 'Fixed, because this item\'s records were made against this type. Add a new item to change it.'
    }
  };

  /** Human names for the fields, used only when the browser catches a blank box. */
  var FIELD_LABELS = {
    itemId: 'an item id',
    itemType: 'an item type',
    name: 'a name',
    category: 'a category',
    unit: 'a unit',
    sellingPrice: 'a selling price',
    unitCost: 'a unit cost',
    shelfLifeDays: 'a shelf life in days',
    packSize: 'a pack size',
    supplierName: 'a supplier',
    leadTimeDays: 'a lead time in days'
  };

  function wireItemModal() {
    var open = document.getElementById('addItemBtn');
    if (open) {
      open.addEventListener('click', openItemModal);
    }

    var close = document.getElementById('itemModalClose');
    if (close) {
      close.addEventListener('click', closeItemModal);
    }

    var scrim = document.getElementById('itemModalScrim');
    if (scrim) {
      scrim.addEventListener('click', closeItemModal);
    }

    var save = document.getElementById('itemModalSave');
    if (save) {
      save.addEventListener('click', submitItem);
    }

    var edit = document.getElementById('editItemBtn');
    if (edit) {
      edit.addEventListener('click', openEditItemModal);
    }

    // The season picker only matters when a season is chosen, so the
    // multiplier is disabled while "None" is selected. Java still validates
    // both, and still accepts a blank season.
    var season = document.getElementById('fSeason');
    if (season) {
      season.addEventListener('change', syncSeasonFields);
    }

    document.addEventListener('keydown', function (event) {
      if ((event.key === 'Escape' || event.key === 'Esc') && isItemModalOpen()) {
        closeItemModal();
      }
    });
  }

  function isItemModalOpen() {
    var modal = document.getElementById('itemModal');
    return Boolean(modal) && !modal.hidden;
  }

  /** Clears every field of the form back to its add-mode state. */
  function resetItemForm() {
    editingItemId = null;
    for (var i = 0; i < ADD_ITEM_FIELDS.length; i++) {
      var field = document.getElementById(ADD_ITEM_FIELDS[i].id);
      if (!field) {
        continue;
      }
      if (field.tagName === 'SELECT') {
        field.selectedIndex = 0;
      } else {
        field.value = '';
      }
    }
    // A new item is perishable until told otherwise, which is the common case
    // in this catalogue and the type whose form asks for a shelf life.
    var type = document.getElementById('fItemType');
    if (type) {
      type.value = 'PERISHABLE';
    }
    applyModalMode('add');
    syncSeasonFields();
  }

  /**
   * Switches the modal between adding and editing.
   *
   * The id and type are locked in edit mode because Java refuses to change
   * either: the id is the key the item is stored under, and the type decides
   * which subclass exists, so both are sent back unchanged. Disabling the two
   * boxes stops a Manager typing into a field whose value would be ignored —
   * the values still travel in the request.
   */
  function applyModalMode(mode) {
    var words = MODAL_TEXT[mode] || MODAL_TEXT.add;
    var editing = mode === 'edit';

    var title = document.getElementById('itemModalTitle');
    if (title) {
      title.textContent = words.title;
    }
    var save = document.getElementById('itemModalSave');
    if (save) {
      save.textContent = words.save;
    }
    var note = document.getElementById('itemModalNote');
    if (note) {
      setItemNote(words.note, '');
    }

    var idHint = document.getElementById('fItemIdHint');
    if (idHint) {
      idHint.textContent = words.idHint;
    }
    var typeHint = document.getElementById('fItemTypeHint');
    if (typeHint) {
      typeHint.textContent = words.typeHint;
    }

    var idField = document.getElementById('fItemId');
    if (idField) {
      idField.disabled = editing;
    }
    var typeField = document.getElementById('fItemType');
    if (typeField) {
      typeField.disabled = editing;
    }
  }

  /**
   * Opens the modal on the item currently in the drawer, prefilled from Java.
   *
   * Every value comes from the detail payload the drawer is already showing,
   * and the form refuses to open when a field the update route requires is
   * missing from it. `EDIT_REQUIRED_FROM_PAYLOAD` names those fields, and an
   * absent one is a reason to stop rather than to substitute a default:
   * `applySeason` clears an item's season whenever `season` is absent or blank,
   * so a guessed season would erase the assignment on save.
   *
   * A season Java knows but the picker does not is a different failure. The
   * item's name is real, but there is no option to select, so whatever the
   * form sent would be a different season or none. The modal still opens, so
   * the Manager can see the item, but Save is disabled and the footer says
   * which name is unrecognised: no request is made, so nothing is rewritten.
   */
  function openEditItemModal() {
    if (!state.canManage() || state.writesBlocked()) {
      return;
    }
    var detail = state.detail;
    if (!detail || !detail.itemId) {
      return;
    }
    var missing = missingEditFields(detail);
    if (missing.length > 0) {
      setStatus('This item cannot be edited here because the server did not send '
        + missing.join(' or ') + '. Saving without it would change the item, so the form stays closed.');
      return;
    }

    resetItemForm();
    fillSeasonOptions();

    editingItemId = detail.itemId;
    for (var i = 0; i < EDIT_PREFILL.length; i++) {
      var spec = EDIT_PREFILL[i];
      var element = document.getElementById(spec.id);
      if (!element) {
        continue;
      }
      var value = detail[spec.from];
      element.value = (value === null || value === undefined) ? '' : String(value);
    }

    // `null` is Java saying "no season", which is the None option. A name is
    // selected only if that exact option exists. Otherwise there is no option
    // to select, and sending anything else would reassign or clear the season
    // on save, so the select and the Save button are both disabled.
    var season = document.getElementById('fSeason');
    var seasonKnown = detail.seasonName === null;
    if (season && detail.seasonName !== null && hasOption(season, detail.seasonName)) {
      season.value = detail.seasonName;
      seasonKnown = true;
    }
    syncSeasonFields();

    var multiplier = document.getElementById('fMultiplier');
    if (multiplier && season && season.value !== '') {
      multiplier.value = String(detail.seasonalMultiplier);
    }

    applyModalMode('edit');
    if (!seasonKnown) {
      if (season) {
        season.disabled = true;
      }
      var save = document.getElementById('itemModalSave');
      if (save) {
        save.disabled = true;
      }
      // After applyModalMode, which writes the mode's own note.
      setItemNote('This item\'s season is "' + String(detail.seasonName)
        + '", which is not in the season list, so its season cannot be kept. Saving is disabled to avoid rewriting it.', 'error');
    }

    var modal = document.getElementById('itemModal');
    var scrim = document.getElementById('itemModalScrim');
    if (modal) {
      modal.hidden = false;
    }
    if (scrim) {
      scrim.hidden = false;
    }
    // With Save disabled there is nothing to do at the top of the form, so the
    // close control takes the focus instead of a field the Manager cannot use.
    var first = seasonKnown
      ? document.getElementById('fName')
      : document.getElementById('itemModalClose');
    if (first) {
      first.focus();
    }
  }

  /** True when the select already holds an option with this exact value. */
  function hasOption(select, value) {
    for (var i = 0; i < select.options.length; i++) {
      if (select.options[i].value === value) {
        return true;
      }
    }
    return false;
  }

  /**
   * The fields an edit needs but the item payload might not carry.
   *
   * `itemType` is here because the route requires it in the body, not because
   * it is editable. The list is checked against the payload rather than
   * assumed, so a field that stops being sent fails loudly instead of being
   * silently submitted as a blank.
   */
  var EDIT_REQUIRED_FROM_PAYLOAD = ['itemType', 'seasonName', 'shelfLifeDays'];

  /** Which of those the payload actually carried. */
  function missingEditFields(detail) {
    var missing = [];
    for (var i = 0; i < EDIT_REQUIRED_FROM_PAYLOAD.length; i++) {
      var key = EDIT_REQUIRED_FROM_PAYLOAD[i];
      if (!Object.prototype.hasOwnProperty.call(detail, key)) {
        missing.push(key);
      }
    }
    return missing;
  }

  /** Fills the season picker from Java's bootstrap list. */
  function fillSeasonOptions() {
    var select = document.getElementById('fSeason');
    if (!select || !state.bootstrap) {
      return;
    }
    var seasons = state.bootstrap.seasons || [];
    select.innerHTML = '';
    var none = document.createElement('option');
    none.value = '';
    none.textContent = 'None';
    select.appendChild(none);
    for (var i = 0; i < seasons.length; i++) {
      var option = document.createElement('option');
      option.value = seasons[i].name;
      option.textContent = seasons[i].name + ' (' + seasons[i].monthRange + ')';
      select.appendChild(option);
    }
    select.selectedIndex = 0;
  }

  /** Disables the multiplier until a season is chosen. */
  function syncSeasonFields() {
    var season = document.getElementById('fSeason');
    var multiplier = document.getElementById('fMultiplier');
    if (!season || !multiplier) {
      return;
    }
    var hasSeason = season.value !== '';
    multiplier.disabled = !hasSeason;
    if (!hasSeason) {
      multiplier.value = '';
    }
  }

  /** Shows a message in the modal footer. `tone` is '', 'ok' or 'error'. */
  function setItemNote(text, tone) {
    var note = document.getElementById('itemModalNote');
    if (!note) {
      return;
    }
    note.textContent = text || '';
    note.className = 'modal-note' + (tone ? ' is-' + tone : '');
  }

  function openItemModal() {
    // A disabled control cannot fire this, but guard anyway: the modal is a
    // Manager tool and must not open for a role Java said cannot manage.
    if (!state.canManage() || state.writesBlocked()) {
      return;
    }
    var modal = document.getElementById('itemModal');
    var scrim = document.getElementById('itemModalScrim');
    if (!modal) {
      return;
    }
    resetItemForm();
    fillSeasonOptions();
    modal.hidden = false;
    if (scrim) {
      scrim.hidden = false;
    }
    var first = document.getElementById('fItemId');
    if (first) {
      first.focus();
    }
  }

  function closeItemModal() {
    var modal = document.getElementById('itemModal');
    var scrim = document.getElementById('itemModalScrim');
    if (modal) {
      modal.hidden = true;
    }
    if (scrim) {
      scrim.hidden = true;
    }
    // A season select or Save button disabled for an unknown name must not
    // stay that way for the next open, and an edit must not leak into add.
    var season = document.getElementById('fSeason');
    if (season) {
      season.disabled = false;
    }
    var wasEditing = editingItemId !== null;
    editingItemId = null;
    applyModalMode('add');
    var save = document.getElementById('itemModalSave');
    if (save) {
      save.disabled = false;
    }
    // Focus goes back to whichever control opened the dialog.
    var target = document.getElementById(wasEditing ? 'editItemBtn' : 'addItemBtn');
    if (target && !target.hidden) {
      target.focus();
    }
  }

  /**
   * Sends the item form to Java, adding or editing as the modal was opened.
   *
   * The only checks made here are that a required box is not empty. Every
   * rule - is the id free, is the price non-negative, is the pack size at
   * least 1, does the season exist - is Java's, and its refusal is shown in
   * the footer exactly as it was worded.
   *
   * An edit sends `itemType` back unchanged because the route requires it, and
   * omits `itemId` because the id travels in the URL.
   */
  function submitItem() {
    if (!state.canManage() || state.writesBlocked()) {
      return;
    }
    if (editingItemId === null && !isItemModalOpen()) {
      return;
    }
    // A disabled Save means the form decided this item cannot be saved (an
    // unrecognised season). Bail out here too, so a programmatic click on the
    // button still cannot produce a request that would rewrite the item.
    var saveBox = document.getElementById('itemModalSave');
    if (saveBox && saveBox.disabled) {
      return;
    }
    // The season select is disabled in the same situation: sending its value
    // would send whatever happens to be selected, which is not the item's.
    var seasonBox = document.getElementById('fSeason');
    if (seasonBox && seasonBox.disabled) {
      return;
    }

    var fields = {};
    for (var i = 0; i < ADD_ITEM_FIELDS.length; i++) {
      var spec = ADD_ITEM_FIELDS[i];
      var element = document.getElementById(spec.id);
      var value = element ? element.value.trim() : '';

      if (value === '') {
        if (spec.required) {
          setItemNote('Enter ' + (FIELD_LABELS[spec.field] || spec.field) + '.', 'error');
          if (element) {
            element.focus();
          }
          return;
        }
        // A blank optional field is simply not sent, so Java falls back to its
        // own default instead of receiving an empty string.
        continue;
      }

      fields[spec.field] = value;
    }

    // The multiplier is only meaningful with a season; sending a leftover
    // number with no season would be a value Java never asked for.
    if (!fields.season) {
      delete fields.seasonalMultiplier;
    }

    if (editingItemId !== null) {
      var itemId = editingItemId;
      delete fields.itemId;
      state.updateItem(itemId, fields).catch(function () {
        // Reported by the 'editItemFailed' event in `onStateChange`.
      });
      return;
    }

    state.addItem(fields).catch(function () {
      // Reported by the 'addItemFailed' event in `onStateChange`.
    });
  }

  /** Disables the save and close controls while the request is in flight. */
  function setItemSaving(saving) {
    var save = document.getElementById('itemModalSave');
    var close = document.getElementById('itemModalClose');
    var label = MODAL_TEXT[editingItemId !== null ? 'edit' : 'add'].save;
    if (save) {
      save.disabled = saving;
      save.textContent = saving ? 'Saving…' : label;
    }
    if (close) {
      close.disabled = saving;
    }
  }

  /**
   * Closes the modal and says what Java saved.
   *
   * The drawer, list and dashboard refresh is started by the state layer, best
   * effort: the item is already saved by the time this runs, so a slow or
   * failed refresh must not turn a successful edit into a reported failure.
   * The message is Java's own sentence.
   */
  function onItemEdited(result) {
    closeItemModal();
    if (result && result.message) {
      setStatus(Format.text(result.message));
    }
  }

  /**
   * Closes the modal and says what Java added.
   *
   * The list and dashboard refresh is started by the state layer, best effort:
   * the item is already saved by the time this runs, so a slow or failed refresh
   * must not turn a successful add into a reported failure. The message is
   * Java's own sentence, naming the item and its new id.
   */
  function onItemAdded(result) {
    closeItemModal();
    if (result && result.message) {
      setStatus(Format.text(result.message));
    }
  }

  /**
   * The Add Item button: Manager only, and never while saving is blocked.
   *
   * `canManage` comes from the bootstrap Java answered for the current role, so
   * the button follows the server's view rather than the picker's. Staff see it
   * disabled with an explanation instead of a control that can only be refused;
   * Java still enforces the rule if this is ever wrong.
   */
  function setAddItemAvailability() {
    var button = document.getElementById('addItemBtn');
    if (button) {
      if (state.writesBlocked()) {
        button.disabled = true;
        button.title = 'Saving is blocked until the data files are recovered';
      } else if (state.canManage()) {
        button.disabled = false;
        button.title = 'Add a new item to the catalogue';
      } else {
        button.disabled = true;
        button.title = 'Manager only';
      }
    }
    setEditItemAvailability();
  }

  /**
   * The drawer's Edit button: the same Manager and write-block rules.
   *
   * Hidden rather than disabled when it cannot be used, matching how the undo
   * control already treats a Staff viewer: a control that can only produce a
   * refusal is not worth showing. It also needs an item on screen to act on.
   */
  function setEditItemAvailability() {
    var button = document.getElementById('editItemBtn');
    if (!button) {
      return;
    }
    var usable = state.canManage() && !state.writesBlocked() && state.detail && state.detail.itemId;
    button.hidden = !usable;
  }

  /* --------------------------------------------------------------- settings */

  /**
   * The Settings form's controls.
   *
   * Nothing here validates a value. The number boxes are read as typed and
   * sent to Java, which refuses what it does not accept in its own words; a
   * range check duplicated here would be a second rule that could disagree
   * with the one that actually saves.
   *
   * The season-from-date checkbox does change the season select's
   * availability, because that is a permission question rather than a
   * validation one: with the months choosing the season, the stored name has
   * no effect and editing it would be editing something the server is not
   * reading. It is disabled, not cleared, so the stored name survives.
   */
  function wireSettingsForm() {
    // The demo-date box is watched exactly like the numbers: its text is sent as
    // typed and Java decides whether it is a date. No parsing, no masking and no
    // input filtering here - a keyboard filter would make "31/02/2026" hard to
    // type, and then Java could never say why it was refused.
    var watched = ['fSetWindow', 'fSetMargin', 'fSetHorizon', 'fSetDemoDate'];
    for (var i = 0; i < watched.length; i++) {
      var box = document.getElementById(watched[i]);
      if (box) {
        box.addEventListener('input', function () {
          StockPulseSettings.onFormChanged();
        });
      }
    }

    var season = document.getElementById('fSetSeason');
    if (season) {
      season.addEventListener('change', function () {
        StockPulseSettings.onFormChanged();
      });
    }

    var fromDate = document.getElementById('fSetSeasonFromDate');
    if (fromDate) {
      fromDate.addEventListener('change', function () {
        // The indicator on screen stays Java's until a save is answered; the
        // checkbox only decides which control is editable.
        StockPulseSettings.syncSeasonControl();
        StockPulseSettings.onFormChanged();
      });
    }

    var saveButton = document.getElementById('settingsSave');
    if (saveButton) {
      saveButton.addEventListener('click', function () {
        submitSettings();
      });
    }

    var resetButton = document.getElementById('settingsReset');
    if (resetButton) {
      resetButton.addEventListener('click', function () {
        StockPulseSettings.reset();
      });
    }

    // The save is started from the form, which owns the changed-field
    // comparison. This bridge is how it reaches `state`.
    global.StockPulseAppSaveSettings = function (fields) {
      if (!state.canManage() || state.writesBlocked()) {
        return;
      }
      state.saveSettings(fields).catch(function () {
        // Reported by the 'settingsRejected' / 'settingsBlocked' events.
      });
    };

    // The same bridge for one season's month range. The form has already
    // locked itself and recorded which season is in flight, so there is
    // nothing to do here but send; if the role or the write block says no,
    // the round is ended so the form cannot stay locked behind a request
    // that was never made.
    global.StockPulseAppSaveSeason = function (seasonName, fields) {
      if (!state.canManage() || state.writesBlocked()) {
        StockPulseSettings.endSeasonRound();
        return;
      }
      state.saveSeasonRange(seasonName, fields).catch(function () {
        // Reported by the 'seasonRejected' / 'seasonBlocked' events.
      });
    };
  }

  /** The Save button's handler: the form decides what, if anything, is sent. */
  function submitSettings() {
    if (!state.canManage() || state.writesBlocked()) {
      return;
    }
    StockPulseSettings.save();
  }

  /* ------------------------------------------------------------------ views */

  function renderView(view) {
    var sections = document.querySelectorAll('.view-section');
    for (var i = 0; i < sections.length; i++) {
      var section = sections[i];
      section.classList.toggle('active', section.id === 'view-' + view);
    }

    var buttons = document.querySelectorAll('.nav-btn[data-view]');
    for (var j = 0; j < buttons.length; j++) {
      var button = buttons[j];
      var isActive = button.getAttribute('data-view') === view;
      button.classList.toggle('active', isActive);
      if (isActive) {
        button.setAttribute('aria-current', 'page');
      } else {
        button.removeAttribute('aria-current');
      }
    }

    var copy = VIEW_TEXT[view];
    if (copy) {
      setText('viewTitle', copy.title);
      setText('viewSubtitle', copy.subtitle);
    }

    closeMobileMenu();
  }

  function wireNavigation() {
    var buttons = document.querySelectorAll('.nav-btn[data-view]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', function (event) {
        var view = event.currentTarget.getAttribute('data-view');
        state.setView(view);
      });
    }
  }

  /* ------------------------------------------------------------ role picker */

  function wireRolePicker() {
    var buttons = roleButtons();
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', function (event) {
        var role = event.currentTarget.getAttribute('data-role');
        if (role === state.role && state.bootstrap) {
          return;
        }
        setPickerBusy(true);
        setRoleNote('Switching role\u2026');
        // `setRole` reloads bootstrap and emits 'bootstrap', which is what
        // calls `setLoaded()`. Calling it here as well would load the
        // dashboard twice.
        state.setRole(role).catch(function (error) {
          setFailed(error);
        });
      });
    }
  }

  /* ------------------------------------------------------------ mobile menu */

  function wireMobileMenu() {
    var button = document.getElementById('mobileMenuBtn');
    if (!button) {
      return;
    }
    button.disabled = false;
    button.addEventListener('click', function () {
      var shell = document.getElementById('appShell');
      if (!shell) {
        return;
      }
      var open = shell.classList.toggle('sidebar-open');
      button.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }

  function closeMobileMenu() {
    var shell = document.getElementById('appShell');
    if (shell) {
      shell.classList.remove('sidebar-open');
    }
    var button = document.getElementById('mobileMenuBtn');
    if (button) {
      button.setAttribute('aria-expanded', 'false');
    }
  }

  /* ----------------------------------------------------------------- status */

  /**
   * A visible statement when startup failed. Without this the page would show
   * dashes and no explanation, which reads as "there is no stock" rather than
   * "the server is not answering".
   */
  function setFailed(error) {
    setPickerBusy(false);
    var message = (error && error.describe) ? error.describe() : 'The server did not answer.';
    setDateNote('No date');
    setRoleNote('The page could not reach the server, so no role is in force. ' + message);
    setStatus(message);
  }

  function setStatus(message) {
    var region = ensureStatusRegion();
    region.textContent = message;
    region.hidden = false;
  }

  function clearStatus() {
    var region = document.getElementById('statusRegion');
    if (region) {
      region.hidden = true;
      region.textContent = '';
    }
  }

  /**
   * The status strip is created here rather than in the shell because it only
   * exists to report a failure; the static page has nothing to say.
   */
  function ensureStatusRegion() {
    var region = document.getElementById('statusRegion');
    if (region) {
      return region;
    }
    region = document.createElement('div');
    region.id = 'statusRegion';
    region.className = 'status-strip is-danger';
    region.setAttribute('role', 'status');

    var main = document.querySelector('.main-area');
    var topBar = document.querySelector('.top-bar');
    if (main && topBar && topBar.parentNode === main) {
      main.insertBefore(region, topBar.nextSibling);
    } else if (main) {
      main.appendChild(region);
    }
    return region;
  }

  function setText(id, value) {
    var element = document.getElementById(id);
    if (element) {
      element.textContent = value;
    }
  }

  /* ------------------------------------------------------------------- start */

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
}(window));
