/**
 * DOMA.ng - Messages (messages.html)
 * Renters and agents chat about a listing. Conversations and messages come
 * from Supabase (supabase_chat.sql) and new messages arrive live through
 * Supabase Realtime; Row Level Security means each person only ever sees
 * their own conversations.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const state = { user: null, threads: [], activeId: null, messages: [], search: '' };
  const wide = window.matchMedia('(min-width: 900px)');

  const timeOnly = new Intl.DateTimeFormat('en-NG', { hour: 'numeric', minute: '2-digit' });
  const dayName = new Intl.DateTimeFormat('en-NG', { weekday: 'short' });
  const shortDate = new Intl.DateTimeFormat('en-NG', { day: 'numeric', month: 'short' });
  const longDate = new Intl.DateTimeFormat('en-NG', { weekday: 'long', day: 'numeric', month: 'long' });

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function listTime(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    const now = new Date();
    if (sameDay(date, now)) return timeOnly.format(date);
    if (now - date < 6 * 86400000) return dayName.format(date);
    return shortDate.format(date);
  }

  function dayLabel(date) {
    const now = new Date();
    const yesterday = new Date(now.getTime() - 86400000);
    if (sameDay(date, now)) return 'Today';
    if (sameDay(date, yesterday)) return 'Yesterday';
    return longDate.format(date);
  }

  const iAmRenter = (t) => t.renter_id === state.user.id;
  const otherName = (t) => (iAmRenter(t) ? t.agent_name : t.renter_name) || (iAmRenter(t) ? 'Agent' : 'Renter');
  const initial = (name) => escapeHtml((String(name || '?').trim()[0] || '?').toUpperCase());

  function isUnread(t) {
    if (!t.last_message_at || t.last_sender_id === state.user.id) return false;
    const readAt = iAmRenter(t) ? t.renter_last_read_at : t.agent_last_read_at;
    return new Date(t.last_message_at) > new Date(readAt);
  }

  function sortThreads() {
    state.threads.sort((a, b) => new Date(b.last_message_at || b.created_at) - new Date(a.last_message_at || a.created_at));
  }

  function renderThreads() {
    const list = $('chat-thread-list');
    const query = state.search.trim().toLowerCase();
    const visible = state.threads.filter(t => !query || `${otherName(t)} ${t.listing_title}`.toLowerCase().includes(query));
    if (!visible.length) {
      list.innerHTML = `
        <div class="chat-list-empty">
          <p><strong>${state.threads.length ? 'No conversations match.' : 'No conversations yet.'}</strong></p>
          <p>${state.threads.length ? 'Try another name or listing.' : 'Find a home and tap <b>Chat</b> to talk to its agent.'}</p>
          ${state.threads.length ? '' : '<a href="listings.html" class="btn-primary btn-sm">Browse homes</a>'}
        </div>`;
      return;
    }
    list.innerHTML = visible.map(t => {
      const unread = isUnread(t);
      const mine = t.last_sender_id === state.user.id;
      const preview = t.last_message_preview ? `${mine ? 'You: ' : ''}${t.last_message_preview}` : 'No messages yet — say hello';
      return `
        <button type="button" class="chat-thread-item${t.id === state.activeId ? ' active' : ''}${unread ? ' unread' : ''}" data-thread="${escapeHtml(t.id)}" role="listitem">
          <span class="chat-avatar" aria-hidden="true">${initial(otherName(t))}</span>
          <span class="chat-thread-text">
            <span class="chat-thread-top">
              <span class="chat-thread-name">${escapeHtml(otherName(t))}</span>
              <span class="chat-thread-time">${escapeHtml(listTime(t.last_message_at || t.created_at))}</span>
            </span>
            <span class="chat-thread-listing">${escapeHtml(t.listing_title || 'Listing')}</span>
            <span class="chat-thread-preview">${escapeHtml(preview)}</span>
          </span>
          ${unread ? '<span class="chat-unread-dot" aria-label="Unread"></span>' : ''}
        </button>`;
    }).join('');
  }

  function renderHead(t) {
    const name = otherName(t);
    $('chat-head-avatar').innerHTML = initial(name);
    $('chat-head-name').textContent = name;
    $('chat-head-role').textContent = iAmRenter(t) ? 'Agent' : 'Interested renter';
    const chip = $('chat-head-listing');
    if (t.listing_id) {
      chip.hidden = false;
      chip.href = listingUrl(t.listing_id);
      const image = safeMediaUrl(cardImage(t.listing_image || ''), '');
      chip.innerHTML = `
        ${image ? `<img src="${escapeHtml(image)}" alt="" loading="lazy">` : `<span class="chat-chip-icon">${icon('home')}</span>`}
        <span><span class="chat-chip-title">${escapeHtml(t.listing_title || 'Listing')}</span><span class="chat-chip-price">${escapeHtml(t.listing_price || '')}</span></span>`;
    } else {
      chip.hidden = true;
    }
  }

  function messageHtml(m, previous) {
    const date = new Date(m.created_at);
    const newDay = !previous || !sameDay(new Date(previous.created_at), date);
    const mine = m.sender_id === state.user.id;
    const grouped = previous && !newDay && previous.sender_id === m.sender_id && date - new Date(previous.created_at) < 5 * 60000;
    return `
      ${newDay ? `<div class="chat-day"><span>${escapeHtml(dayLabel(date))}</span></div>` : ''}
      <div class="chat-bubble-row ${mine ? 'mine' : 'theirs'}${grouped ? ' grouped' : ''}" data-message="${escapeHtml(m.id)}">
        <div class="chat-bubble">
          <span class="chat-bubble-text">${escapeHtml(m.body)}</span>
          <span class="chat-bubble-time">${escapeHtml(timeOnly.format(date))}</span>
        </div>
      </div>`;
  }

  function renderMessages() {
    const box = $('chat-messages');
    if (!state.messages.length) {
      box.innerHTML = `<div class="chat-start-hint">${icon('message')}<p>Ask about availability, the total move-in cost or when you can inspect.</p></div>`;
      return;
    }
    box.innerHTML = state.messages.map((m, i) => messageHtml(m, state.messages[i - 1])).join('');
    box.scrollTop = box.scrollHeight;
  }

  function appendToConversation(m) {
    if (state.messages.some(existing => existing.id === m.id)) return;
    const box = $('chat-messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    const previous = state.messages[state.messages.length - 1];
    state.messages.push(m);
    if (state.messages.length === 1) {
      renderMessages();
      return;
    }
    box.insertAdjacentHTML('beforeend', messageHtml(m, previous));
    if (nearBottom || m.sender_id === state.user.id) box.scrollTop = box.scrollHeight;
  }

  // Keeps the conversation list in step with a message (sent, or arrived live).
  function noteMessageOnThread(m) {
    const t = state.threads.find(x => x.id === m.thread_id);
    if (!t) return false;
    t.last_message_at = m.created_at;
    t.last_message_preview = m.body.replace(/\s+/g, ' ').slice(0, 140);
    t.last_sender_id = m.sender_id;
    if (m.sender_id === state.user.id || t.id === state.activeId) {
      const now = new Date().toISOString();
      if (iAmRenter(t)) t.renter_last_read_at = now; else t.agent_last_read_at = now;
    }
    sortThreads();
    renderThreads();
    return true;
  }

  async function markRead(t) {
    if (!isUnread(t)) return;
    const now = new Date().toISOString();
    if (iAmRenter(t)) t.renter_last_read_at = now; else t.agent_last_read_at = now;
    renderThreads();
    try {
      await window.DOMA_CLOUD.markChatRead(t.id);
    } finally {
      refreshChatBadge();
    }
  }

  async function openThread(threadId) {
    const t = state.threads.find(x => x.id === threadId);
    if (!t) return;
    state.activeId = threadId;
    state.messages = [];
    $('chat-app').classList.add('is-open');
    $('chat-empty').hidden = true;
    $('chat-thread-view').hidden = false;
    renderHead(t);
    renderThreads();
    $('chat-messages').innerHTML = '<div class="chat-start-hint"><p>Loading…</p></div>';
    const url = new URL(window.location.href);
    url.searchParams.set('thread', threadId);
    history.replaceState(null, '', url);

    try {
      const messages = await window.DOMA_CLOUD.getChatMessages(threadId);
      if (state.activeId !== threadId) return;
      state.messages = messages;
      renderMessages();
      markRead(t);
    } catch (err) {
      showToast(err.message, 'error');
    }
    if (wide.matches) $('chat-input').focus();
  }

  function closeThread() {
    state.activeId = null;
    $('chat-app').classList.remove('is-open');
    $('chat-thread-view').hidden = true;
    $('chat-empty').hidden = false;
    const url = new URL(window.location.href);
    url.searchParams.delete('thread');
    history.replaceState(null, '', url);
    renderThreads();
  }

  function growInput() {
    const input = $('chat-input');
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  }

  async function sendCurrent() {
    const input = $('chat-input');
    const body = input.value.trim();
    if (!body || !state.activeId) return;
    const sendBtn = $('chat-send');
    sendBtn.disabled = true;
    try {
      const message = await window.DOMA_CLOUD.sendChatMessage(state.activeId, body);
      input.value = '';
      growInput();
      appendToConversation(message);
      noteMessageOnThread(message);
      // Alert the other person's phone (if they turned alerts on); a failure here is not the sender's problem.
      window.DOMA_CLOUD.notifyChatMessage(message.id).catch(() => {});
      nudgeAlertsOnce();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
  }

  async function onLiveMessage(m) {
    if (!m || !m.thread_id) return;
    if (!noteMessageOnThread(m)) {
      // A conversation someone just started with you.
      try {
        const t = await window.DOMA_CLOUD.getChatThread(m.thread_id);
        if (t && !state.threads.some(x => x.id === t.id)) {
          state.threads.push(t);
          sortThreads();
          renderThreads();
        }
      } catch (e) {}
      return;
    }
    if (m.thread_id === state.activeId) {
      appendToConversation(m);
      if (document.visibilityState === 'visible') markRead(state.threads.find(x => x.id === m.thread_id));
    }
  }

  function bindEvents() {
    $('chat-thread-list').addEventListener('click', (e) => {
      const item = e.target.closest('[data-thread]');
      if (item) openThread(item.dataset.thread);
    });
    $('chat-search').addEventListener('input', (e) => {
      state.search = e.target.value;
      renderThreads();
    });
    $('chat-back').addEventListener('click', closeThread);
    $('chat-composer').addEventListener('submit', (e) => {
      e.preventDefault();
      sendCurrent();
    });
    const input = $('chat-input');
    input.addEventListener('input', growInput);
    input.addEventListener('keydown', (e) => {
      // Enter sends on a keyboard; Shift+Enter (and phones' return key) make a new line.
      if (e.key === 'Enter' && !e.shiftKey && wide.matches) {
        e.preventDefault();
        sendCurrent();
      }
    });
    document.addEventListener('visibilitychange', () => {
      const t = state.threads.find(x => x.id === state.activeId);
      if (document.visibilityState === 'visible' && t) markRead(t);
    });
  }

  // ---- Message alerts (Web Push) ----
  const ALERT_LABELS = {
    on: ['Alerts on', 'You get a notification when someone messages you. Tap to turn off.'],
    off: ['Turn on alerts', 'Get a notification on this device when someone messages you.'],
    blocked: ['Alerts blocked', 'Notifications are blocked for this site in your browser settings.'],
    'install-first': ['Get alerts', 'On iPhone, install DOMA to your home screen first, then turn on alerts in the app.'],
  };

  async function renderAlertsButton() {
    const btn = $('chat-alerts-btn');
    const alertState = await chatAlertsState();
    state.alerts = alertState;
    const label = ALERT_LABELS[alertState];
    btn.hidden = !label;
    if (!label) return;
    btn.dataset.state = alertState;
    btn.title = label[1];
    btn.setAttribute('aria-label', label[1]);
    btn.innerHTML = `${icon(alertState === 'on' ? 'check-circle' : 'info')}<span>${escapeHtml(label[0])}</span>`;
  }

  async function onAlertsClick() {
    const btn = $('chat-alerts-btn');
    btn.disabled = true;
    try {
      if (state.alerts === 'off') {
        await turnOnChatAlerts();
        showToast('Alerts are on for this device.');
      } else if (state.alerts === 'on') {
        await turnOffChatAlerts();
        showToast('Alerts are off for this device.', 'info');
      } else if (state.alerts === 'install-first') {
        openInstallHelp();
      } else if (state.alerts === 'blocked') {
        showToast('Allow notifications for this site in your browser settings, then reload.', 'info');
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      renderAlertsButton();
    }
  }

  let nudged = false;
  function nudgeAlertsOnce() {
    if (nudged || state.alerts !== 'off') return;
    nudged = true;
    showToast('Tip: turn on alerts (top of this page) to know when they reply.', 'info');
  }

  function showOnly(id) {
    ['chat-loading', 'chat-gate', 'chat-setup', 'chat-app'].forEach(section => { $(section).hidden = section !== id; });
  }

  async function init() {
    const user = window.DOMA_CLOUD ? await window.DOMA_CLOUD.getCurrentUser() : null;
    if (!user) {
      showOnly('chat-gate');
      return;
    }
    state.user = user;

    try {
      state.threads = await window.DOMA_CLOUD.getChatThreads();
    } catch (err) {
      if (/does not exist|could not find the table|schema cache/i.test(err.message || '')) {
        showOnly('chat-setup');
        return;
      }
      showToast(err.message, 'error');
      state.threads = [];
    }
    sortThreads();

    const wanted = new URLSearchParams(window.location.search).get('thread');
    if (wanted && !state.threads.some(t => t.id === wanted)) {
      try {
        const t = await window.DOMA_CLOUD.getChatThread(wanted);
        if (t) state.threads.unshift(t);
      } catch (e) {}
    }

    showOnly('chat-app');
    bindEvents();
    renderThreads();
    $('chat-alerts-btn').addEventListener('click', onAlertsClick);
    renderAlertsButton();
    window.DOMA_CLOUD.subscribeToChat({
      onMessage: onLiveMessage,
      onThread: (t) => {
        const existing = t && state.threads.find(x => x.id === t.id);
        if (existing) {
          Object.assign(existing, t);
          renderThreads();
        }
      }
    }, 'doma-chat-page');

    if (wanted && state.threads.some(t => t.id === wanted)) openThread(wanted);
    else if (wide.matches && state.threads.length) openThread(state.threads[0].id);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
