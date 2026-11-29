/*
 * StockPulse — chat.js
 *
 * The "Ask Gemini" panel: POST /api/ai/chat, one question at a time.
 *
 * What this file does NOT do:
 *
 *   - It never calls Gemini. It posts to the Java server, which owns the key
 *     and makes the call. No key is read, stored, logged or displayed here,
 *     and no endpoint can return one.
 *   - It never invents a reply. When Java says `chatAvailable: false`, the
 *     panel shows Java's own message and remedy and adds no bubble. There is
 *     no local fallback answer, because the briefing's rule summary is not an
 *     answer to a question and must not be dressed up as one.
 *   - It never claims the model used the café's figures. The only context
 *     fields shown are `contextProvided`, `contextItems` and `contextAsOf`,
 *     and they are worded as "context was available", never "grounded",
 *     "based on your stock" or "used your data".
 *
 * The turn contract sent with each question is the one in
 * src/ai/ChatService.java:
 *
 *   question          the current question, 1..500 characters
 *   turnCount         0..6
 *   turnNRole         "user" or "model"
 *   turnNText         that prior message, 1..500 characters
 *
 * History is per tab, in sessionStorage, so a reload restores the panel and
 * closing the tab clears it. If sessionStorage is missing or throws - private
 * mode, storage disabled, quota - the panel keeps the same array in memory and
 * says so quietly. localStorage is never used: history must not outlive the
 * tab. Nothing is written to the server's data files, and the server keeps no
 * conversation either.
 */

(function (global) {
  'use strict';

  var Format = global.StockPulseFormat;

  /**
   * Mirrors ChatService.MAX_TURNS. Only the most recent messages are sent, so
   * a long session still produces a bounded request.
   */
  var MAX_TURNS = 6;

  /** Mirrors ChatService.MAX_QUESTION_CHARS. Enforced before sending, and stated in the UI. */
  var MAX_CHARS = 500;

  /** One key per tab session. The prefix matches nothing else this page stores. */
  var STORAGE_KEY = 'stockpulse.chat.v1';

  /** Each entry is {role: 'user'|'model', text: string}. Never sent as JSON. */
  var messages = [];

  /** Where messages were restored from, for the note under the panel title. */
  var storageState = 'memory';

  /** True while a request is in flight, so a second send cannot start. */
  var sending = false;

  /** The api client, handed in by app.js at boot. */
  var api = null;

  /* --------------------------------------------------------------- storage */

  /**
   * The browser's sessionStorage, or null when it cannot be used.
   *
   * Reaching for the property itself can throw in a browser with storage
   * disabled, so even the lookup is guarded.
   */
  function store() {
    try {
      var s = global.sessionStorage;
      if (!s) {
        return null;
      }
      // A write-and-remove is the only reliable test: some browsers expose the
      // object but throw on every call.
      var probe = '__stockpulse_probe__';
      s.setItem(probe, '1');
      s.removeItem(probe);
      return s;
    } catch (e) {
      return null;
    }
  }

  /**
   * Reads the saved conversation.
   *
   * Anything unreadable is treated as no history. A stored entry is kept only
   * when it has the two fields this file writes and the text is a string, so
   * a hand-edited value cannot put an object into the renderer.
   */
  function loadHistory() {
    var s = store();
    if (!s) {
      storageState = 'memory';
      return [];
    }
    var raw = null;
    try {
      raw = s.getItem(STORAGE_KEY);
    } catch (e) {
      storageState = 'memory';
      return [];
    }
    storageState = 'session';
    if (!raw) {
      return [];
    }
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return [];
    }
    if (!parsed || !parsed.length) {
      return [];
    }
    var kept = [];
    for (var i = 0; i < parsed.length; i++) {
      var entry = parsed[i];
      if (!entry || typeof entry.text !== 'string') {
        continue;
      }
      if (entry.role !== 'user' && entry.role !== 'model') {
        continue;
      }
      kept[kept.length] = { role: entry.role, text: entry.text };
    }
    return kept;
  }

  /** Saves the conversation. A failure to save never loses what is on screen. */
  function saveHistory() {
    var s = store();
    if (!s) {
      storageState = 'memory';
      return;
    }
    try {
      s.setItem(STORAGE_KEY, JSON.stringify(messages));
      storageState = 'session';
    } catch (e) {
      // Quota or a revoked permission mid-session: keep going in memory.
      storageState = 'memory';
    }
  }

  /* ----------------------------------------------------------------- turns */

  /**
   * The last six messages as form fields.
   *
   * The current question is sent separately, so only messages that are already
   * in the history become turns. Fields are built with sequential names -
   * turn1Role, turn1Text - because the server rejects a repeated field.
   */
  function turnFields() {
    var fields = {};
    var count = 0;
    var total = 0;

    // Walk backwards to take the most recent, then reverse into oldest-first
    // order, which is the order a conversation is read in.
    var start = messages.length - MAX_TURNS;
    if (start < 0) {
      start = 0;
    }
    var picked = [];
    for (var i = start; i < messages.length; i++) {
      var message = messages[i];
      var text = message.text.length > MAX_CHARS
        ? message.text.substring(0, MAX_CHARS)
        : message.text;
      if (!text) {
        continue;
      }
      picked[picked.length] = { role: message.role, text: text };
      total += text.length;
    }
    // Drop the oldest picked turns until the conversation fits the same 3500
    // total the server enforces, so a long history cannot cause a 400.
    var limit = 3500;
    while (picked.length && total > limit) {
      total -= picked[0].text.length;
      picked.splice(0, 1);
    }

    for (var j = 0; j < picked.length; j++) {
      count++;
      fields['turn' + count + 'Role'] = picked[j].role;
      fields['turn' + count + 'Text'] = picked[j].text;
    }
    fields.turnCount = count;
    return fields;
  }

  /** Builds the fields for one question, then sends it. */
  function send(question) {
    if (!api || sending) {
      return;
    }
    var text = question.trim();
    if (!text) {
      return;
    }
    if (text.length > MAX_CHARS) {
      text = text.substring(0, MAX_CHARS);
    }

    // Prior turns are whatever was already in the history when this question
    // was asked - computed before the question is appended, so the question is
    // not sent twice.
    var fields = turnFields();
    fields.question = text;

    messages[messages.length] = { role: 'user', text: text };
    saveHistory();
    renderMessages();
    showSending(true);
    setNotice('');

    sending = true;
    api.chat(fields).then(function (data) {
      sending = false;
      showSending(false);
      acceptAnswer(data);
    }, function (error) {
      sending = false;
      showSending(false);
      // A refusal or a transport failure: Java's words, and no reply bubble.
      setNotice(describeError(error,
        'The question could not be sent. Check that StockPulse is running.'));
    });
  }

  /**
   * Turns a successful response into either a reply bubble or a notice.
   *
   * `chatAvailable` is the only thing that decides which. A false value means
   * no answer exists - not a quiet one, not a rule-based one - so nothing is
   * added to the conversation.
   */
  function acceptAnswer(data) {
    if (!data) {
      setNotice('The server answered with an empty response.');
      return;
    }

    if (data.chatAvailable !== true || !data.reply) {
      var unavailable = data.unavailable || {};
      setNotice((unavailable.message || 'Gemini chat is unavailable on this server.')
        + (unavailable.remediation ? ' ' + unavailable.remediation : ''));
      renderMessages();
      return;
    }

    messages[messages.length] = { role: 'model', text: String(data.reply) };
    saveHistory();
    renderMessages();
    setContextNote(data);
  }

  /* -------------------------------------------------------------- rendering */

  /** Paints the conversation, oldest first. */
  function renderMessages() {
    var list = document.getElementById('chatMessages');
    if (!list) {
      return;
    }

    if (messages.length === 0) {
      list.innerHTML = '<p class="empty-note">'
        + Format.escapeHtml('No questions yet. Ask about stock, expiry or reordering — '
          + 'or about running a small café in general.')
        + '</p>';
      return;
    }

    var html = '';
    for (var i = 0; i < messages.length; i++) {
      html += bubbleHtml(messages[i]);
    }
    // Two invisible anchors so the panel can follow the newest message without
    // moving the reader's scroll position anywhere else on the page.
    list.innerHTML = html;
    list.scrollTop = list.scrollHeight;
  }

  /** One message. Both the text and the label are escaped before reaching innerHTML. */
  function bubbleHtml(message) {
    var fromUser = message.role === 'user';
    return '<div class="chat-bubble ' + (fromUser ? 'is-user' : 'is-model') + '">'
      +   '<div class="chat-bubble-label">'
      +     Format.escapeHtml(fromUser ? 'You' : 'Gemini')
      +   '</div>'
      +   '<div class="chat-bubble-text">' + paragraphs(message.text) + '</div>'
      + '</div>';
  }

  /**
   * Escaped paragraphs, keeping the model's blank-line breaks.
   *
   * Every line goes through escapeHtml, so a reply containing markup renders as
   * text rather than as elements.
   */
  function paragraphs(text) {
    var pieces = String(text).split(/\n{2,}/);
    var html = '';
    for (var i = 0; i < pieces.length; i++) {
      var line = pieces[i].replace(/\n/g, ' ').trim();
      if (line) {
        html += '<p>' + Format.escapeHtml(line) + '</p>';
      }
    }
    return html || '<p></p>';
  }

  /**
   * The context line under the messages.
   *
   * These three fields are facts about the request Java sent: whether the
   * inventory context was non-empty, how many items it covered, and which date
   * the figures were for. The wording says "was available" and never claims the
   * model relied on it, because nothing in the response can show that.
   */
  function setContextNote(data) {
    var note = document.getElementById('chatContext');
    if (!note) {
      return;
    }
    if (data.contextProvided !== true) {
      note.hidden = false;
      note.innerHTML = Format.escapeHtml(
        'No inventory context was available for this reply, so it contains no figures '
        + 'from your records.');
      return;
    }
    var items = typeof data.contextItems === 'number' ? data.contextItems : 0;
    var asOf = data.contextAsOf ? String(data.contextAsOf) : '';
    var text = 'Inventory context was available for this reply: '
      + items + (items === 1 ? ' item' : ' items')
      + (asOf ? ', figures as of ' + asOf : '') + '.';
    note.hidden = false;
    note.innerHTML = Format.escapeHtml(text);
  }

  /** The notice above the input: Java's message, or this file's own failure text. */
  function setNotice(message) {
    var note = document.getElementById('chatNotice');
    if (!note) {
      return;
    }
    if (!message) {
      note.hidden = true;
      note.innerHTML = '';
      return;
    }
    note.hidden = false;
    note.innerHTML = Format.escapeHtml(message);
  }

  /** Disables the input and shows the sending state while a request is open. */
  function showSending(on) {
    var button = document.getElementById('chatSend');
    var input = document.getElementById('chatInput');
    if (button) {
      button.disabled = on;
      button.textContent = on ? 'Asking…' : 'Ask Gemini';
    }
    if (input) {
      input.disabled = on;
    }
    var status = document.getElementById('chatStatus');
    if (status) {
      status.textContent = on ? 'Waiting for Gemini…' : '';
    }
  }

  /** The counter under the input, so the limit is visible before it is hit. */
  function updateCounter() {
    var input = document.getElementById('chatInput');
    var counter = document.getElementById('chatCounter');
    if (!input || !counter) {
      return;
    }
    var used = input.value.length;
    counter.textContent = used + ' / ' + MAX_CHARS;
    counter.className = used > MAX_CHARS ? 'chat-counter is-over' : 'chat-counter';
  }

  /** The note under the panel title saying where history is kept. */
  function renderStorageNote() {
    var note = document.getElementById('chatStorageNote');
    if (!note) {
      return;
    }
    note.textContent = storageState === 'session'
      ? 'This conversation is kept in this browser tab only. Closing the tab clears it.'
      : 'This conversation is kept in memory only for this page — browser storage is '
        + 'unavailable, so a reload will clear it.';
  }

  /** The Java message for a failure, or a plain fallback. */
  function describeError(error, fallback) {
    return (error && error.describe) ? error.describe() : fallback;
  }

  /* ------------------------------------------------------------------ panel */

  /** Opens the panel, restoring history the first time it is used. */
  function open() {
    var panel = document.getElementById('chatPanel');
    var scrim = document.getElementById('chatScrim');
    if (!panel) {
      return;
    }
    if (panel.hidden) {
      panel.hidden = false;
    }
    if (scrim) {
      scrim.hidden = false;
    }
    renderStorageNote();
    renderMessages();
    var input = document.getElementById('chatInput');
    if (input) {
      input.focus();
    }
  }

  /** Closes the panel. History stays, so reopening the panel restores it. */
  function close() {
    var panel = document.getElementById('chatPanel');
    var scrim = document.getElementById('chatScrim');
    if (panel) {
      panel.hidden = true;
    }
    if (scrim) {
      scrim.hidden = true;
    }
    var opener = document.getElementById('askGeminiBtn');
    if (opener && typeof opener.focus === 'function') {
      opener.focus();
    }
  }

  /** True when the panel is showing, so the Escape handler can check cheaply. */
  function isOpen() {
    var panel = document.getElementById('chatPanel');
    return Boolean(panel) && !panel.hidden;
  }

  /**
   * Wires the panel. Called once from app.js at boot.
   *
   * Everything here is listener wiring and history restoration; nothing is
   * fetched until the person asks something, so opening the dashboard does not
   * cost an AI request.
   */
  function init(apiClient) {
    api = apiClient;
    messages = loadHistory();

    var opener = document.getElementById('askGeminiBtn');
    if (opener) {
      opener.addEventListener('click', open);
    }

    var closeButton = document.getElementById('chatClose');
    if (closeButton) {
      closeButton.addEventListener('click', close);
    }

    var scrim = document.getElementById('chatScrim');
    if (scrim) {
      scrim.addEventListener('click', close);
    }

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && isOpen()) {
        event.preventDefault();
        close();
      }
    });

    var form = document.getElementById('chatForm');
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var input = document.getElementById('chatInput');
        if (!input) {
          return;
        }
        var text = input.value;
        if (!text.trim()) {
          return;
        }
        input.value = '';
        updateCounter();
        send(text);
      });
    }

    var input = document.getElementById('chatInput');
    if (input) {
      input.addEventListener('input', updateCounter);
      // Enter sends, Shift+Enter is a newline. A textarea is used rather than
      // an input, so a longer question is comfortable to write.
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          if (form) {
            form.dispatchEvent(new Event('submit', { cancelable: true }));
          }
        }
      });
      updateCounter();
    }

    var clear = document.getElementById('chatClear');
    if (clear) {
      clear.addEventListener('click', function () {
        messages = [];
        saveHistory();
        setNotice('');
        var context = document.getElementById('chatContext');
        if (context) {
          context.hidden = true;
          context.innerHTML = '';
        }
        renderMessages();
      });
    }

    renderStorageNote();
    renderMessages();
  }

  global.StockPulseChat = {
    init: init,
    open: open,
    close: close,
    isOpen: isOpen,
    /** Exposed for the check page: the array the panel is rendering. */
    messages: function () {
      return messages;
    },
    MAX_TURNS: MAX_TURNS,
    MAX_CHARS: MAX_CHARS
  };
}(window));
