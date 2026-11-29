/*
 * StockPulse — state.js
 *
 * One object holding what the server last told this page.
 *
 * The rule this file exists to protect: the page holds no derived figures. It
 * stores the bootstrap payload, the dashboard payload and the chosen view, and
 * hands them to renderers. If a screen needs a number, it reads it from one of
 * those payloads — it does not compute one, and there is no place here to
 * cache a computed one.
 *
 * `bootstrap` is the only payload loaded in this step. The dashboard cache is
 * declared because the shape of the page is settled, but nothing fills it yet.
 */

(function (global) {
  'use strict';

  /**
   * True when a failure means the server has blocked writes.
   *
   * Java answers a failed save with 503 and names the state in `detail`, as
   * `writesBlocked=true;...`. The flag is read rather than the status alone,
   * because a 503 can also mean the advisor is unavailable - and that has
   * nothing to do with whether saving works.
   */
  function isWriteBlocked(error) {
    if (!error) {
      return false;
    }
    if (error.code === 'DataFileException' || error.code === 'StorageBlockedException') {
      return true;
    }
    return typeof error.detail === 'string' && error.detail.indexOf('writesBlocked=true') >= 0;
  }

  function State(api) {
    this.api = api;

    /** The demo role the picker is on. Sent on every request by api.js. */
    this.role = global.StockPulseApi.ROLE_STAFF;

    /** The current view id: dashboard, inventory, activity or settings. */
    this.view = 'dashboard';

    /** GET /api/bootstrap, as returned. Belongs to the role that asked. */
    this.bootstrap = null;

    /** GET /api/dashboard, as returned. Null until loaded. */
    this.dashboard = null;

    /** GET /api/advisor/briefing, as returned. Null until loaded. */
    this.briefing = null;

    /**
     * GET /api/activity, as returned. Null until the Activity view asks.
     *
     * The entries arrive newest first, already limited by Java, with the time
     * as a finished string. Nothing is sorted, counted or re-formatted from
     * this object.
     */
    this.activity = null;

    /**
     * True while an activity request is in flight, so entering the view twice
     * in quick succession cannot start a second request.
     */
    this.activityLoading = false;

    /**
     * Which request generation the activity state belongs to.
     *
     * Bumped by `clearActivity`, which a role change calls. A request is
     * stamped with the value it started under; only a handler whose stamp
     * still matches may write `activity`, `activityLoading` or `lastError`, or
     * emit an event. This is what stops an answer from the previous role
     * landing after the new role has already loaded.
     */
    this.activityGeneration = 0;

    /** The promise of the activity request in flight, for joining. */
    this.activityRequest = null;

    /**
     * GET /api/items, as returned, for the filters currently applied.
     * `count` and `totalBeforeFilter` come from Java, so the page can say
     * "3 of 6" without counting anything itself.
     */
    this.items = null;

    /**
     * The filters the item list is showing. These are the values sent to
     * Java, not a record of what JavaScript decided: changing one re-asks
     * the server rather than narrowing the rows already in hand.
     */
    this.itemFilters = { search: '', category: '', status: 'all' };

    /** The most recent failure worth showing, or null. */
    this.lastError = null;

    /**
     * The item the drawer is showing: GET /api/items/{id}, as returned.
     * Null when no drawer is open or the request is still in flight.
     */
    this.detail = null;

    /** The id the drawer is trying to show, or null when it is closed. */
    this.detailId = null;

    /** True while a sale or undo request is in flight. */
    this.saleBusy = false;

    /** The last sale or undo answer, as Java sent it. Null until one arrives. */
    this.saleResult = null;
    this.undoResult = null;

    /** True while a delivery request is in flight. */
    this.deliveryBusy = false;

    /** The last delivery answer, as Java sent it. Null until one arrives. */
    this.deliveryResult = null;

    /** True while a waste request is in flight. */
    this.wasteBusy = false;

    /** The last waste answer, as Java sent it. Null until one arrives. */
    this.wasteResult = null;

    /** True while an add-item request is in flight. */
    this.addItemBusy = false;

    /** The last add-item answer, as Java sent it. Null until one arrives. */
    this.addItemResult = null;

    /** True while an edit-item request is in flight. */
    this.editItemBusy = false;

    /** The last edit-item answer, as Java sent it. Null until one arrives. */
    this.editItemResult = null;

    /**
     * True only while the refresh that follows a sale or undo is in flight.
     *
     * The refresh re-emits 'detail', which would otherwise clear the message
     * above the buttons a moment after Java's answer appeared there.
     */
    this.keepSaleNote = false;

    /** True while a bootstrap request is in flight. */
    this.loading = false;

    /**
     * Which request generation the bootstrap state belongs to.
     *
     * Bumped by `setRole`, which drops the payload the previous role loaded.
     * A quiet refresh started before the picker moved is stamped with the
     * value it started under; only a handler whose stamp still matches may
     * write `bootstrap` or emit. Without this, a slow answer for the old role
     * would land after the new role had already loaded and quietly reinstate
     * a payload describing permissions the person is no longer on screen.
     */
    this.bootstrapGeneration = 0;

    /** True while a settings save is in flight. */
    this.settingsBusy = false;

    /** The last saved-settings answer, as Java sent it. Null until one arrives. */
    this.settingsResult = null;

    /**
     * Why the refresh that followed the last save fell short, or null.
     *
     * `{ failed: ['dashboard'|'items'|'settings'], error }`. It exists so the
     * note can name the parts of the screen that are behind instead of saying
     * "the refresh failed" when only one of three requests did.
     */
    this.settingsRefreshFailure = null;

    /** True while a season range save is in flight. */
    this.seasonBusy = false;

    /** The season name whose range was last sent, or null. */
    this.seasonName = null;

    /** The last saved-season-range answer, as Java sent it. */
    this.seasonResult = null;

    /** Why the refresh that followed a season save fell short, or null. */
    this.seasonRefreshFailure = null;

    this.listeners = [];
  }

  /** Subscribes fn to state changes. Called with (state, reason). */
  State.prototype.subscribe = function (fn) {
    this.listeners.push(fn);
  };

  /** Notifies subscribers. `reason` says what changed, for targeted redraws. */
  State.prototype.emit = function (reason) {
    for (var i = 0; i < this.listeners.length; i++) {
      this.listeners[i](this, reason);
    }
  };

  /** What the server said this role may do. False until bootstrap answers. */
  State.prototype.canManage = function () {
    return Boolean(this.bootstrap && this.bootstrap.canManage);
  };

  /**
   * Whether the server has blocked writes, which it reports after a failed
   * save. The page disables its forms rather than letting someone fill one in
   * and be refused.
   */
  State.prototype.writesBlocked = function () {
    return Boolean(this.bootstrap && this.bootstrap.writesBlocked);
  };

  /** The effective date, as Java formatted it: text, weekday and ISO. */
  State.prototype.today = function () {
    return this.bootstrap ? this.bootstrap.today : null;
  };

  /**
   * Loads /api/bootstrap for the current role.
   *
   * Re-fetched whenever the picker changes, because `canManage` is derived
   * from the header on the request that asked. Holding the old answer would
   * show the previous role's permissions.
   */
  State.prototype.loadBootstrap = function () {
    var self = this;
    this.loading = true;
    this.emit('loading');
    this.api.setRole(this.role);

    return this.api.bootstrap().then(function (data) {
      self.bootstrap = data;
      self.lastError = null;
      self.loading = false;
      // Trust the server's view of the role over the local copy: it echoes
      // back the role it actually used.
      if (data && data.role) {
        self.role = data.role;
        self.api.setRole(data.role);
      }
      self.emit('bootstrap');
      return data;
    }, function (error) {
      self.bootstrap = null;
      self.lastError = error;
      self.loading = false;
      self.emit('error');
      throw error;
    });
  };

  /** Changes the demo role and reloads what that role is allowed to see. */
  State.prototype.setRole = function (role) {
    var wanted = (role === global.StockPulseApi.ROLE_MANAGER)
      ? global.StockPulseApi.ROLE_MANAGER
      : global.StockPulseApi.ROLE_STAFF;

    if (wanted === this.role && this.bootstrap) {
      return Promise.resolve(this.bootstrap);
    }

    this.role = wanted;
    this.api.setRole(wanted);
    // Anything already loaded was answered for the previous role.
    this.dashboard = null;
    this.briefing = null;
    this.items = null;
    // A quiet refresh already in flight belongs to the role being left. Bumping
    // the generation is what stops its answer landing after this one: see
    // `bootstrapGeneration`.
    this.bootstrapGeneration = this.bootstrapGeneration + 1;
    // The activity payload echoes the role that asked for it, so it goes too;
    // see `clearActivity` for why the in-flight record is dropped as well.
    this.clearActivity();
    // The open drawer's payload was also fetched under the old role, so it is
    // dropped too; the drawer closes rather than showing a stale item.
    this.detail = null;
    this.detailId = null;
    this.emit('role');
    return this.loadBootstrap();
  };

  /**
   * Loads GET /api/dashboard.
   *
   * The payload is stored exactly as returned. Nothing is derived from it here
   * — a renderer that needs a figure reads the field out of this object, and
   * nothing in this file adds one up.
   */
  State.prototype.loadDashboard = function () {
    var self = this;
    return this.api.dashboard().then(function (data) {
      self.dashboard = data;
      self.emit('dashboard');
      return data;
    }, function (error) {
      self.dashboard = null;
      self.emit('dashboardError');
      throw error;
    });
  };

  /** Loads GET /api/advisor/briefing, which always answers 200. */
  State.prototype.loadBriefing = function () {
    var self = this;
    return this.api.briefing().then(function (data) {
      self.briefing = data;
      self.emit('briefing');
      return data;
    }, function (error) {
      self.briefing = null;
      self.emit('briefingError');
      throw error;
    });
  };

  /**
   * Loads GET /api/activity, the recorded actions newest first.
   *
   * The route takes no parameters and is not restricted by role, so the whole
   * request is "ask, store, hand back". The payload is kept exactly as
   * returned: the entries are in Java's order, Java limited how many there
   * are, and every string in each entry was formatted by Java. Nothing here
   * sorts them, counts them, trims the list or turns a time into "3 hours
   * ago".
   *
   * A request already in flight is joined rather than duplicated, so clicking
   * back and forth between views cannot stack up activity calls.
   *
   * Every request is stamped with the generation it was started in, and only
   * a handler whose stamp still matches `activityGeneration` may write state
   * or emit. `clearActivity` - called on a role change - bumps the generation,
   * which is what stops a request started under the previous role from
   * landing after the new one: its handlers see a stale stamp, change
   * nothing, and emit nothing. Without the check, an old answer arriving last
   * would overwrite the new role's payload, clear its loading flag, and put
   * its own error or list on screen.
   */
  State.prototype.loadActivity = function () {
    var self = this;
    if (this.activityLoading) {
      return this.activityRequest;
    }

    // The generation this request belongs to. It is captured once, here, so
    // the handlers can tell whether their request is still the current one.
    var generation = this.activityGeneration;

    this.activityLoading = true;
    this.emit('activityLoading');

    this.activityRequest = this.api.activity().then(function (data) {
      if (!self.activityIsCurrent(generation)) {
        // A later generation has taken over. This answer describes a role the
        // picker has already left, so it is returned to the caller and goes no
        // further: no payload, no loading change, no event.
        return data;
      }
      self.activityLoading = false;
      self.activity = data;
      self.lastError = null;
      self.emit('activity');
      return data;
    }, function (error) {
      if (!self.activityIsCurrent(generation)) {
        // The failure belongs to the previous generation too. It is not this
        // role's error, so it is neither stored nor shown.
        throw error;
      }
      self.activityLoading = false;
      self.activity = null;
      self.lastError = error;
      self.emit('activityError');
      throw error;
    });

    return this.activityRequest;
  };

  /** True when `generation` is still the one the activity state belongs to. */
  State.prototype.activityIsCurrent = function (generation) {
    return generation === this.activityGeneration;
  };

  /**
   * Drops the activity payload, the request in flight, and any handler still
   * waiting on an older one.
   *
   * Called when the role changes: the payload echoes the role that asked for
   * it, so it describes the previous role once the picker moves. Bumping the
   * generation is the part that matters - it invalidates the success and
   * failure handlers of every request started before this call, so an answer
   * that arrives later cannot write over what the new role loaded. The
   * pending reference is cleared as well, so the next request is not joined to
   * a request from the previous role.
   */
  State.prototype.clearActivity = function () {
    this.activityGeneration = this.activityGeneration + 1;
    this.activity = null;
    this.activityLoading = false;
    this.activityRequest = null;
  };

  /**
   * Re-reads the activity log for the role now selected.
   *
   * Called after a new bootstrap payload arrives, and only when the Activity
   * view is the one on screen: opening the view later loads it on entry, so a
   * role change made while the dashboard is showing costs no activity
   * request.
   */
  State.prototype.refreshActivityIfShowing = function () {
    if (this.view !== 'activity') {
      return null;
    }
    return this.loadActivity().catch(function () {
      // Reported by the 'activityError' event.
    });
  };

  /**
   * Loads GET /api/items for the current filters.
   *
   * Every filter is handed to Java in the query string, including the search
   * text. Nothing is decided here: `count` and `totalBeforeFilter` arrive in
   * the response, and the page prints them rather than counting rows.
   *
   * The response is stored only if it still matches the filters that asked for
   * it. Typing quickly fires several requests, and an earlier one can answer
   * last; without this check the table would show results for a query the user
   * has already moved on from.
   */
  State.prototype.loadItems = function () {
    var self = this;
    var sent = {
      search: this.itemFilters.search,
      category: this.itemFilters.category,
      status: this.itemFilters.status
    };

    this.emit('itemsLoading');

    return this.api.items({
      search: sent.search,
      category: sent.category,
      status: (sent.status === 'all' ? '' : sent.status)
    }).then(function (data) {
      if (!self.filtersStillCurrent(sent)) {
        // A later request has taken over; this answer is stale. Return it to
        // the caller but do not overwrite what the user is now looking at.
        return data;
      }
      self.items = data;
      self.lastError = null;
      self.emit('items');
      return data;
    }, function (error) {
      if (self.filtersStillCurrent(sent)) {
        self.items = null;
        // Recorded before the event so the handler reports this failure and
        // not whatever failed earlier in the session.
        self.lastError = error;
        self.emit('itemsError');
      }
      throw error;
    });
  };

  /** True when `sent` still describes the filters on screen. */
  State.prototype.filtersStillCurrent = function (sent) {
    return this.itemFilters.search === sent.search
        && this.itemFilters.category === sent.category
        && this.itemFilters.status === sent.status;
  };

  /**
   * Applies a filter change and reloads the list from Java.
   *
   * The caller states the whole filter set rather than mutating state, so a
   * stale request can be recognised as stale by comparing it with this record.
   */
  State.prototype.setItemFilters = function (changes) {
    var next = {
      search: changes.search !== undefined ? changes.search : this.itemFilters.search,
      category: changes.category !== undefined ? changes.category : this.itemFilters.category,
      status: changes.status !== undefined ? changes.status : this.itemFilters.status
    };

    if (next.search === this.itemFilters.search
        && next.category === this.itemFilters.category
        && next.status === this.itemFilters.status) {
      return Promise.resolve(this.items);
    }

    this.itemFilters = next;
    return this.loadItems();
  };

  /**
   * Opens the drawer for one item and loads its detail.
   *
   * Only the request is made here; the 'detail' event that follows is what
   * paints the drawer, so an opened row and a reopened one take the same path.
   *
   * The id is recorded before the request so a slow answer can be recognised
   * as stale: if the person clicks another row while this one is in flight,
   * `detailId` has moved on and the older payload is dropped rather than
   * drawn over the newer item.
   */
  State.prototype.openDetail = function (itemId) {
    var self = this;
    this.detailId = itemId;
    this.detail = null;
    // A new item starts with no answer on screen: the previous item's "Sold…"
    // or refusal says nothing about this one.
    this.saleResult = null;
    this.undoResult = null;
    this.deliveryResult = null;
    this.wasteResult = null;
    this.keepSaleNote = false;
    this.emit('detailLoading');

    return this.api.item(itemId).then(function (data) {
      if (self.detailId !== itemId) {
        // A different item was opened while this was loading.
        return data;
      }
      self.detail = data;
      self.lastError = null;
      self.emit('detail');
      return data;
    }, function (error) {
      if (self.detailId === itemId) {
        self.detail = null;
        self.lastError = error;
        self.emit('detailError');
      }
      throw error;
    });
  };

  /** Closes the drawer. The payload is discarded so nothing stale can reopen. */
  State.prototype.closeDetail = function () {
    this.detailId = null;
    this.detail = null;
    this.emit('detailClosed');
  };

  /**
   * Records a sale and refreshes what the page shows afterwards.
   *
   * The quantity and price are sent exactly as typed. Whether the sale is
   * allowed, which batch it draws from, what stock is left and what the new
   * risk is are all decided by Java; this method only forwards the answer.
   *
   * `unitPrice` is omitted when the field was left blank, because the server
   * reads a missing price as "use the item's own selling price". Sending 0
   * would record a free sale.
   */
  State.prototype.recordSale = function (itemId, qty, unitPrice) {
    var self = this;
    var fields = { qty: qty };
    if (unitPrice !== null && unitPrice !== '') {
      fields.unitPrice = unitPrice;
    }
    this.saleBusy = true;
    this.emit('saleBusy');
    return this.api.sale(itemId, fields).then(function (result) {
      self.saleBusy = false;
      self.saleResult = result;
      self.emit('saleDone');
      self.refreshAfterChange(itemId);
      return result;
    }, function (error) {
      self.saleBusy = false;
      self.saleResult = null;
      self.lastError = error;
      self.emit('saleFailed');
      throw error;
    });
  };

  /**
   * Undoes the most recent sale of the item.
   *
   * Java decides whether there is one to undo and whether this role may. A
   * `false` result is a normal answer, not a failure, and is passed on as one.
   */
  State.prototype.undoSale = function (itemId) {
    var self = this;
    this.saleBusy = true;
    this.emit('saleBusy');
    return this.api.undoSale(itemId, {}).then(function (result) {
      self.saleBusy = false;
      self.undoResult = result;
      self.emit('undoDone');
      // `undone: false` means there was no sale to undo, so no batch moved and
      // no figure changed. Nothing is refreshed in that case: there is nothing
      // new to show, and the message already says why.
      if (result && result.undone) {
        self.refreshAfterChange(itemId);
      }
      return result;
    }, function (error) {
      self.saleBusy = false;
      self.undoResult = null;
      self.lastError = error;
      self.emit('saleFailed');
      throw error;
    });
  };

  /**
   * Records a delivery into the item and refreshes what the page shows after.
   *
   * The three fields go to Java exactly as typed: quantity, unit cost, and the
   * expiry date in the server's own format (dd/MM/yyyy). Nothing is checked
   * here beyond the empty box — whether the item needs an expiry, whether the
   * date parses, whether it is already past, and how the new batch fits the
   * remaining capacity are all Java's calls, and its refusal is shown as sent.
   *
   * `expiryDate` is omitted when the field was left blank, which the server
   * reads as "no expiry". For an item that does expire, Java names that as the
   * reason it declined rather than this file inventing a default.
   */
  State.prototype.receiveDelivery = function (itemId, qty, unitCost, expiryDate) {
    var self = this;
    var fields = { qty: qty, unitCost: unitCost };
    if (expiryDate !== null && expiryDate !== undefined && expiryDate !== '') {
      fields.expiryDate = expiryDate;
    }
    this.deliveryBusy = true;
    this.deliveryResult = null;
    this.emit('deliveryBusy');
    return this.api.delivery(itemId, fields).then(function (result) {
      self.deliveryBusy = false;
      self.deliveryResult = result;
      self.emit('deliveryDone');
      self.refreshAfterChange(itemId);
      return result;
    }, function (error) {
      self.deliveryBusy = false;
      self.deliveryResult = null;
      self.lastError = error;
      self.emit('deliveryFailed');
      throw error;
    });
  };

  /**
   * Records a write-off and refreshes what the page shows afterwards.
   *
   * The batch id, quantity and reason go to Java exactly as chosen and typed.
   * Whether the batch belongs to this item, whether it has that much left, and
   * what the loss is worth are all Java's decisions; this method only forwards
   * the answer. The reason is never defaulted here - a blank field is sent as
   * blank and Java answers "The field 'reason' is required."
   */
  State.prototype.recordWaste = function (itemId, batchId, qty, reason) {
    var self = this;
    this.wasteBusy = true;
    this.wasteResult = null;
    this.emit('wasteBusy');
    return this.api.waste(itemId, { batchId: batchId, qty: qty, reason: reason }).then(function (result) {
      self.wasteBusy = false;
      self.wasteResult = result;
      self.emit('wasteDone');
      self.refreshAfterChange(itemId);
      return result;
    }, function (error) {
      self.wasteBusy = false;
      self.wasteResult = null;
      self.lastError = error;
      self.emit('wasteFailed');
      throw error;
    });
  };

  /**
   * Adds an item to the catalogue and refreshes what the page shows after.
   *
   * Every field goes to Java exactly as typed - nothing is converted or
   * defaulted here, and the form trims surrounding whitespace before it
   * calls this method. Whether the id is free, whether the prices are sane,
   * whether the pack size and lead time make sense and whether the season
   * exists are all Java's decisions, and its refusal is shown as sent.
   *
   * The item is created with no stock; Java creates no batch either, so the new
   * item reads as out of stock until a delivery is recorded for it.
   */
  State.prototype.addItem = function (fields) {
    var self = this;
    this.addItemBusy = true;
    this.addItemResult = null;
    this.emit('addItemBusy');
    return this.api.addItem(fields).then(function (result) {
      self.addItemBusy = false;
      self.addItemResult = result;
      self.emit('addItemDone');
      // The catalogue grew, so the list and its totals are both stale. The
      // briefing is not re-requested: the cached text is re-rendered.
      self.loadItems().catch(function () {});
      self.refreshDashboard();
      return result;
    }, function (error) {
      self.addItemBusy = false;
      self.addItemResult = null;
      self.lastError = error;
      self.emit('addItemFailed');
      throw error;
    });
  };

  /**
   * Saves changes to an existing item and refreshes what the page shows after.
   *
   * The id is the URL, not a field: Java fixes an item's id and type once it
   * exists, so this method forwards the same body the add form sends minus the
   * id. Whether a price is sane, whether the pack size and lead time make sense
   * and whether the season exists are all Java's decisions, and its refusal is
   * shown as sent.
   *
   * The refresh is best effort and re-uses the stock-change path, so the
   * drawer, the list and the dashboard are all re-read from the server. The
   * AI briefing is not re-requested: the cached text is re-rendered.
   */
  State.prototype.updateItem = function (itemId, fields) {
    var self = this;
    this.editItemBusy = true;
    this.editItemResult = null;
    this.emit('editItemBusy');
    return this.api.updateItem(itemId, fields).then(function (result) {
      self.editItemBusy = false;
      self.editItemResult = result;
      self.emit('editItemDone');
      self.refreshAfterChange(itemId);
      return result;
    }, function (error) {
      self.editItemBusy = false;
      self.editItemResult = null;
      self.lastError = error;
      self.emit('editItemFailed');
      throw error;
    });
  };

  /**
   * Re-reads the affected item and the inventory list after a stock change.
   *
   * Both are asked of the server rather than patched from the response, so the
   * drawer's figures, the table's rows and the totals all come from one place.
   * Failures here are ignored on purpose: the sale itself already succeeded,
   * and a failed refresh should not be reported as a failed sale.
   */
  State.prototype.refreshAfterChange = function (itemId) {
    var self = this;
    this.keepSaleNote = true;
    this.api.item(itemId).then(function (data) {
      if (self.detailId === itemId) {
        self.detail = data;
        self.emit('detail');
      }
    }, function () {}).then(function () {
      self.keepSaleNote = false;
    });
    this.loadItems().catch(function () {});
    this.refreshDashboard();
  };

  /**
   * Re-reads the dashboard totals and warning queues, best effort.
   *
   * The sale already succeeded, so a failure here must not surface as a failed
   * sale. `loadDashboard` emits 'dashboard' on success, which repaints the
   * figures; its failure path would blank the KPIs, so the error is swallowed
   * instead and the previous figures stay on screen.
   *
   * The advisor briefing is deliberately not re-requested: the AI text is
   * cached in `this.briefing` and is re-rendered with the new figures, so a
   * stock change costs no model call.
   */
  State.prototype.refreshDashboard = function () {
    var self = this;
    this.loadDashboard().catch(function () {
      // Keep whatever the dashboard was already showing. Nothing is reported:
      // the stock change itself was accepted by the server.
      self.lastError = null;
    });
  };

  /**
   * Re-reads GET /api/bootstrap after a save, without re-requesting anything
   * else.
   *
   * This is the narrow half of a full load. It answers a different question
   * from `loadBootstrap`: the role has not changed, so the payload describes
   * the same role as before, and only the settings (and the dates and seasons
   * that follow from them) are worth re-reading.
   *
   * It therefore does not emit 'bootstrap'. That event is what `setLoaded()`
   * answers, and `setLoaded()` loads the dashboard *and* the AI briefing *and*
   * the activity log - three requests this call must not cause.
   *
   * It emits nothing at all. 'settingsRefreshed' means the *whole* round is
   * done, and bootstrap is only one of its three requests: emitting here would
   * say the screen matches the server while the dashboard and the item list
   * were still missing, and would make one save produce two "refreshed"
   * events. Only `refreshAfterSettings` - which can see all three - emits it,
   * exactly once. This method just reports its own answer to that caller.
   *
   * A stale answer is ignored. `bootstrapGeneration` is captured before the
   * request; if the picker moves while it is in flight, the generation is
   * bumped and this handler sees that its stamp no longer matches. It then
   * writes nothing, so the previous role's settings cannot overwrite the ones
   * the new role just loaded. The caller is told, rather than left waiting, by
   * resolving with null.
   */
  State.prototype.refreshBootstrapQuietly = function () {
    var self = this;
    var generation = this.bootstrapGeneration;
    var role = this.role;
    this.api.setRole(role);

    return this.api.bootstrap().then(function (data) {
      if (generation !== self.bootstrapGeneration || role !== self.role) {
        // The picker moved while this was in flight. The answer describes a
        // role the page has already left.
        return null;
      }
      self.bootstrap = data;
      self.lastError = null;
      return data;
    }, function (error) {
      if (generation !== self.bootstrapGeneration || role !== self.role) {
        // The failure belongs to a role the page has already left. It is marked
        // so the round it belongs to is not reported as a failed refresh: the
        // new role's load is the one that decides what is on screen.
        error.stale = true;
        throw error;
      }
      self.lastError = error;
      throw error;
    });
  };

  /**
   * Saves the changed settings and then re-reads what they affect.
   *
   * `fields` holds only the fields the form found to differ, in the names the
   * route reads. Nothing is added to it here: which fields are sent is decided
   * by the form, and whether each value is acceptable is decided by Java.
   *
   * The three steps are deliberately separate events, because they are three
   * separate facts and merging them would mislead:
   *
   *   'settingsSaved'      - the PUT succeeded. This is the fact that matters,
   *                          and it is reported even if everything after it
   *                          fails.
   *   'settingsRefreshed'  - bootstrap, dashboard and the item list were all
   *                          re-read, so the screen matches the server.
   *   'settingsRefreshFailed' - the save worked and the re-read did not. The
   *                          caller says so in those words; it must never be
   *                          presented as a failed save, and the write is not
   *                          retried.
   *
   * The AI briefing is not re-requested at any point: it is a model call, and
   * a threshold change does not need a new one. The cached text is re-rendered
   * with the new figures by whoever paints the dashboard.
   */
  State.prototype.saveSettings = function (fields) {
    var self = this;
    this.settingsBusy = true;
    this.settingsResult = null;
    this.emit('settingsBusy');

    return this.api.saveSettings(fields).then(function (result) {
      self.settingsBusy = false;
      self.settingsResult = result;
      self.emit('settingsSaved');
      // The refresh is started, not awaited: `saveSettings` resolves when the
      // save is done, and the outcome of the re-read is reported by the round's
      // own event ('settingsRefreshed' or 'settingsRefreshFailed'). The extra
      // `catch` is belt and braces - `refreshAfterSettings` already resolves
      // rather than rejecting - so no path can leave an unhandled rejection
      // behind while the page had said everything it needed to say.
      self.refreshAfterSettings().catch(function () {
        // Unreachable by design; see `refreshAfterSettings`.
      });
      return result;
    }, function (error) {
      self.settingsBusy = false;
      self.settingsResult = null;
      self.lastError = error;
      if (error && isWriteBlocked(error)) {
        // The server said its writes are blocked. Its own flag travels in the
        // detail of this answer, so the page records it rather than asking a
        // second question - and the write is not retried.
        self.markWritesBlocked();
        self.emit('settingsBlocked');
      } else {
        self.emit('settingsRejected');
      }
      throw error;
    });
  };

  /**
   * Records that the server has blocked writes, without a request.
   *
   * `writesBlocked` is Java's answer, and the only two places that change it
   * are a bootstrap payload and this note from a 503. Nothing here decides
   * when the block lifts: only a fresh bootstrap saying so does that.
   */
  State.prototype.markWritesBlocked = function () {
    if (this.bootstrap) {
      this.bootstrap.writesBlocked = true;
    }
  };

  /**
   * Saves one season's month range, then re-reads what it moves.
   *
   * The PUT is `PUT /api/seasons/{name}`; `fields` holds `startMonth` and
   * `endMonth` exactly as the form built them. Nothing is validated here: a
   * month outside 1..12 is Java's to refuse, and the caller shows its message.
   *
   * The three events mirror `saveSettings`, because the same three facts must
   * stay apart: the range was saved, the views were re-read, or the save
   * worked and a re-read did not. The re-read is the same round - bootstrap,
   * dashboard and items - for the same reason: a season range decides which
   * season applies, which decides every seasonal figure on both screens.
   *
   * The AI briefing is not re-requested. The cached text is re-rendered with
   * the new figures, so the advisor is never asked a question nobody asked it.
   */
  State.prototype.saveSeasonRange = function (seasonName, fields) {
    var self = this;
    this.seasonBusy = true;
    this.seasonResult = null;
    this.seasonName = seasonName;
    this.emit('seasonBusy');

    return this.api.saveSeason(seasonName, fields).then(function (result) {
      self.seasonBusy = false;
      self.seasonResult = result;
      self.emit('seasonSaved');
      self.refreshAfterSeason().catch(function () {
        // Unreachable by design; see `refreshAfterSettings`.
      });
      return result;
    }, function (error) {
      self.seasonBusy = false;
      self.seasonResult = null;
      self.lastError = error;
      if (error && isWriteBlocked(error)) {
        self.markWritesBlocked();
        self.emit('seasonBlocked');
      } else {
        self.emit('seasonRejected');
      }
      throw error;
    });
  };

  /**
   * Re-reads everything a season range move changes, in one round.
   *
   * Same shape and same verdict rule as `refreshAfterSettings`: the round is a
   * success only when bootstrap, the dashboard and the item list all answered,
   * and the outcome is one event so a caller cannot read it two ways. The
   * labels keep their names ('settings', 'dashboard', 'items') because they
   * say which *payload* fell short, not which form was saved.
   */
  State.prototype.refreshAfterSeason = function () {
    var self = this;

    function settle(label, promise) {
      return promise.then(function (value) {
        return { label: label, ok: value !== null, stale: value === null, error: null };
      }, function (error) {
        if (error && error.stale) {
          return { label: label, ok: false, stale: true, error: error };
        }
        return { label: label, ok: false, stale: false, error: error };
      });
    }

    return Promise.all([
      settle('settings', this.refreshBootstrapQuietly()),
      settle('dashboard', this.loadDashboard()),
      settle('items', this.loadItems())
    ]).then(function (results) {
      if (results.some(function (r) { return r.stale; })) {
        return { refreshed: false, failed: [], superseded: true };
      }

      var failed = results.filter(function (r) { return !r.ok; })
        .map(function (r) { return r.label; });

      if (failed.length === 0) {
        self.emit('seasonRefreshed');
        return { refreshed: true, failed: [], superseded: false };
      }

      self.seasonRefreshFailure = { failed: failed, error: results.filter(function (r) {
        return !r.ok;
      })[0].error };
      self.emit('seasonRefreshFailed');
      return { refreshed: false, failed: failed, superseded: false };
    });
  };

  /**
   * Re-reads everything a settings change can move, in one round.
   *
   * The three requests are independent and run together. The round is only a
   * success when **all three** answered: bootstrap alone is not enough, because
   * the dashboard figures and the item rows would still be the ones the old
   * settings produced, and saying "refreshed" then would be a claim the screen
   * cannot back up. So the outcome is a single verdict:
   *
   *   'settingsRefreshed'     - all three answered. The screen matches the
   *                             server. Emitted once, here, and nowhere else:
   *                             the per-request events ('dashboard',
   *                             'dashboardError', 'items', 'itemsError') still
   *                             fire, but they describe one request each and
   *                             are not the round's result.
   *   'settingsRefreshFailed' - the save worked and at least one re-read did
   *                             not. The save is still reported as successful;
   *                             this event only says the display is behind,
   *                             and names the parts that failed.
   *
   * Nothing here rethrows. A rejection would be a second report of a failure
   * the events already carry, and would surface as an unhandled rejection in
   * the caller that only awaited the save. The returned promise always
   * resolves, with `{ refreshed, failed }` so a caller can tell which happened
   * without listening to the events.
   */
  State.prototype.refreshAfterSettings = function () {
    var self = this;

    // Each request is turned into a settled record here, so the round can read
    // all three outcomes instead of stopping at the first failure. A request
    // that fails is *not* silent: its failure is what turns the verdict into
    // 'settingsRefreshFailed' and is named in `failed`.
    function settle(label, promise) {
      return promise.then(function (value) {
        // A quiet bootstrap resolves with null when the picker moved under it.
        // That is not a failure of this round; it means a newer load owns the
        // screen. It is flagged so the round can stand down entirely.
        return { label: label, ok: value !== null, stale: value === null, error: null };
      }, function (error) {
        if (error && error.stale) {
          return { label: label, ok: false, stale: true, error: error };
        }
        return { label: label, ok: false, stale: false, error: error };
      });
    }

    return Promise.all([
      settle('settings', this.refreshBootstrapQuietly()),
      settle('dashboard', this.loadDashboard()),
      settle('items', this.loadItems())
    ]).then(function (results) {
      if (results.some(function (r) { return r.stale; })) {
        // The role changed while the round was in flight. That newer load has
        // already repainted everything, so this round reports nothing: saying
        // "refreshed" would describe the previous role, and saying "failed"
        // would blame the new one for a request it never made.
        return { refreshed: false, failed: [], superseded: true };
      }

      var failed = results.filter(function (r) { return !r.ok; })
        .map(function (r) { return r.label; });

      if (failed.length === 0) {
        self.emit('settingsRefreshed');
        return { refreshed: true, failed: [], superseded: false };
      }

      // The record the note is written from. The labels are the parts of the
      // screen that are behind, in the order the round ran.
      self.settingsRefreshFailure = { failed: failed, error: results.filter(function (r) {
        return !r.ok;
      })[0].error };
      self.emit('settingsRefreshFailed');
      return { refreshed: false, failed: failed, superseded: false };
    });
  };

  /** Switches the visible view. */
  State.prototype.setView = function (view) {
    if (this.view === view) {
      return;
    }
    this.view = view;
    this.emit('view');
  };

  global.StockPulseState = {
    State: State,
    create: function (api) {
      return new State(api);
    }
  };
}(window));
