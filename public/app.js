(function () {
  const $ = (id) => document.getElementById(id);
  const isNativeApp = Boolean(
    window.Capacitor &&
    typeof window.Capacitor.isNativePlatform === 'function' &&
    window.Capacitor.isNativePlatform()
  );
  const API_BASE_KEY = 'khata-api-base';
  const roleForms = {
    agent: 'agent-login-form',
    collector: 'collector-login-form',
    subscriber: 'subscriber-login-form'
  };
  let apiBase = isNativeApp ? (localStorage.getItem(API_BASE_KEY) || '') : '';
  let currentRole = '';
  let dashboardTimer = null;
  let agentData = null;
  let subscriberData = null;
  let isLoading = false;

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

  function formatStatus(status) {
    return status === 'PaymentReported' ? 'Payment reported · awaiting verification' : status;
  }

  function getStatusClass(status) {
    if (status === 'Submitted') return 'badge badge-submitted';
    if (status === 'Voided') return 'badge badge-voided';
    return 'badge badge-collected';
  }

  function clearDashboardTimer() {
    if (dashboardTimer) window.clearInterval(dashboardTimer);
    dashboardTimer = null;
  }

  function hideWorkspaces() {
    $('login-view').hidden = true;
    $('server-setup-view').hidden = true;
    $('agent-view').hidden = true;
    $('collector-view').hidden = true;
    $('subscriber-view').hidden = true;
  }

  function showLogin(message, role = 'subscriber') {
    clearDashboardTimer();
    currentRole = '';
    hideWorkspaces();
    $('login-view').hidden = false;
    $('account-actions').hidden = true;
    $('server-settings-button').hidden = !isNativeApp || !apiBase;
    setLoginMode(role);
    if (message) showMessage('login-message', message);
    else clearMessage('login-message');
  }

  function showServerSetup(message) {
    clearDashboardTimer();
    currentRole = '';
    hideWorkspaces();
    $('server-setup-view').hidden = false;
    $('account-actions').hidden = true;
    $('server-settings-button').hidden = true;
    $('server-address').value = apiBase;
    if (message) showMessage('server-setup-message', message);
    else clearMessage('server-setup-message');
  }

  function showAgent() {
    clearDashboardTimer();
    currentRole = 'agent';
    hideWorkspaces();
    $('agent-view').hidden = false;
    $('account-actions').hidden = false;
    $('server-settings-button').hidden = true;
    $('account-label').textContent = 'Agent';
    dashboardTimer = window.setInterval(() => {
      if (currentRole === 'agent' && !document.hidden) loadAgentDashboard();
    }, 60000);
    loadAgentDashboard();
  }

  function showCollector() {
    clearDashboardTimer();
    currentRole = 'collector';
    hideWorkspaces();
    $('collector-view').hidden = false;
    $('account-actions').hidden = false;
    $('server-settings-button').hidden = true;
    dashboardTimer = window.setInterval(() => {
      if (currentRole === 'collector' && !document.hidden) loadCollectorDashboard();
    }, 30000);
    loadCollectorDashboard();
  }

  function showSubscriber() {
    clearDashboardTimer();
    currentRole = 'subscriber';
    hideWorkspaces();
    $('subscriber-view').hidden = false;
    $('account-actions').hidden = false;
    $('server-settings-button').hidden = true;
    dashboardTimer = window.setInterval(() => {
      if (currentRole === 'subscriber' && !document.hidden) loadSubscriberLedger();
    }, 30000);
    loadSubscriberLedger();
  }

  async function loadAgentDashboard() {
    clearMessage('agent-error');
    try {
      agentData = await api('/api/admin/dashboard');
      renderAgentDashboard(agentData);
    } catch (error) {
      handleLoadError(error, 'agent-error');
    }
  }

  function collectorOptions(collectors, selectedId = '') {
    return '<option value="">Unassigned</option>' + collectors.map((collector) =>
      `<option value="${escapeHtml(collector.id)}"${collector.id === selectedId ? ' selected' : ''}>${escapeHtml(collector.name)} · ${escapeHtml(collector.code)}</option>`
    ).join('');
  }

  function renderAccountCard(account, collectors) {
    const subscriber = account.role === 'subscriber';
    const assignment = subscriber
      ? `<label class="field"><span>Assigned collector</span><select name="collectorId">${collectorOptions(collectors.filter((item) => item.active), account.collectorId)}</select></label>`
      : '';
    const investmentType = subscriber
      ? `<label class="field"><span>Investment type</span><input name="investmentType" maxlength="80" value="${escapeHtml(account.investmentType)}" required></label>`
      : '';
    return `<article class="account-card">
      <div class="account-card-heading"><strong>${escapeHtml(account.name)}</strong><span class="${account.active ? 'badge badge-submitted' : 'badge badge-voided'}">${account.active ? 'Active' : 'Inactive'}</span></div>
      <small>${subscriber ? 'Subscriber' : 'Collector'} · ${escapeHtml(account.code)}</small>
      <form class="account-edit-form form" data-account-id="${escapeHtml(account.id)}" data-role="${account.role}">
        <label class="field"><span>Name</span><input name="name" maxlength="100" value="${escapeHtml(account.name)}" required></label>
        <label class="field"><span>Code</span><input name="code" maxlength="24" value="${escapeHtml(account.code)}" required></label>
        ${investmentType}
        ${assignment}
        <label class="field"><span>Reset PIN <em>optional</em></span><input name="pin" type="password" inputmode="numeric" minlength="6" maxlength="12" autocomplete="new-password"></label>
        <label class="active-toggle"><input name="active" type="checkbox"${account.active ? ' checked' : ''}> Active account</label>
        <button class="button button-outline full" type="submit">Save account changes</button>
      </form>
      <div class="account-actions-row">
        <button class="button button-quiet" data-action="change-role" data-account-id="${escapeHtml(account.id)}" data-role="${account.role}" type="button">Make ${subscriber ? 'collector' : 'subscriber'}</button>
        ${account.active ? `<button class="button button-quiet danger-action" data-action="remove-account" data-account-id="${escapeHtml(account.id)}" type="button">Deactivate</button>` : ''}
      </div>
    </article>`;
  }

  function renderAgentDashboard(data) {
    $('summary-subscribers').textContent = String(data.subscribers.filter((item) => item.active).length);
    $('summary-submitted').textContent = formatAmount(data.submittedCents);
    $('summary-pending').textContent = formatAmount(data.awaitingCents);
    $('summary-payment-reports').textContent = formatAmount(data.paymentReportedCents);

    const activeSubscribers = data.subscribers.filter((account) => account.active);
    $('entry-subscriber').innerHTML = '<option value="">Choose subscriber</option>' +
      activeSubscribers.map((account) =>
        `<option value="${escapeHtml(account.id)}">${escapeHtml(account.name)} · ${escapeHtml(account.code)}</option>`
      ).join('');
    $('new-subscriber-collector').innerHTML = collectorOptions(data.collectors.filter((account) => account.active));
    $('edit-entry-subscriber').innerHTML = activeSubscribers.map((account) =>
      `<option value="${escapeHtml(account.id)}">${escapeHtml(account.name)} · ${escapeHtml(account.code)}</option>`
    ).join('');

    $('subscriber-list').innerHTML = data.subscribers.length
      ? data.subscribers.map((account) => renderAccountCard(account, data.collectors)).join('')
      : '<div class="empty-state">No subscriber accounts yet.</div>';
    $('collector-list').innerHTML = data.collectors.length
      ? data.collectors.map((account) => renderAccountCard(account, data.collectors)).join('')
      : '<div class="empty-state">No collectors yet. Create one above.</div>';

    $('agent-entries').innerHTML = data.transactions.length
      ? data.transactions.map((entry) => {
        const statuses = ['Collected', 'Submitted', 'PaymentReported', 'Voided'];
        const options = statuses.map((status) =>
          `<option value="${status}"${entry.status === status ? ' selected' : ''}>${escapeHtml(formatStatus(status))}</option>`
        ).join('');
        const source = entry.source === 'upi' ? 'Subscriber UPI report' :
          entry.source === 'collector' ? 'Collector entry' : 'Agent entry';
        const details = [entry.note, entry.paymentReference ? `UPI ref: ${entry.paymentReference}` : '']
          .filter(Boolean).join(' · ');
        return `<article class="entry-card">
          <div class="entry-person"><strong>${escapeHtml(entry.subscriberName)}</strong><small>${escapeHtml(entry.subscriberCode)} · ${escapeHtml(source)}</small></div>
          <div class="entry-meta">${escapeHtml(entry.date)}${details ? `<small>${escapeHtml(details)}</small>` : ''}</div>
          <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
          <div class="entry-controls">
            <select class="status-select" data-entry-id="${escapeHtml(entry.id)}" aria-label="Update status for ${escapeHtml(entry.subscriberName)}">${options}</select>
            <button class="button button-quiet" data-action="edit-entry" data-entry-id="${escapeHtml(entry.id)}" type="button">Edit</button>
            <button class="button button-quiet danger-action" data-action="remove-entry" data-entry-id="${escapeHtml(entry.id)}" type="button">Remove</button>
          </div>
        </article>`;
      }).join('')
      : '<div class="empty-state">Ledger entries will appear here.</div>';

    document.querySelectorAll('.status-select').forEach((select) => {
      select.addEventListener('change', async () => {
        select.disabled = true;
        try {
          await api(`/api/admin/entries/${encodeURIComponent(select.dataset.entryId)}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ status: select.value })
          });
          await loadAgentDashboard();
        } catch (error) {
          showMessage('agent-error', error.message);
          await loadAgentDashboard();
        }
      });
    });

    document.querySelectorAll('.account-edit-form').forEach((form) => {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const fields = new FormData(form);
        const account = {
          name: fields.get('name'),
          code: fields.get('code'),
          active: fields.get('active') === 'on'
        };
        if (form.dataset.role === 'subscriber') {
          account.investmentType = fields.get('investmentType');
          account.collectorId = fields.get('collectorId') || '';
        }
        if (fields.get('pin')) account.pin = fields.get('pin');
        try {
          await api(`/api/admin/accounts/${encodeURIComponent(form.dataset.accountId)}`, {
            method: 'PATCH',
            body: JSON.stringify(account)
          });
          await loadAgentDashboard();
        } catch (error) {
          showMessage('agent-error', error.message);
        }
      });
    });

    document.querySelectorAll('[data-action="change-role"]').forEach((button) => {
      button.addEventListener('click', async () => {
        const targetRole = button.dataset.role === 'subscriber' ? 'collector' : 'subscriber';
        const body = { role: targetRole };
        if (targetRole === 'subscriber') {
          const investmentType = window.prompt('Investment type for this subscriber:', 'Savings plan');
          if (investmentType === null) return;
          body.investmentType = investmentType;
        }
        if (!window.confirm(`Change this account to ${targetRole}? Existing ledger history will be kept.`)) return;
        try {
          await api(`/api/admin/accounts/${encodeURIComponent(button.dataset.accountId)}/role`, {
            method: 'PATCH',
            body: JSON.stringify(body)
          });
          await loadAgentDashboard();
        } catch (error) {
          showMessage('agent-error', error.message);
        }
      });
    });

    document.querySelectorAll('[data-action="remove-account"]').forEach((button) => {
      button.addEventListener('click', async () => {
        if (!window.confirm('Deactivate this account? Ledger history will be preserved.')) return;
        try {
          await api(`/api/admin/accounts/${encodeURIComponent(button.dataset.accountId)}`, {
            method: 'DELETE',
            body: '{}'
          });
          await loadAgentDashboard();
        } catch (error) {
          showMessage('agent-error', error.message);
        }
      });
    });

    document.querySelectorAll('[data-action="edit-entry"]').forEach((button) => {
      button.addEventListener('click', () => openEntryEditor(button.dataset.entryId));
    });
    document.querySelectorAll('[data-action="remove-entry"]').forEach((button) => {
      button.addEventListener('click', async () => {
        if (!window.confirm('Remove this entry from active ledgers? It will be archived.')) return;
        try {
          await api(`/api/admin/entries/${encodeURIComponent(button.dataset.entryId)}`, {
            method: 'DELETE',
            body: '{}'
          });
          await loadAgentDashboard();
        } catch (error) {
          showMessage('agent-error', error.message);
        }
      });
    });
  }

  function openEntryEditor(entryId) {
    const entry = agentData.transactions.find((item) => item.id === entryId);
    if (!entry) return;
    $('edit-entry-id').value = entry.id;
    $('edit-entry-subscriber').value = entry.subscriberId;
    $('edit-entry-amount').value = (entry.amountCents / 100).toFixed(2);
    $('edit-entry-date').value = entry.date;
    $('edit-entry-status').value = entry.status;
    $('edit-entry-note').value = entry.note || '';
    $('edit-entry-reference').value = entry.paymentReference || '';
    $('edit-entry-dialog').showModal();
  }

  async function loadCollectorDashboard() {
    clearMessage('collector-error');
    try {
      const data = await api('/api/collector/dashboard');
      renderCollectorDashboard(data);
    } catch (error) {
      handleLoadError(error, 'collector-error');
    }
  }

  function renderCollectorDashboard(data) {
    $('collector-greeting').textContent = data.collector
      ? `Collection list · ${data.collector.name}`
      : 'Your collection list';
    const today = new Date();
    const todayValue = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    $('collector-subscribers').innerHTML = data.subscribers.length
      ? data.subscribers.map((subscriber) => `
        <article class="collector-subscriber-card">
          <div class="collector-subscriber-heading"><strong>${escapeHtml(subscriber.name)}</strong><small>${escapeHtml(subscriber.code)} · ${escapeHtml(subscriber.investmentType)}</small></div>
          <form class="collector-entry-form form" data-subscriber-id="${escapeHtml(subscriber.id)}">
            <div class="form-row">
              <label class="field"><span>Amount collected</span><input name="amount" type="number" min="0.01" max="9999999999.99" step="0.01" inputmode="decimal" required></label>
              <label class="field"><span>Date</span><input name="date" type="date" value="${todayValue}" required></label>
            </div>
            <label class="field"><span>Status set once</span><select name="status"><option value="Collected">Collected</option></select></label>
            <label class="field"><span>Note <em>optional</em></span><input name="note" maxlength="200"></label>
            <button class="button button-primary full" type="submit">Save collection</button>
          </form>
        </article>
      `).join('')
      : '<div class="empty-state">The agent has not assigned subscribers to your collection list.</div>';

    $('collector-entries').innerHTML = data.transactions.length
      ? data.transactions.map((entry) => `
        <article class="entry-card">
          <div class="entry-person"><strong>${escapeHtml(entry.subscriberName)}</strong><small>Collected</small></div>
          <div class="entry-meta">${escapeHtml(entry.date)}${entry.note ? `<small>${escapeHtml(entry.note)}</small>` : ''}</div>
          <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
          <div class="entry-status"><span class="${getStatusClass(entry.status)}">${escapeHtml(formatStatus(entry.status))}</span></div>
        </article>
      `).join('')
      : '<div class="empty-state">You have not recorded any collections yet.</div>';

    document.querySelectorAll('.collector-entry-form').forEach((form) => {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const button = form.querySelector('button[type="submit"]');
        const fields = new FormData(form);
        button.disabled = true;
        try {
          await api('/api/collector/entries', {
            method: 'POST',
            body: JSON.stringify({
              subscriberId: form.dataset.subscriberId,
              amount: fields.get('amount'),
              date: fields.get('date'),
              status: fields.get('status'),
              note: fields.get('note'),
              requestId: createRequestId()
            })
          });
          showMessage('collector-message', 'Collection saved. Ask the agent to correct it if needed.', 'success');
          await loadCollectorDashboard();
        } catch (error) {
          showMessage('collector-error', error.message);
        } finally {
          button.disabled = false;
        }
      });
    });
  }

  async function loadSubscriberLedger() {
    if (isLoading || currentRole !== 'subscriber') return;
    isLoading = true;
    clearMessage('subscriber-error');
    try {
      subscriberData = await api('/api/me');
      renderSubscriberLedger(subscriberData);
      const paymentConfig = await api('/api/me/payment-qr');
      renderPaymentConfig(paymentConfig);
    } catch (error) {
      handleLoadError(error, 'subscriber-error');
    } finally {
      isLoading = false;
    }
  }

  function renderPaymentConfig(config) {
    $('upi-payment-panel').hidden = false;
    $('upi-configured-view').hidden = !config.available;
    $('upi-not-configured').hidden = config.available;
    if (config.available) {
      $('upi-qr-image').src = config.qrDataUrl;
      $('upi-payee-name').textContent = config.payeeName;
    }
  }

  function parseFilterAmount(value) {
    const amount = String(value || '').trim();
    if (!amount) return null;
    if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(amount)) return NaN;
    const [whole, fraction = ''] = amount.split('.');
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  }

  function renderSubscriberLedger(data) {
    const subscriber = data.subscriber;
    $('account-label').textContent = subscriber.code;
    $('subscriber-greeting').textContent = `Hello, ${subscriber.name}`;
    $('subscriber-balance').textContent = formatAmount(data.balanceCents);
    $('subscriber-plan').textContent = subscriber.investmentType;
    $('subscriber-code-display').textContent = `Account ${subscriber.code}`;

    const minimum = parseFilterAmount($('subscriber-amount-min').value);
    const maximum = parseFilterAmount($('subscriber-amount-max').value);
    const dateFrom = $('subscriber-date-from').value;
    const dateTo = $('subscriber-date-to').value;
    if (Number.isNaN(minimum) || Number.isNaN(maximum) ||
        (minimum != null && maximum != null && minimum > maximum)) {
      showMessage('subscriber-filter-message', 'Enter a valid amount range.');
      return;
    }
    if (dateFrom && dateTo && dateFrom > dateTo) {
      showMessage('subscriber-filter-message', 'The start date must be on or before the end date.');
      return;
    }
    clearMessage('subscriber-filter-message');
    const status = $('subscriber-status-filter').value;
    const entries = data.entries.filter((entry) =>
      (minimum == null || entry.amountCents >= minimum) &&
      (maximum == null || entry.amountCents <= maximum) &&
      (!dateFrom || entry.date >= dateFrom) &&
      (!dateTo || entry.date <= dateTo) &&
      (!status || entry.status === status)
    );
    const sort = $('subscriber-sort').value;
    entries.sort((left, right) => {
      if (sort === 'date-asc') return left.date.localeCompare(right.date);
      if (sort === 'amount-desc') return right.amountCents - left.amountCents;
      if (sort === 'amount-asc') return left.amountCents - right.amountCents;
      return right.date.localeCompare(left.date);
    });
    $('subscriber-entries').innerHTML = entries.length
      ? entries.map((entry) => {
        const details = [entry.note, entry.paymentReference ? `UPI ref: ${entry.paymentReference}` : '']
          .filter(Boolean).join(' · ');
        return `<article class="entry-card subscriber-entry-card">
          <div class="entry-person"><strong>${escapeHtml(entry.date)}</strong>${details ? `<small>${escapeHtml(details)}</small>` : ''}</div>
          <div class="entry-meta"><span class="${getStatusClass(entry.status)}">${escapeHtml(formatStatus(entry.status))}</span></div>
          <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
        </article>`;
      }).join('')
      : '<div class="empty-state">No entries match your filters.</div>';
  }

  function handleLoadError(error, messageId) {
    if (/sign in|session expired|inactive/i.test(error.message)) {
      const previousRole = currentRole || 'subscriber';
      if (isNativeApp) sessionStorage.removeItem('khata-session-token');
      showLogin('Your session expired. Please sign in again.', previousRole);
      return;
    }
    showMessage(messageId, error.message);
  }

  function setLoginMode(role) {
    const selectedRole = roleForms[role] ? role : 'subscriber';
    Object.keys(roleForms).forEach((item) => {
      const selected = item === selectedRole;
      $(`${item}-tab`).classList.toggle('selected', selected);
      $(`${item}-tab`).setAttribute('aria-selected', String(selected));
      $(roleForms[item]).hidden = !selected;
    });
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
        : {
          role,
          code: $(`${role}-login-code`).value,
          pin: $(`${role}-login-pin`).value
        };
      if (isNativeApp) body.client = 'android';
      button.disabled = true;
      try {
        const result = await api('/api/login', { method: 'POST', body: JSON.stringify(body) });
        $('login-password').value = '';
        $('collector-login-pin').value = '';
        $('subscriber-login-pin').value = '';
        if (isNativeApp && result.sessionToken) sessionStorage.setItem('khata-session-token', result.sessionToken);
        if (result.role === 'agent') showAgent();
        else if (result.role === 'collector') showCollector();
        else showSubscriber();
      } catch (error) {
        showMessage('login-message', error.message);
      } finally {
        button.disabled = false;
      }
    });
  }

  function createRequestId() {
    return window.crypto && window.crypto.randomUUID
      ? window.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  $('agent-tab').addEventListener('click', () => setLoginMode('agent'));
  $('collector-tab').addEventListener('click', () => setLoginMode('collector'));
  $('subscriber-tab').addEventListener('click', () => setLoginMode('subscriber'));
  attachLogin('agent-login-form', 'agent');
  attachLogin('collector-login-form', 'collector');
  attachLogin('subscriber-login-form', 'subscriber');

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
          pin: $('new-pin').value,
          collectorId: $('new-subscriber-collector').value
        })
      });
      form.reset();
      showMessage('subscriber-message', 'Subscriber account created.', 'success');
      await loadAgentDashboard();
    } catch (error) {
      showMessage('subscriber-message', error.message);
    } finally {
      button.disabled = false;
    }
  });

  $('collector-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearMessage('collector-create-message');
    const form = event.currentTarget;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/admin/collectors', {
        method: 'POST',
        body: JSON.stringify({
          name: $('new-collector-name').value,
          code: $('new-collector-code').value,
          pin: $('new-collector-pin').value
        })
      });
      form.reset();
      showMessage('collector-create-message', 'Collector account created.', 'success');
      await loadAgentDashboard();
    } catch (error) {
      showMessage('collector-create-message', error.message);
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
    try {
      await api('/api/admin/entries', {
        method: 'POST',
        body: JSON.stringify({
          subscriberId: $('entry-subscriber').value,
          amount: $('entry-amount').value,
          date: $('entry-date').value,
          status: $('entry-status').value,
          note: $('entry-note').value,
          requestId: createRequestId()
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

  $('edit-entry-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/entries/${encodeURIComponent($('edit-entry-id').value)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          subscriberId: $('edit-entry-subscriber').value,
          amount: $('edit-entry-amount').value,
          date: $('edit-entry-date').value,
          status: $('edit-entry-status').value,
          note: $('edit-entry-note').value,
          paymentReference: $('edit-entry-reference').value
        })
      });
      $('edit-entry-dialog').close();
      await loadAgentDashboard();
    } catch (error) {
      showMessage('agent-error', error.message);
    } finally {
      button.disabled = false;
    }
  });

  $('cancel-edit-entry').addEventListener('click', () => $('edit-entry-dialog').close());
  $('refresh-agent').addEventListener('click', loadAgentDashboard);
  $('refresh-collector').addEventListener('click', loadCollectorDashboard);
  $('refresh-subscriber').addEventListener('click', loadSubscriberLedger);

  ['subscriber-date-from', 'subscriber-date-to', 'subscriber-amount-min',
    'subscriber-amount-max', 'subscriber-status-filter', 'subscriber-sort']
    .forEach((id) => $(id).addEventListener('input', () => {
      if (subscriberData) renderSubscriberLedger(subscriberData);
    }));
  $('clear-subscriber-filters').addEventListener('click', () => {
    ['subscriber-date-from', 'subscriber-date-to', 'subscriber-amount-min',
      'subscriber-amount-max'].forEach((id) => { $(id).value = ''; });
    $('subscriber-status-filter').value = '';
    $('subscriber-sort').value = 'date-desc';
    if (subscriberData) renderSubscriberLedger(subscriberData);
  });

  $('payment-report-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearMessage('payment-report-message');
    const button = event.currentTarget.querySelector('button[type="submit"]');
    const paymentReference = $('payment-report-reference').value.trim();
    button.disabled = true;
    try {
      await api('/api/me/payment-reports', {
        method: 'POST',
        body: JSON.stringify({
          amount: $('payment-report-amount').value,
          date: $('payment-report-date').value,
          paymentReference,
          requestId: createRequestId()
        })
      });
      event.currentTarget.reset();
      $('payment-report-date').value = localDateValue();
      showMessage('payment-report-message', 'Payment reported. It will count as submitted after agent verification.', 'success');
      await loadSubscriberLedger();
    } catch (error) {
      showMessage('payment-report-message', error.message);
    } finally {
      button.disabled = false;
    }
  });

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
      const session = await api('/api/session');
      if (session.role === 'agent') showAgent();
      else if (session.role === 'collector') showCollector();
      else if (session.role === 'subscriber') showSubscriber();
      else showLogin('', 'subscriber');
    } catch (error) {
      showMessage('server-setup-message', error.message || 'Could not connect to that server.');
    } finally {
      button.disabled = false;
    }
  });

  $('logout-button').addEventListener('click', async () => {
    const previousRole = currentRole;
    try {
      await api('/api/logout', { method: 'POST', body: '{}' });
      if (isNativeApp) sessionStorage.removeItem('khata-session-token');
      showLogin('', previousRole === 'agent' ? 'agent' : 'subscriber');
    } catch (error) {
      if (/session expired|please sign in/i.test(error.message)) {
        if (isNativeApp) sessionStorage.removeItem('khata-session-token');
        return showLogin('Your session expired. Please sign in again.', previousRole);
      }
      showMessage(previousRole === 'agent' ? 'agent-error' :
        previousRole === 'collector' ? 'collector-error' : 'subscriber-error',
      `Could not sign out: ${error.message}`);
    }
  });

  function localDateValue() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (currentRole === 'agent') loadAgentDashboard();
    else if (currentRole === 'collector') loadCollectorDashboard();
    else if (currentRole === 'subscriber') loadSubscriberLedger();
  });

  $('entry-date').value = localDateValue();
  $('payment-report-date').value = localDateValue();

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
      else if (session.role === 'collector') showCollector();
      else if (session.role === 'subscriber') showSubscriber();
      else showLogin('', 'subscriber');
    }).catch(() => showLogin('', 'subscriber'));
  }
})();
