(function () {
  const $ = (id) => document.getElementById(id);
  const isNativeApp = Boolean(
    window.Capacitor &&
    typeof window.Capacitor.isNativePlatform === 'function' &&
    window.Capacitor.isNativePlatform()
  );
  const API_BASE_KEY = 'khata-api-base';
  let apiBase = isNativeApp ? (localStorage.getItem(API_BASE_KEY) || '') : '';
  let currentRole = '';
  let dashboardTimer = null;
  let isLoadingSubscriber = false;

  function apiUrl(path) {
    return apiBase ? `${apiBase}${path}` : path;
  }

  async function api(url, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    const sessionToken = isNativeApp ? sessionStorage.getItem('khata-session-token') : '';
    if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
    const response = await fetch(apiUrl(url), {
      credentials: isNativeApp ? 'omit' : 'same-origin',
      ...options,
      headers,
      redirect: 'error'
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Something went wrong. Please try again.');
    return result;
  }

  function showMessage(id, text, kind = 'error') {
    const node = $(id);
    node.textContent = text;
    node.className = `message ${kind}`;
    node.hidden = false;
  }

  function clearMessage(id) {
    const node = $(id);
    node.textContent = '';
    node.hidden = true;
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    })[char]);
  }

  function formatAmount(cents) {
    return (Number(cents || 0) / 100).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  }

  function getStatusClass(status) {
    if (status === 'Submitted') return 'badge badge-submitted';
    if (status === 'Voided') return 'badge badge-voided';
    return 'badge badge-collected';
  }

  function showLogin(message) {
    if (dashboardTimer) window.clearInterval(dashboardTimer);
    dashboardTimer = null;
    currentRole = '';
    $('login-view').hidden = false;
    $('server-setup-view').hidden = true;
    $('agent-view').hidden = true;
    $('subscriber-view').hidden = true;
    $('account-actions').hidden = true;
    $('server-settings-button').hidden = !isNativeApp || !apiBase;
    if (message) showMessage('login-message', message);
  }

  function showServerSetup(message) {
    currentRole = '';
    $('login-view').hidden = true;
    $('server-setup-view').hidden = false;
    $('agent-view').hidden = true;
    $('subscriber-view').hidden = true;
    $('account-actions').hidden = true;
    $('server-settings-button').hidden = true;
    $('server-address').value = apiBase;
    if (message) showMessage('server-setup-message', message);
  }

  function showAgent() {
    currentRole = 'agent';
    $('login-view').hidden = true;
    $('server-setup-view').hidden = true;
    $('agent-view').hidden = false;
    $('subscriber-view').hidden = true;
    $('account-actions').hidden = false;
    $('server-settings-button').hidden = true;
    $('account-label').textContent = 'Agent';
    if (dashboardTimer) window.clearInterval(dashboardTimer);
    dashboardTimer = window.setInterval(() => {
      if (currentRole === 'agent' && !document.hidden) loadAgentDashboard();
    }, 60000);
    loadAgentDashboard();
  }

  function showSubscriber() {
    currentRole = 'subscriber';
    $('login-view').hidden = true;
    $('server-setup-view').hidden = true;
    $('agent-view').hidden = true;
    $('subscriber-view').hidden = false;
    $('account-actions').hidden = false;
    $('server-settings-button').hidden = true;
    if (dashboardTimer) window.clearInterval(dashboardTimer);
    dashboardTimer = window.setInterval(() => {
      if (currentRole === 'subscriber' && !document.hidden) loadSubscriberLedger();
    }, 30000);
    loadSubscriberLedger();
  }

  async function loadAgentDashboard() {
    clearMessage('agent-error');
    try {
      const data = await api('/api/admin/dashboard');
      renderAgentDashboard(data);
    } catch (error) {
      handleLoadError(error, 'agent-error');
    }
  }

  function renderAgentDashboard(data) {
    $('summary-subscribers').textContent = String(data.subscribers.filter((item) => item.active).length);
    $('summary-submitted').textContent = formatAmount(data.submittedCents);
    $('summary-pending').textContent = formatAmount(data.awaitingCents);

    const activeSubscribers = data.subscribers.filter((subscriber) => subscriber.active);
    $('entry-subscriber').innerHTML = '<option value="">Choose account</option>' +
      activeSubscribers.map((subscriber) =>
        `<option value="${escapeHtml(subscriber.id)}">${escapeHtml(subscriber.name)} · ${escapeHtml(subscriber.code)}</option>`
      ).join('');

    $('subscriber-list').innerHTML = data.subscribers.length
      ? data.subscribers.map((subscriber) => {
        const initial = subscriber.name.trim().charAt(0).toUpperCase() || '?';
        return `<article class="subscriber-card">
          <span class="subscriber-avatar" aria-hidden="true">${escapeHtml(initial)}</span>
          <span><strong>${escapeHtml(subscriber.name)}</strong><small>${escapeHtml(subscriber.code)} · ${escapeHtml(subscriber.investmentType)}</small></span>
        </article>`;
      }).join('')
      : '<div class="empty-state">No subscriber accounts yet. Add the first one above.</div>';

    $('agent-entries').innerHTML = data.transactions.length
      ? data.transactions.map((entry) => {
        const options = ['Collected', 'Submitted', 'Voided'].map((status) =>
          `<option value="${status}"${entry.status === status ? ' selected' : ''}>${status}</option>`
        ).join('');
        return `<article class="entry-card">
          <div class="entry-person"><strong>${escapeHtml(entry.subscriberName)}</strong><small>${escapeHtml(entry.subscriberCode)}</small></div>
          <div class="entry-meta">${escapeHtml(entry.date)}${entry.note ? `<small>${escapeHtml(entry.note)}</small>` : ''}</div>
          <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
          <div class="entry-status"><select class="status-select" data-entry-id="${escapeHtml(entry.id)}" aria-label="Update status for ${escapeHtml(entry.subscriberName)}">${options}</select></div>
        </article>`;
      }).join('')
      : '<div class="empty-state">Your contribution records will appear here.</div>';

    document.querySelectorAll('.status-select').forEach((select) => {
      select.addEventListener('change', async () => {
        const status = select.value;
        if (status === 'Voided' && !window.confirm('Void this contribution? It will no longer count toward the subscriber’s balance.')) {
          loadAgentDashboard();
          return;
        }
        select.disabled = true;
        try {
          await api(`/api/admin/entries/${encodeURIComponent(select.dataset.entryId)}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ status })
          });
          await loadAgentDashboard();
        } catch (error) {
          select.disabled = false;
          showMessage('agent-error', error.message);
          loadAgentDashboard();
        }
      });
    });
  }

  async function loadSubscriberLedger() {
    if (isLoadingSubscriber || currentRole !== 'subscriber') return;
    isLoadingSubscriber = true;
    clearMessage('subscriber-error');
    try {
      const data = await api('/api/me');
      if (data.role !== 'subscriber' || !data.subscriber) {
        showLogin('Please sign in with a subscriber account.');
        return;
      }
      renderSubscriberLedger(data);
    } catch (error) {
      handleLoadError(error, 'subscriber-error');
    } finally {
      isLoadingSubscriber = false;
    }
  }

  function renderSubscriberLedger(data) {
    const subscriber = data.subscriber;
    $('account-label').textContent = subscriber.code;
    $('subscriber-greeting').textContent = `Hello, ${subscriber.name}`;
    $('subscriber-balance').textContent = formatAmount(data.balanceCents);
    $('subscriber-plan').textContent = subscriber.investmentType;
    $('subscriber-code-display').textContent = `Account ${subscriber.code}`;

    $('subscriber-entries').innerHTML = data.entries.length
      ? data.entries.map((entry) =>
        `<article class="entry-card">
          <div class="entry-person"><strong>${escapeHtml(entry.date)}</strong><small>${escapeHtml(entry.note || 'Contribution')}</small></div>
          <div class="entry-meta"><span class="${getStatusClass(entry.status)}">${escapeHtml(entry.status)}</span></div>
          <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
        </article>`
      ).join('')
      : '<div class="empty-state">There are no contribution records yet. Check back after the agent updates your ledger.</div>';
  }

  function handleLoadError(error, messageId) {
    if (/sign in|session expired|inactive/i.test(error.message)) {
      if (isNativeApp) sessionStorage.removeItem('khata-session-token');
      showLogin('Your session expired. Please sign in again.');
      return;
    }
    showMessage(messageId, error.message);
  }

  function setLoginMode(role) {
    const isAgent = role === 'agent';
    $('agent-tab').classList.toggle('selected', isAgent);
    $('subscriber-tab').classList.toggle('selected', !isAgent);
    $('agent-tab').setAttribute('aria-selected', String(isAgent));
    $('subscriber-tab').setAttribute('aria-selected', String(!isAgent));
    $('agent-login-form').hidden = !isAgent;
    $('subscriber-login-form').hidden = isAgent;
    clearMessage('login-message');
  }

  function attachLogin(formId, role) {
    $(formId).addEventListener('submit', async (event) => {
      event.preventDefault();
      clearMessage('login-message');
      const form = event.currentTarget;
      const button = form.querySelector('button[type="submit"]');
      const body = role === 'agent'
        ? { role, username: $('login-username').value, password: $('login-password').value }
        : { role, code: $('login-code').value, pin: $('login-pin').value };
      if (isNativeApp) body.client = 'android';
      button.disabled = true;
      try {
        const result = await api('/api/login', { method: 'POST', body: JSON.stringify(body) });
        $('login-password').value = '';
        $('login-pin').value = '';
        if (isNativeApp && result.sessionToken) sessionStorage.setItem('khata-session-token', result.sessionToken);
        if (result.role === 'agent') showAgent();
        else showSubscriber();
      } catch (error) {
        showMessage('login-message', error.message);
      } finally {
        button.disabled = false;
      }
    });
  }

  $('subscriber-tab').addEventListener('click', () => setLoginMode('subscriber'));
  $('agent-tab').addEventListener('click', () => setLoginMode('agent'));
  attachLogin('subscriber-login-form', 'subscriber');
  attachLogin('agent-login-form', 'agent');

  $('subscriber-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearMessage('subscriber-message');
    const form = event.currentTarget;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/admin/subscribers', {
        method: 'POST',
        body: JSON.stringify({
          name: $('new-name').value,
          code: $('new-code').value,
          investmentType: $('new-investment').value,
          pin: $('new-pin').value
        })
      });
      form.reset();
      showMessage('subscriber-message', 'Account created. Share its code and PIN privately.', 'success');
      await loadAgentDashboard();
    } catch (error) {
      showMessage('subscriber-message', error.message);
    } finally {
      button.disabled = false;
    }
  });

  $('entry-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearMessage('entry-message');
    const form = event.currentTarget;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    const requestId = window.crypto && window.crypto.randomUUID
      ? window.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      await api('/api/admin/entries', {
        method: 'POST',
        body: JSON.stringify({
          subscriberId: $('entry-subscriber').value,
          amount: $('entry-amount').value,
          date: $('entry-date').value,
          status: $('entry-status').value,
          note: $('entry-note').value,
          requestId
        })
      });
      $('entry-amount').value = '';
      $('entry-note').value = '';
      showMessage('entry-message', 'Contribution saved to the ledger.', 'success');
      await loadAgentDashboard();
    } catch (error) {
      showMessage('entry-message', error.message);
    } finally {
      button.disabled = false;
    }
  });

  $('refresh-agent').addEventListener('click', loadAgentDashboard);
  $('refresh-subscriber').addEventListener('click', loadSubscriberLedger);
  $('server-settings-button').addEventListener('click', () => showServerSetup());
  $('server-setup-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearMessage('server-setup-message');
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const parsed = new URL($('server-address').value.trim());
      if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.search || parsed.hash) {
        throw new Error('Enter the secure HTTPS address of the server, without a path.');
      }
      apiBase = parsed.origin;
      localStorage.setItem(API_BASE_KEY, apiBase);
      sessionStorage.removeItem('khata-session-token');
      await api('/api/session');
      showLogin('Connected. Sign in with your account.');
    } catch (error) {
      showMessage('server-setup-message', error.message || 'Could not connect to that server.');
    } finally {
      button.disabled = false;
    }
  });
  $('logout-button').addEventListener('click', async () => {
    try {
      await api('/api/logout', { method: 'POST', body: '{}' });
      if (isNativeApp) sessionStorage.removeItem('khata-session-token');
      showLogin('');
    } catch (error) {
      if (/session expired|please sign in/i.test(error.message)) {
        if (isNativeApp) sessionStorage.removeItem('khata-session-token');
        return showLogin('Your session expired. Please sign in again.');
      }
      showMessage(currentRole === 'agent' ? 'agent-error' : 'subscriber-error', `Could not sign out: ${error.message}`);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && currentRole === 'subscriber') loadSubscriberLedger();
  });

  const now = new Date();
  $('entry-date').value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.warn('Could not register the app shortcut service worker.', error);
    });
  }

  if (isNativeApp && !apiBase) {
    showServerSetup();
  } else {
    api('/api/session').then((session) => {
      if (session.role === 'agent') showAgent();
      else if (session.role === 'subscriber') showSubscriber();
      else showLogin('');
    }).catch(() => showLogin(''));
  }
})();
