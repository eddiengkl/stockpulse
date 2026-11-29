/*
 * StockPulse — activity.js
 *
 * Paints the Activity view: GET /api/activity, newest first.
 *
 * The payload holds four strings per entry — the time as Java formatted it,
 * the role, the action and the detail. All four are printed as they arrived.
 * There is no relative time ("3 hours ago"), no grouping by day, no count, no
 * truncation and no re-ordering: the list is drawn top to bottom in the order
 * Java sent it, and every word of every row comes from the server.
 *
 * The route takes no filter parameters, so this view offers no search box and
 * no filter pills. A control here would do nothing.
 */

(function (global) {
  'use strict';

  var Format = global.StockPulseFormat;

  /**
   * Paints the entries Java sent.
   *
   * An empty list is a normal answer, not a failure, and says so as a fact
   * rather than inviting the reader to do something.
   */
  function render(payload) {
    var container = document.getElementById('activityList');
    if (!container) {
      return;
    }

    var entries = (payload && payload.entries) ? payload.entries : [];

    if (entries.length === 0) {
      container.innerHTML = '<p class="empty-note">'
        + Format.escapeHtml('No actions have been recorded yet.')
        + '</p>';
      return;
    }

    var html = '';
    for (var i = 0; i < entries.length; i++) {
      html += entryHtml(entries[i]);
    }
    container.innerHTML = html;
  }

  /** One recorded action. Every field is escaped before it reaches the page. */
  function entryHtml(entry) {
    var time = Format.escapeHtml(Format.textOrEmpty(entry.time));
    var role = Format.escapeHtml(Format.textOrEmpty(entry.role));
    var action = Format.escapeHtml(Format.textOrEmpty(entry.action));
    var detail = Format.textOrEmpty(entry.detail);

    return '<div class="queue-row activity-row">'
      +   '<div class="queue-row-head">'
      +     '<span class="queue-name">' + action + '</span>'
      +     '<span class="queue-chip">' + role + '</span>'
      +   '</div>'
      +   (detail ? '<div class="queue-reason">' + Format.escapeHtml(detail) + '</div>' : '')
      +   '<div class="queue-meta">' + time + '</div>'
      + '</div>';
  }

  /** Shown while the first request for this view is in flight. */
  function renderLoading() {
    var container = document.getElementById('activityList');
    if (!container) {
      return;
    }
    container.innerHTML = '<p class="empty-note">'
      + Format.escapeHtml('Loading the recorded actions\u2026')
      + '</p>';
  }

  /** Shown when Java refuses or the request fails. `message` comes from Java. */
  function renderFailure(message) {
    var container = document.getElementById('activityList');
    if (!container) {
      return;
    }
    container.innerHTML = '<p class="empty-note">'
      + Format.escapeHtml(message)
      + '</p>';
  }

  global.StockPulseActivity = {
    render: render,
    renderLoading: renderLoading,
    renderFailure: renderFailure
  };
}(window));
