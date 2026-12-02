(function () {
  const $ = (id) => document.getElementById(id);
  const isNativeApp = Boolean(
    window.Capacitor &&
    typeof window.Capacitor.isNativePlatform === 'function' &&
    window.Capacitor.isNativePlatform()
  );
  const API_BASE_KEY = 'khata-api-base';
  const SESSION_TOKEN_KEY = 'khata-session-token';
  const LAST_ROLE_KEY = 'khata-last-role';
  const roleForms = {
    agent: 'agent-login-form',
    collector: 'collector-login-form',
    subscriber: 'subscriber-login-form'
  };
  const bundledApiBase = document.querySelector('meta[name="khata-server-url"]').content;
  const savedApiBase = isNativeApp ? localStorage.getItem(API_BASE_KEY) : '';
  let apiBase = isNativeApp ? (savedApiBase || bundledApiBase) : '';
  if (isNativeApp) {
    const previousToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
    if (savedApiBase && previousToken && !localStorage.getItem(sessionStorageKey())) {
      localStorage.setItem(sessionStorageKey(), previousToken);
    }
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
  }
  let currentRole = '';
  let dashboardTimer = null;
  let agentData = null;
  let collectorDashboardVersion = 0;
  let savingCollection = false;
  let activeAccountTab = 'subscribers';
  const activeWorkspaceTabs = { agent: 'workspace', collector: 'workspace' };
  const historyRequestVersions = { agent: 0, collector: 0 };
  const historyEntries = { agent: [], collector: [] };
  let collectorListsRequestVersion = 0;
  let subscriberData = null;
  let subscriberPage = 1;
  const subscriberGroupsPerPage = 10;
  let isLoading = false;

  function apiUrl(path) {
    return apiBase ? `${apiBase}${path}` : path;
  }

  function sessionStorageKey() {
    return `${SESSION_TOKEN_KEY}:${apiBase}`;
  }

  function clearNativeSession() {
    if (isNativeApp) localStorage.removeItem(sessionStorageKey());
  }

  async function api(url, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    const sessionToken = isNativeApp ? localStorage.getItem(sessionStorageKey()) : '';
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

  function formatPaymentMode(mode) {
    if (mode === 'cash') return 'Cash';
    if (mode === 'online') return 'Online';
    return 'Unspecified';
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

  function setWorkspaceTab(role, tab) {
    const selectedTab = role === 'agent' && tab === 'lists'
      ? 'lists'
      : tab === 'history'
      ? 'history'
      : 'workspace';
    activeWorkspaceTabs[role] = selectedTab;
    const showWorkspace = selectedTab === 'workspace';
    const showHistory = selectedTab === 'history';
    $(`${role}-workspace-tab`).classList.toggle('selected', showWorkspace);
    $(`${role}-workspace-tab`).setAttribute('aria-selected', String(showWorkspace));
    $(`${role}-workspace-panel`).hidden = !showWorkspace;
    $(`${role}-history-tab`).classList.toggle('selected', showHistory);
    $(`${role}-history-tab`).setAttribute('aria-selected', String(showHistory));
    $(`${role}-history-panel`).hidden = !showHistory;
    if (role === 'agent') {
      const showLists = selectedTab === 'lists';
      $('agent-lists-tab').classList.toggle('selected', showLists);
      $('agent-lists-tab').setAttribute('aria-selected', String(showLists));
      $('agent-collector-lists-panel').hidden = !showLists;
    }
    if (showHistory) loadHistory(role);
    else if (role === 'agent' && selectedTab === 'lists') loadAgentCollectorLists();
  }

  function hideWorkspaces() {
    $('login-view').hidden = true;
    $('server-setup-view').hidden = true;
    $('agent-view').hidden = true;
    $('collector-view').hidden = true;
    $('subscriber-view').hidden = true;
  }

  function showLogin(message, role = isNativeApp ? localStorage.getItem(LAST_ROLE_KEY) : 'subscriber') {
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

  function showSignedInRole(role) {
    if (isNativeApp) localStorage.setItem(LAST_ROLE_KEY, role);
    if (role === 'agent') showAgent();
    else if (role === 'collector') showCollector();
    else showSubscriber();
  }

  async function restoreSession() {
    const session = await api('/api/session');
    if (session.role) {
      showSignedInRole(session.role);
    } else {
      clearNativeSession();
      showLogin();
    }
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
    setWorkspaceTab('agent', 'workspace');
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
    setWorkspaceTab('collector', 'workspace');
    dashboardTimer = window.setInterval(() => {
      if (currentRole === 'collector' && !document.hidden && !savingCollection && !$('collector-view').contains(document.activeElement) &&
          !$('collector-view').querySelector('details[open], .collector-edit-form')) loadCollectorDashboard();
    }, 30000);
    loadCollectorDashboard();
  }

  function showSubscriber() {
    subscriberPage = 1;
    subscriberData = null;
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
      if (activeWorkspaceTabs.agent === 'history') loadHistory('agent');
      else if (activeWorkspaceTabs.agent === 'lists') loadAgentCollectorLists();
    } catch (error) {
      handleLoadError(error, 'agent-error');
    }
  }

  async function loadAgentCollectorLists() {
    if (currentRole !== 'agent') return;
    const version = ++collectorListsRequestVersion;
    clearMessage('agent-collector-lists-error');
    const date = $('agent-collector-list-date').value;
    const collector = $('agent-collector-list-search').value.trim();
    if (!date) {
      showMessage('agent-collector-lists-error', 'Choose a collection day.');
      return;
    }
    try {
      const filters = new URLSearchParams({ date });
      if (collector) filters.set('collector', collector);
      const data = await api(`/api/admin/posted-collections?${filters}`);
      if (version === collectorListsRequestVersion) {
        renderAgentCollectorLists(data, date, collector);
      }
    } catch (error) {
      if (version === collectorListsRequestVersion) {
        handleLoadError(error, 'agent-collector-lists-error');
      }
    }
  }

  function renderAgentCollectorLists(data, date, collector) {
    $('agent-collector-lists-note').textContent =
      `All collectors total for ${date} · ${formatAmount(data.totalCents)}`;
    $('agent-collector-lists').innerHTML = data.collections.length
      ? data.collections.map((collection) => `
        <article class="collector-day-card">
          <header class="collector-day-heading">
            <span><strong>${escapeHtml(collection.name)}</strong><small>${escapeHtml(collection.code)}</small></span>
            <span><strong>${formatAmount(collection.totalCents)}</strong><small>${collection.entries.length} payments${collection.legacy ? ' · earlier records by payment date' : ''}</small></span>
          </header>
          <div class="collector-day-subscribers">${collection.entries.map((entry) => `
            <div class="collector-day-subscriber">
              <span><strong>${escapeHtml(entry.subscriberName)}</strong><small>${escapeHtml(entry.subscriberCode)}</small></span>
              <span class="collector-day-result"><strong>${formatAmount(entry.amountCents)}</strong><small>Payment date ${escapeHtml(entry.entryDate)}</small><small>Payment mode ${formatPaymentMode(entry.paymentMode)}</small>${entry.note ? `<small>${escapeHtml(entry.note)}</small>` : ''}</span>
            </div>
          `).join('')}</div>
        </article>
      `).join('')
      : `<div class="empty-state">${collector ? 'No matching collectors for this date.' : 'No collections for this day.'}</div>`;
  }

  function renderAccountCard(account) {
    const subscriber = account.role === 'subscriber';
    const investmentType = subscriber
      ? `<label class="field"><span>Investment type</span><input name="investmentType" maxlength="80" value="${escapeHtml(account.investmentType)}" required></label>`
      : '';
    return `<article class="account-card">
      <details class="account-details">
        <summary class="account-card-summary">
          <span class="account-card-title"><strong>${escapeHtml(account.name)}</strong><small>${subscriber ? 'Customer' : 'Collector'} · ${escapeHtml(account.code)}</small></span>
          <span class="${account.active ? 'badge badge-submitted' : 'badge badge-voided'}">${account.active ? 'Active' : 'Inactive'}</span>
        </summary>
        <form class="account-edit-form form" data-account-id="${escapeHtml(account.id)}" data-role="${account.role}">
          <label class="field"><span>Name</span><input name="name" maxlength="100" value="${escapeHtml(account.name)}" required></label>
          <label class="field"><span>Code</span><input name="code" maxlength="24" value="${escapeHtml(account.code)}" required></label>
          <label class="field"><span>Phone number <em>optional</em></span><input name="phoneNumber" type="tel" inputmode="tel" autocomplete="tel" maxlength="24" value="${escapeHtml(account.phoneNumber)}"></label>
          ${investmentType}
          <label class="field"><span>Reset PIN <em>optional</em></span><input name="pin" type="password" inputmode="numeric" minlength="6" maxlength="12" autocomplete="new-password"></label>
          <label class="active-toggle"><input name="active" type="checkbox"${account.active ? ' checked' : ''}> Active account</label>
          <button class="button button-outline full" type="submit">Save account changes</button>
        </form>
        <div class="account-actions-row">
          <button class="button button-quiet" data-action="change-role" data-account-id="${escapeHtml(account.id)}" data-role="${account.role}" type="button">Make ${subscriber ? 'collector' : 'customer'}</button>
          ${account.active ? `<button class="button button-quiet danger-action" data-action="remove-account" data-account-id="${escapeHtml(account.id)}" type="button">Deactivate</button>` : ''}
        </div>
      </details>
    </article>`;
  }

  function setAgentAccountTab(tab) {
    activeAccountTab = tab === 'collectors' ? 'collectors' : 'subscribers';
    const showSubscribers = activeAccountTab === 'subscribers';
    $('agent-subscribers-tab').classList.toggle('selected', showSubscribers);
    $('agent-subscribers-tab').setAttribute('aria-selected', String(showSubscribers));
    $('agent-subscribers-panel').hidden = !showSubscribers;
    $('agent-collectors-tab').classList.toggle('selected', !showSubscribers);
    $('agent-collectors-tab').setAttribute('aria-selected', String(!showSubscribers));
    $('agent-collectors-panel').hidden = showSubscribers;
  }

  function renderAgentLedgerEntry(entry) {
    const statuses = ['Collected', 'Submitted', 'PaymentReported', 'Voided'];
    const options = statuses.map((status) =>
      `<option value="${status}"${entry.status === status ? ' selected' : ''}>${escapeHtml(formatStatus(status))}</option>`
    ).join('');
    const source = entry.source === 'upi' ? 'Customer UPI report' :
      entry.source === 'collector' ? 'Collector entry' : 'Agent entry';
    const details = [`Payment mode ${formatPaymentMode(entry.paymentMode)}`, entry.note, entry.paymentReference ? `UPI ref: ${entry.paymentReference}` : '']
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
  }

  function renderAgentDashboard(data) {
    $('summary-subscribers').textContent = String(data.subscribers.filter((item) => item.active).length);
    $('summary-submitted').textContent = formatAmount(data.submittedCents);
    $('summary-pending').textContent = formatAmount(data.awaitingCents);
    $('summary-payment-reports').textContent = formatAmount(data.paymentReportedCents);

    const activeSubscribers = data.subscribers.filter((account) => account.active);
    $('entry-subscriber').innerHTML = '<option value="">Choose customer</option>' +
      activeSubscribers.map((account) =>
        `<option value="${escapeHtml(account.id)}">${escapeHtml(account.name)} · ${escapeHtml(account.code)}</option>`
      ).join('');
    $('edit-entry-subscriber').innerHTML = activeSubscribers.map((account) =>
      `<option value="${escapeHtml(account.id)}">${escapeHtml(account.name)} · ${escapeHtml(account.code)}</option>`
    ).join('');

    $('subscriber-tab-count').textContent = String(data.subscribers.length);
    $('collector-tab-count').textContent = String(data.collectors.length);
    $('subscriber-list').innerHTML = data.subscribers.length
      ? data.subscribers.map((account) => renderAccountCard(account)).join('')
      : '<div class="empty-state">No customer accounts yet.</div>';
    $('collector-list').innerHTML = data.collectors.length
      ? data.collectors.map((account) => renderAccountCard(account)).join('')
      : '<div class="empty-state">No collectors yet. Create one above.</div>';
    setAgentAccountTab(activeAccountTab);

    const transactionsById = new Map(data.transactions.map((entry) => [entry.id, entry]));
    const groupedIds = new Set();
    const collectionCards = (data.postedCollections || []).map((collection) => {
      const entries = collection.entryIds.map((id) => {
        groupedIds.add(id);
        return renderAgentLedgerEntry(transactionsById.get(id));
      }).join('');
      const count = collection.customerCount;
      const posted = new Date(collection.postedAt).toLocaleString();
      return `<article class="collector-day-card">
        <header class="collector-day-heading">
          <span><strong>Collected by ${escapeHtml(collection.collectorName)}</strong>
            <small>${collection.collectorCode ? `${escapeHtml(collection.collectorCode)} &middot; ` : ''}Collection date ${escapeHtml(collection.date)}</small>
            <small>Posted ${escapeHtml(posted)}</small></span>
          <span><strong>Total ${formatAmount(collection.totalCents)}</strong>
            <small>Collected from ${count} ${count === 1 ? 'customer' : 'customers'}</small></span>
        </header>
        <div class="entry-list collector-ledger-entries">${entries}</div>
      </article>`;
    });
    const individualEntries = data.transactions.filter((entry) => !groupedIds.has(entry.id)).map(renderAgentLedgerEntry);
    $('agent-entries').innerHTML = [...collectionCards, ...individualEntries].join('') ||
      '<div class="empty-state">Ledger entries will appear here.</div>';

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
          phoneNumber: fields.get('phoneNumber'),
          active: fields.get('active') === 'on'
        };
        if (form.dataset.role === 'subscriber') {
          account.investmentType = fields.get('investmentType');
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
          const investmentType = window.prompt('Investment type for this customer:', 'Savings plan');
          if (investmentType === null) return;
          body.investmentType = investmentType;
        }
        if (!window.confirm(`Change this account to ${targetRole === 'subscriber' ? 'customer' : targetRole}? Existing ledger history will be kept.`)) return;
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
    $('collector-day-date').max = collectionToday();
    const date = $('collector-day-date').value;
    const version = ++collectorDashboardVersion;
    clearMessage('collector-error');
    if (!date) {
      $('collector-subscribers').replaceChildren();
      $('collector-entries').replaceChildren();
      $('collector-post-day').hidden = true;
      $('collector-day-total').hidden = true;
      $('collector-day-summary').textContent = 'Choose a collection day.';
      return;
    }
    try {
      const data = await api(`/api/collector/dashboard?date=${encodeURIComponent(date)}`);
      if (version !== collectorDashboardVersion || currentRole !== 'collector') return;
      renderCollectorDashboard(data, date);
      if (activeWorkspaceTabs.collector === 'history') loadHistory('collector');
    } catch (error) {
      if (version === collectorDashboardVersion) handleLoadError(error, 'collector-error');
    }
  }

  function collectionToday() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  }

  function collectionFields(date, entry) {
    return `
      <div class="collector-entry-fields">
        <label class="field"><span>Amount collected</span><input name="amount" type="number" min="0.01" max="9999999999.99" step="0.01" inputmode="decimal" value="${entry ? (entry.amountCents / 100).toFixed(2) : ''}" required></label>
        <label class="field"><span>Payment date</span><input name="entryDate" type="date" value="${escapeHtml(entry?.entryDate || date)}" max="${collectionToday()}" required></label>
        <label class="field"><span>Payment mode</span><select name="paymentMode" required>
          <option value="">Choose payment mode</option>
          <option value="cash"${entry?.paymentMode === 'cash' ? ' selected' : ''}>Cash</option>
          <option value="online"${entry?.paymentMode === 'online' ? ' selected' : ''}>Online</option>
        </select></label>
        <label class="field"><span>Note <em>optional</em></span><input name="note" maxlength="200" value="${escapeHtml(entry?.note || '')}"></label>
      </div>
      <p class="message error" data-collection-error role="alert" hidden></p>
    `;
  }

  function collectionDayUrl(date) {
    return `/api/collector/days/${encodeURIComponent(date)}`;
  }

  function renderCollectorDashboard(data, date) {
    $('collector-greeting').textContent = data.collector ? `Collection list · ${data.collector.name}` : 'Your collection list';
    const posted = Boolean(data.postedAt);
    const total = data.transactions.reduce((sum, entry) => sum + entry.amountCents, 0);
    $('collector-day-summary').textContent = `${posted ? 'Posted and locked' : 'Draft'} · ${data.transactions.length} payments`;
    $('collector-day-amount').textContent = formatAmount(total);
    $('collector-day-total').hidden = false;
    $('collector-post-day').hidden = posted || data.transactions.length === 0;
    $('collector-post-day').dataset.date = date;
    $('collector-subscribers').innerHTML = data.subscribers.length
      ? data.subscribers.map((customer) => {
        const heading = `<span class="collector-subscriber-heading"><strong>${escapeHtml(customer.name)}</strong><small>Code ending ${escapeHtml(customer.code.slice(-2))}</small></span>`;
        return posted
          ? `<div class="collector-subscriber-row"><div class="collector-subscriber-summary">${heading}</div></div>`
          : `<details class="collector-subscriber-row">
              <summary class="collector-subscriber-summary">${heading}<span class="collector-row-action">Add payment +</span></summary>
              <form class="collector-entry-form form" data-subscriber-id="${escapeHtml(customer.id)}">
                ${collectionFields(date)}
                <div class="upi-qr-wrap collector-payment-qr" aria-live="polite"></div>
                <button class="button button-primary" type="submit">Add to draft</button>
              </form>
            </details>`;
      }).join('')
      : '<div class="empty-state">No active customers.</div>';

    $('collector-entries').innerHTML = data.transactions.length
      ? data.transactions.map((entry) => `
        <div>
          <article class="entry-card">
            <div class="entry-person"><strong>${escapeHtml(entry.subscriberName)}</strong><small>Code ending ${escapeHtml(entry.subscriberCode.slice(-2))}</small></div>
            <div class="entry-meta">${escapeHtml(entry.entryDate)}<small>Payment mode ${formatPaymentMode(entry.paymentMode)}</small>${entry.note ? `<small>${escapeHtml(entry.note)}</small>` : ''}</div>
            <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
            ${posted ? '' : `<div class="entry-status">
              <button class="button button-quiet" type="button" data-edit-collection="${entry._id}">Edit</button>
              <button class="button button-quiet" type="button" data-remove-collection="${entry._id}">Remove</button>
            </div>`}
          </article>
        </div>
      `).join('')
      : '<div class="empty-state">No payments added for this collection day.</div>';

    document.querySelectorAll('.collector-entry-form').forEach((form) => {
      bindCollectionForm(form, date);
      const customer = form.closest('details');
      customer.addEventListener('toggle', () => {
        if (customer.open) loadCollectorPaymentQr(form.querySelector('.collector-payment-qr'));
      });
    });
    $('collector-entries').querySelectorAll('[data-edit-collection]').forEach((button) => {
      button.addEventListener('click', () => {
        const entry = data.transactions.find((row) => row._id === button.dataset.editCollection);
        const row = button.closest('article').parentElement;
        if (row.querySelector('form')) return;
        row.insertAdjacentHTML('beforeend', `<form class="collector-edit-form form" data-subscriber-id="${escapeHtml(entry.subscriberId)}">
          ${collectionFields(date, entry)}
          <div><button class="button button-primary" type="submit">Save changes</button>
          <button class="button button-quiet" type="button">Cancel</button></div>
        </form>`);
        const form = row.querySelector('form');
        bindCollectionForm(form, date, entry._id);
        form.querySelector('button[type="button"]').addEventListener('click', () => form.remove());
      });
    });
    $('collector-entries').querySelectorAll('[data-remove-collection]').forEach((button) => {
      button.addEventListener('click', () => changeCollection(button, date, `/entries/${button.dataset.removeCollection}`, {
        method: 'DELETE'
      }));
    });
  }

  async function loadCollectorPaymentQr(panel) {
    if (panel.dataset.loaded) return;
    panel.dataset.loaded = 'true';
    panel.textContent = 'Loading UPI QR code…';
    try {
      const config = await api('/api/collector/payment-qr');
      if (!config.available) {
        panel.textContent = 'The agent has not configured UPI payments yet.';
        return;
      }
      panel.innerHTML = `<img src="${escapeHtml(config.qrDataUrl)}" alt="Agent UPI payment QR code">
        <strong>${escapeHtml(config.payeeName)}</strong><small>UPI ID ${escapeHtml(config.upiId)}</small>`;
    } catch (error) {
      panel.textContent = error.message;
      delete panel.dataset.loaded;
    }
  }

  function bindCollectionForm(form, date, entryId) {
    let id = entryId;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      id ||= Array.from(window.crypto.getRandomValues(new Uint8Array(12)), (byte) =>
        byte.toString(16).padStart(2, '0')).join('');
      const fields = Object.fromEntries(new FormData(form));
      changeCollection(form.querySelector('button[type="submit"]'), date, `/entries/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ ...fields, subscriberId: form.dataset.subscriberId, edit: Boolean(entryId) })
      }, entryId ? undefined : form.dataset.subscriberId);
    });
  }

  async function changeCollection(button, date, path, options, reopenCustomerId) {
    if (savingCollection) return;
    savingCollection = true;
    button.disabled = true;
    clearMessage('collector-error');
    const formError = button.closest('form')?.querySelector('[data-collection-error]');
    if (formError) formError.hidden = true;
    try {
      await api(collectionDayUrl(date) + path, options);
      if ($('collector-day-date').value === date) await loadCollectorDashboard();
      if (reopenCustomerId && $('collector-day-date').value === date) {
        const form = Array.from(document.querySelectorAll('.collector-entry-form'))
          .find((item) => item.dataset.subscriberId === reopenCustomerId);
        if (form) form.closest('details').open = true;
      }
    } catch (error) {
      if (formError && !/sign in|session expired|inactive/i.test(error.message)) {
        formError.textContent = error.message;
        formError.hidden = false;
      } else {
        handleLoadError(error, 'collector-error');
      }
    } finally {
      savingCollection = false;
      button.disabled = false;
    }
  }

  function historyDateRange(role) {
    const prefix = `${role}-history`;
    const period = $(`${prefix}-period`).value;
    const end = new Date();
    end.setHours(0, 0, 0, 0);
    if (period === 'all') return {};
    if (period === 'custom') {
      const from = $(`${prefix}-from`).value;
      const to = $(`${prefix}-to`).value;
      if (!from || !to || from > to) {
        throw new Error('Choose a valid date range with the start on or before the end.');
      }
      return { from, to };
    }

    const start = new Date(end);
    const days = { '7d': 7, '30d': 30 }[period];
    if (days) {
      start.setDate(start.getDate() - days + 1);
    } else {
      const months = { '3m': 3, '6m': 6, '12m': 12 }[period];
      if (!months) throw new Error('Choose a valid history period.');
      const day = start.getDate();
      start.setDate(1);
      start.setMonth(start.getMonth() - months);
      const lastDay = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
      start.setDate(Math.min(day, lastDay));
    }
    return { from: localDateString(start), to: localDateString(end) };
  }

  function localDateString(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  async function loadHistory(role) {
    if (currentRole !== role) return;
    const prefix = `${role}-history`;
    const version = ++historyRequestVersions[role];
    clearMessage(`${prefix}-error`);
    const button = $(`${prefix}-filter`).querySelector('button[type="submit"]');
    let range;
    try {
      range = historyDateRange(role);
    } catch (error) {
      showMessage(`${prefix}-error`, error.message);
      return;
    }

    const params = new URLSearchParams(range);
    if (role === 'collector') params.set('dateBasis', 'collection');
    const query = params.toString();
    button.disabled = true;
    try {
      const endpoint = role === 'agent' ? '/api/admin/history' : '/api/collector/history';
      if (role === 'agent') {
        const minimum = parseFilterAmount($('agent-history-amount-min').value);
        const maximum = parseFilterAmount($('agent-history-amount-max').value);
        if (Number.isNaN(minimum) || Number.isNaN(maximum) ||
            (minimum != null && maximum != null && minimum > maximum)) {
          throw new Error('Enter a valid minimum and maximum amount.');
        }
      }
      const data = await api(`${endpoint}${query ? `?${query}` : ''}`);
      if (version === historyRequestVersions[role]) renderHistory(role, data.entries);
    } catch (error) {
      if (version === historyRequestVersions[role]) {
        handleLoadError(error, `${prefix}-error`);
      }
    } finally {
      if (version === historyRequestVersions[role]) button.disabled = false;
    }
  }

  function renderHistory(role, entries = historyEntries[role]) {
    const prefix = `${role}-history`;
    historyEntries[role] = entries;
    let filteredEntries = entries;
    if (role === 'agent') {
      const search = $('agent-history-search').value.trim().toLocaleLowerCase();
      const minimum = parseFilterAmount($('agent-history-amount-min').value);
      const maximum = parseFilterAmount($('agent-history-amount-max').value);
      filteredEntries = entries.filter((entry) =>
        (!search || `${entry.subscriberName} ${entry.subscriberCode}`.toLocaleLowerCase().includes(search)) &&
        (minimum == null || entry.amountCents >= minimum) &&
        (maximum == null || entry.amountCents <= maximum)
      );
    }
    const hasSearchFilters = role === 'agent' && (
      $('agent-history-search').value.trim() ||
      $('agent-history-amount-min').value ||
      $('agent-history-amount-max').value
    );
    $(`${prefix}-count`).textContent = hasSearchFilters
      ? `${filteredEntries.length} of ${entries.length} records`
      : `${entries.length} ${entries.length === 1 ? 'record' : 'records'}`;
    const results = $(`${prefix}-entries`);
    if (!filteredEntries.length) {
      results.innerHTML = '<div class="empty-state">No collection records match the selected filters.</div>';
      return;
    }

    results.innerHTML = renderCustomerHistory(filteredEntries, results, role);
  }

  function renderCustomerHistory(entries, results, role) {
    const expanded = new Set(Array.from(results.querySelectorAll('details[open]'), (card) => card.dataset.customerId));
    const customers = new Map();
    const byCollectionDay = role === 'collector';
    const orderedEntries = byCollectionDay ? entries.slice().sort((left, right) =>
      (right.collectionDay || right.date).localeCompare(left.collectionDay || left.date)) : entries;
    for (const entry of orderedEntries) {
      const id = entry.subscriberId || entry.subscriberCode || entry.id;
      const key = byCollectionDay ? `${id}:${entry.collectionDay || `legacy:${entry.date}`}` : id;
      if (!customers.has(key)) customers.set(key, []);
      customers.get(key).push(entry);
    }
    return Array.from(customers, ([id, installments]) => {
      const customer = installments[0];
      const count = installments.length;
      const paidOn = customer.collectionDay ? `Paid on ${customer.collectionDay}` : `Paid for ${customer.date}`;
      const collectedCents = installments.reduce((total, entry) =>
        !entry.archived && (entry.status === 'Collected' || entry.status === 'Submitted')
          ? total + entry.amountCents
          : total, 0);
      return `<details class="collector-day-card" data-customer-id="${escapeHtml(id)}"${expanded.has(id) ? ' open' : ''}>
        <summary class="collector-day-heading">
          <span><strong>${escapeHtml(customer.subscriberName)}</strong><small>${historyAccountCode(customer, role)}</small>${byCollectionDay ? `<small>${escapeHtml(paidOn)}</small>` : ''}</span>
          <span><span><strong>Total collected ${formatAmount(collectedCents)}</strong>
            <small>${count} ${count === 1 ? 'installment' : 'installments'}</small></span></span>
        </summary>
        <div class="entry-list collector-ledger-entries">${installments.map((entry) => renderHistoryEntry(entry, role)).join('')}</div>
      </details>`;
    }).join('');
  }

  function historyAccountCode(entry, role) {
    const code = entry.subscriberCode || '';
    return role === 'collector' && code ? `Code ending ${escapeHtml(code.slice(-2))}` : escapeHtml(code);
  }

  function renderHistoryEntry(entry, role) {
    const source = role === 'collector'
      ? 'Collector collection'
      : entry.source === 'upi'
      ? 'UPI payment report'
      : entry.source === 'collector'
      ? `Collector collection${entry.collectorName ? ` · ${entry.collectorName}` : ''}`
      : 'Agent entry';
    const details = [
      entry.note,
      entry.paymentReference ? `UPI ref: ${entry.paymentReference}` : ''
    ].filter(Boolean).join(' · ');
    const sourceDetails = `${source}${entry.archived ? ' · Archived' : ''}`;
    const dates = role === 'agent'
      ? `<span>Collection date ${escapeHtml(entry.collectionDay || 'Unavailable')}</span><small>Paid-for date ${escapeHtml(entry.date)}</small>`
      : `Paid for ${escapeHtml(entry.date)}`;
    return `<article class="entry-card history-entry-card">
      <div class="entry-person"><strong>${escapeHtml(entry.subscriberName)}</strong><small>${historyAccountCode(entry, role)} · ${escapeHtml(sourceDetails)}</small></div>
      <div class="entry-meta">${dates}<small>Payment mode ${formatPaymentMode(entry.paymentMode)}</small>${details ? `<small>${escapeHtml(details)}</small>` : ''}</div>
      <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
      <div class="entry-status"><span class="${getStatusClass(entry.status)}">${escapeHtml(formatStatus(entry.status))}</span></div>
    </article>`;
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
      $('save-upi-qr').href = config.qrDataUrl;
      $('save-upi-qr').textContent = window.Capacitor?.Plugins?.QrGallery ? 'Save QR to gallery' : 'Download QR code';
      $('upi-payee-name').textContent = config.payeeName;
      $('upi-payment-id').textContent = config.upiId ? `UPI ID ${config.upiId}` : '';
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
    $('subscriber-lifetime-total').textContent = formatAmount(data.lifetimeInstallmentCents ?? data.balanceCents);
    $('subscriber-plan').textContent = subscriber.investmentType;
    $('subscriber-code-display').textContent = `Account ${subscriber.code}`;

    const mode = $('subscriber-mode-filter').value;
    const entries = mode ? data.entries.filter((entry) => (entry.paymentMode || 'unspecified') === mode) : data.entries;
    const groupsByDate = new Map();
    for (const entry of entries) {
      const date = entry.collectionDay || entry.date;
      const label = entry.collectionDay ? 'Collected on' : 'Paid for';
      const key = `${label} ${date}`;
      if (!groupsByDate.has(key)) groupsByDate.set(key, { date, label, entries: [], totalCents: 0 });
      const group = groupsByDate.get(key);
      group.entries.push(entry);
      if (entry.status === 'Collected' || entry.status === 'Submitted') group.totalCents += entry.amountCents;
    }
    const groups = [...groupsByDate.values()];
    const totalCents = groups.reduce((sum, group) => sum + group.totalCents, 0);
    $('subscriber-mode-total').textContent = `${mode ? formatPaymentMode(mode) : 'All modes'} · Total contributed ${formatAmount(totalCents)}`;
    const sort = $('subscriber-sort').value;
    groups.sort((left, right) => {
      if (sort === 'date-asc') return left.date.localeCompare(right.date);
      if (sort === 'amount-desc') return right.totalCents - left.totalCents || right.date.localeCompare(left.date);
      if (sort === 'amount-asc') return left.totalCents - right.totalCents || right.date.localeCompare(left.date);
      return right.date.localeCompare(left.date);
    });
    const pageCount = Math.max(1, Math.ceil(groups.length / subscriberGroupsPerPage));
    subscriberPage = Math.min(Math.max(1, subscriberPage), pageCount);
    const start = (subscriberPage - 1) * subscriberGroupsPerPage;
    $('subscriber-pagination').hidden = pageCount === 1;
    $('subscriber-page-previous').disabled = subscriberPage === 1;
    $('subscriber-page-next').disabled = subscriberPage === pageCount;
    $('subscriber-page-status').textContent = `Page ${subscriberPage} of ${pageCount}`;
    $('subscriber-entries').innerHTML = groups.length
      ? groups.slice(start, start + subscriberGroupsPerPage).map((group) => {
        const installments = group.entries.map(renderSubscriberInstallment).join('');
        return `<article class="collector-day-card">
          <header class="collector-day-heading"><strong>${group.label} ${escapeHtml(group.date)}</strong>
            <strong>Total collected ${formatAmount(group.totalCents)}</strong></header>
          <div class="entry-list collector-ledger-entries">${installments}</div>
        </article>`;
      }).join('')
      : '<div class="empty-state">No entries match your filters.</div>';
  }

  function renderSubscriberInstallment(entry) {
    const details = [entry.note, entry.paymentReference ? `UPI ref: ${entry.paymentReference}` : '']
      .filter(Boolean).join(' · ');
    return `<article class="entry-card subscriber-entry-card">
      <div class="entry-person"><strong>Paid for ${escapeHtml(entry.date)}</strong>
        <small>Paid to ${escapeHtml(entry.collectorName || (entry.source === 'upi' ? 'Agent via UPI' : entry.source === 'agent' ? 'Agent' : 'Unavailable'))}</small>
        <small>Collected on ${escapeHtml(entry.collectionDay || 'Unavailable')}</small>
        <small>Payment mode ${formatPaymentMode(entry.paymentMode)}</small>
        ${details ? `<small>${escapeHtml(details)}</small>` : ''}</div>
      <div class="entry-meta"><span class="${getStatusClass(entry.status)}">${escapeHtml(formatStatus(entry.status))}</span></div>
      <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
    </article>`;
  }

  function handleLoadError(error, messageId) {
    if (/sign in|session expired|inactive/i.test(error.message)) {
      const previousRole = currentRole || 'subscriber';
      clearNativeSession();
      showLogin('Your session expired. Please sign in again.', previousRole);
      return;
    }
    showMessage(messageId, error.message);
  }

  function setLoginMode(role) {
    const selectedRole = Object.hasOwn(roleForms, role) ? role : 'subscriber';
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
        if (isNativeApp && result.sessionToken) localStorage.setItem(sessionStorageKey(), result.sessionToken);
        showSignedInRole(result.role);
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
    clearMessage('agent-action-message');
    const form = event.currentTarget;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/admin/subscribers', {
        method: 'POST',
        body: JSON.stringify({
          name: $('new-name').value,
          code: $('new-code').value,
          phoneNumber: $('new-phone').value,
          investmentType: $('new-investment').value,
          pin: $('new-pin').value
        })
      });
      form.reset();
      $('subscriber-dialog').close();
      clearMessage('subscriber-message');
      showMessage('agent-action-message', 'Customer account created.', 'success');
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
    clearMessage('agent-action-message');
    const form = event.currentTarget;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/admin/collectors', {
        method: 'POST',
        body: JSON.stringify({
          name: $('new-collector-name').value,
          code: $('new-collector-code').value,
          phoneNumber: $('new-collector-phone').value,
          pin: $('new-collector-pin').value
        })
      });
      form.reset();
      $('collector-dialog').close();
      clearMessage('collector-create-message');
      showMessage('agent-action-message', 'Collector account created.', 'success');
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
    clearMessage('agent-action-message');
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
      form.reset();
      $('entry-date').value = localDateValue();
      $('entry-dialog').close();
      clearMessage('entry-message');
      showMessage('agent-action-message', 'Contribution saved to the ledger.', 'success');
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
  $('agent-subscribers-tab').addEventListener('click', () => setAgentAccountTab('subscribers'));
  $('agent-collectors-tab').addEventListener('click', () => setAgentAccountTab('collectors'));
  $('agent-workspace-tab').addEventListener('click', () => setWorkspaceTab('agent', 'workspace'));
  $('agent-history-tab').addEventListener('click', () => setWorkspaceTab('agent', 'history'));
  $('agent-lists-tab').addEventListener('click', () => setWorkspaceTab('agent', 'lists'));
  $('collector-workspace-tab').addEventListener('click', () => setWorkspaceTab('collector', 'workspace'));
  $('collector-history-tab').addEventListener('click', () => setWorkspaceTab('collector', 'history'));
  $('agent-collector-list-filter').addEventListener('submit', (event) => {
    event.preventDefault();
    loadAgentCollectorLists();
  });
  [
    ['open-subscriber-dialog', 'subscriber-dialog', 'subscriber-message'],
    ['open-collector-dialog', 'collector-dialog', 'collector-create-message'],
    ['open-entry-dialog', 'entry-dialog', 'entry-message']
  ].forEach(([buttonId, dialogId, messageId]) => {
    $(buttonId).addEventListener('click', () => {
      clearMessage('agent-action-message');
      clearMessage(messageId);
      if (dialogId === 'entry-dialog') $('entry-date').value = localDateValue();
      $(dialogId).showModal();
    });
  });
  document.querySelectorAll('[data-close-dialog]').forEach((button) => {
    button.addEventListener('click', () => {
      $(button.dataset.closeDialog).close();
    });
  });
  ['agent', 'collector'].forEach((role) => {
    const prefix = `${role}-history`;
    $(`${prefix}-filter`).addEventListener('submit', (event) => {
      event.preventDefault();
      loadHistory(role);
    });
    $(`${prefix}-period`).addEventListener('change', () => {
      const custom = $(`${prefix}-period`).value === 'custom';
      $(`${prefix}-custom-range`).hidden = !custom;
      $(`${prefix}-from`).required = custom;
      $(`${prefix}-to`).required = custom;
    });
  });
  $('refresh-agent').addEventListener('click', loadAgentDashboard);
  $('refresh-collector').addEventListener('click', loadCollectorDashboard);
  $('collector-day-date').addEventListener('change', () => {
    $('collector-subscribers').replaceChildren();
    $('collector-entries').replaceChildren();
    $('collector-post-day').hidden = true;
    $('collector-day-total').hidden = true;
    $('collector-day-summary').textContent = '';
    loadCollectorDashboard();
  });
  $('collector-post-day').addEventListener('click', (event) => {
    const button = event.currentTarget;
    if (window.confirm('Post this daily collection to the agent? The list will be locked.')) {
      changeCollection(button, button.dataset.date, '/post', { method: 'POST', body: '{}' });
    }
  });
  $('refresh-subscriber').addEventListener('click', loadSubscriberLedger);

  ['subscriber-mode-filter', 'subscriber-sort']
    .forEach((id) => $(id).addEventListener('input', () => {
      subscriberPage = 1;
      if (subscriberData) renderSubscriberLedger(subscriberData);
    }));
  $('clear-subscriber-filters').addEventListener('click', () => {
    subscriberPage = 1;
    $('subscriber-mode-filter').value = '';
    $('subscriber-sort').value = 'date-desc';
    if (subscriberData) renderSubscriberLedger(subscriberData);
  });
  for (const [id, direction] of [['subscriber-page-previous', -1], ['subscriber-page-next', 1]]) {
    $(id).addEventListener('click', () => {
      if (!subscriberData) return;
      subscriberPage += direction;
      renderSubscriberLedger(subscriberData);
    });
  }

  $('save-upi-qr').addEventListener('click', async (event) => {
    const gallery = window.Capacitor?.Plugins?.QrGallery;
    if (!gallery) return;
    event.preventDefault();
    clearMessage('save-upi-qr-message');
    const png = $('upi-qr-image').getAttribute('src')?.match(/^data:image\/png;base64,(.+)$/)?.[1];
    try {
      await gallery.save({ data: png });
      showMessage('save-upi-qr-message', 'QR code saved to your gallery.', 'success');
    } catch (error) {
      showMessage('save-upi-qr-message', error.message);
    }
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
      showMessage('payment-report-message', 'Online payment recorded.', 'success');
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
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
        throw new Error('Enter the secure HTTPS address of the server, without a path.');
      }
      if (apiBase !== parsed.origin) clearNativeSession();
      apiBase = parsed.origin;
      localStorage.setItem(API_BASE_KEY, apiBase);
      await restoreSession();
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
      clearNativeSession();
      showLogin('', previousRole);
    } catch (error) {
      if (/session expired|please sign in/i.test(error.message)) {
        clearNativeSession();
        return showLogin('Your session expired. Please sign in again.', previousRole);
      }
      showMessage(previousRole === 'agent' ? 'agent-error' :
        previousRole === 'collector' ? 'collector-error' : 'subscriber-error',
      `Could not sign out: ${error.message}`);
    }
  });

  function localDateValue() {
    return localDateString(new Date());
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (currentRole === 'agent') loadAgentDashboard();
    else if (currentRole === 'collector') loadCollectorDashboard();
    else if (currentRole === 'subscriber') loadSubscriberLedger();
  });

  $('entry-date').value = localDateValue();
  $('payment-report-date').value = localDateValue();
  $('agent-collector-list-date').value = localDateValue();
  $('collector-day-date').value = collectionToday();
  $('collector-day-date').max = collectionToday();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.warn('Could not register the app shortcut service worker.', error);
    });
  }

  if (isNativeApp && !apiBase) {
    showServerSetup();
  } else {
    restoreSession().catch(() => showLogin());
  }
})();
