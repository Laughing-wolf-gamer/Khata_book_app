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
  let agentCollectorListsData = null;
  let agentCollectorListsDate = '';
  let activeAccountTab = 'subscribers';
  const activeWorkspaceTabs = { agent: 'workspace', collector: 'workspace' };
  const historyRequestVersions = { agent: 0, collector: 0 };
  const historyEntries = { agent: [], collector: [] };
  let collectorListsRequestVersion = 0;
  let subscriberData = null;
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
    if (!date) {
      showMessage('agent-collector-lists-error', 'Choose a payment date.');
      return;
    }
    try {
      const data = await api(`/api/admin/collector-lists?date=${encodeURIComponent(date)}`);
      if (version === collectorListsRequestVersion) {
        agentCollectorListsDate = date;
        renderAgentCollectorLists(data);
      }
    } catch (error) {
      if (version === collectorListsRequestVersion) {
        handleLoadError(error, 'agent-collector-lists-error');
      }
    }
  }

  function renderAgentCollectorLists(data = agentCollectorListsData) {
    if (!data) return;
    agentCollectorListsData = data;
    const date = agentCollectorListsDate || $('agent-collector-list-date').value;
    const statusFilter = $('agent-collector-list-status').value;
    const collectors = data.collectors.filter((collector) => {
      const collectedCount = collector.subscribers.filter((subscriber) =>
        subscriber.collection && ['Collected', 'Submitted'].includes(subscriber.collection.status)
      ).length;
      const isComplete = collector.subscribers.length > 0 &&
        collectedCount === collector.subscribers.length;
      return !statusFilter || (statusFilter === 'active' ? isComplete : !isComplete);
    });
    $('agent-collector-lists-note').textContent =
      `Showing collection status for ${date}. Active means every assigned subscriber has a collected amount; inactive means at least one is pending.`;
    $('agent-collector-lists').innerHTML = collectors.length
      ? collectors.map((collector) => {
        const collectedCount = collector.subscribers.filter((subscriber) =>
          subscriber.collection && ['Collected', 'Submitted'].includes(subscriber.collection.status)
        ).length;
        const isComplete = collector.subscribers.length > 0 &&
          collectedCount === collector.subscribers.length;
        const pendingCount = collector.subscribers.length - collectedCount;
        return `
        <article class="collector-day-card">
          <header class="collector-day-heading">
            <span><strong>${escapeHtml(collector.name)}</strong><small>${escapeHtml(collector.code)}</small></span>
            <span><span class="badge ${isComplete ? 'badge-submitted' : 'badge-collected'}">${isComplete ? 'Active — all collected' : `Inactive — ${pendingCount} to collect`}</span><small>${collectedCount} collected · ${collector.subscribers.length} assigned</small></span>
          </header>
          ${collector.subscribers.length
            ? `<div class="collector-day-subscribers">${collector.subscribers.map((subscriber) => `
              <div class="collector-day-subscriber">
                <span><strong>${escapeHtml(subscriber.name)}</strong><small>${escapeHtml(subscriber.code)} · ${escapeHtml(subscriber.investmentType)}</small></span>
                ${subscriber.collection && ['Collected', 'Submitted'].includes(subscriber.collection.status)
                  ? `<span class="collector-day-result"><span class="${getStatusClass(subscriber.collection.status)}">${escapeHtml(formatStatus(subscriber.collection.status))}</span><small>${escapeHtml(subscriber.collection.date)}${subscriber.collection.collectorName ? ` · ${escapeHtml(subscriber.collection.collectorName)}` : ''}</small><strong>${formatAmount(subscriber.collection.amountCents)}</strong></span>`
                  : `<span class="collector-day-result collector-day-pending">Payment to collect${subscriber.collection ? `<small>${escapeHtml(formatStatus(subscriber.collection.status))} · not counted</small>` : ''}</span>`}
              </div>
            `).join('')}</div>`
            : '<div class="empty-state">No active subscribers are assigned to this collector.</div>'}
        </article>
      `;
      }).join('')
      : '<div class="empty-state">No collector lists match these filters.</div>';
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
      <details class="account-details">
        <summary class="account-card-summary">
          <span class="account-card-title"><strong>${escapeHtml(account.name)}</strong><small>${subscriber ? 'Subscriber' : 'Collector'} · ${escapeHtml(account.code)}</small></span>
          <span class="${account.active ? 'badge badge-submitted' : 'badge badge-voided'}">${account.active ? 'Active' : 'Inactive'}</span>
        </summary>
        <form class="account-edit-form form" data-account-id="${escapeHtml(account.id)}" data-role="${account.role}">
          <label class="field"><span>Name</span><input name="name" maxlength="100" value="${escapeHtml(account.name)}" required></label>
          <label class="field"><span>Code</span><input name="code" maxlength="24" value="${escapeHtml(account.code)}" required></label>
          <label class="field"><span>Phone number <em>optional</em></span><input name="phoneNumber" type="tel" inputmode="tel" autocomplete="tel" maxlength="24" value="${escapeHtml(account.phoneNumber)}"></label>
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

  function updateBulkAssignmentCount() {
    const selected = document.querySelectorAll(
      '#bulk-assignment-subscriber-list input[name="subscriberIds"]:checked'
    ).length;
    $('bulk-assignment-count').textContent = `${selected} selected`;
  }

  function filterBulkAssignmentSubscribers() {
    const search = $('bulk-assignment-search').value.trim().toLowerCase();
    document.querySelectorAll('.bulk-assignment-option').forEach((option) => {
      option.hidden = !option.dataset.search.includes(search);
    });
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
    const activeCollectors = data.collectors.filter((account) => account.active);
    $('bulk-assignment-panel').hidden = !activeCollectors.length || !activeSubscribers.length;
    $('bulk-assignment-collector').innerHTML = activeCollectors.map((collector) =>
      `<option value="${escapeHtml(collector.id)}">${escapeHtml(collector.name)} · ${escapeHtml(collector.code)}</option>`
    ).join('');
    $('bulk-assignment-subscriber-list').innerHTML = activeSubscribers.map((subscriber) => {
      const currentCollector = data.collectors.find(
        (collector) => collector.id === subscriber.collectorId
      );
      const assignment = currentCollector
        ? `Assigned: ${currentCollector.name}`
        : 'Unassigned';
      return `<label class="bulk-assignment-option" data-search="${escapeHtml(`${subscriber.name} ${subscriber.code}`.toLowerCase())}">
        <input type="checkbox" name="subscriberIds" value="${escapeHtml(subscriber.id)}">
        <span><strong>${escapeHtml(subscriber.name)}</strong><small>${escapeHtml(subscriber.code)} · ${escapeHtml(assignment)}</small></span>
      </label>`;
    }).join('');
    $('bulk-assignment-search').value = '';
    updateBulkAssignmentCount();
    filterBulkAssignmentSubscribers();
    $('edit-entry-subscriber').innerHTML = activeSubscribers.map((account) =>
      `<option value="${escapeHtml(account.id)}">${escapeHtml(account.name)} · ${escapeHtml(account.code)}</option>`
    ).join('');

    $('subscriber-tab-count').textContent = String(data.subscribers.length);
    $('collector-tab-count').textContent = String(data.collectors.length);
    $('subscriber-list').innerHTML = data.subscribers.length
      ? data.subscribers.map((account) => renderAccountCard(account, data.collectors)).join('')
      : '<div class="empty-state">No subscriber accounts yet.</div>';
    $('collector-list').innerHTML = data.collectors.length
      ? data.collectors.map((account) => renderAccountCard(account, data.collectors)).join('')
      : '<div class="empty-state">No collectors yet. Create one above.</div>';
    setAgentAccountTab(activeAccountTab);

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
          phoneNumber: fields.get('phoneNumber'),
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
      const data = await api(`/api/collector/dashboard?date=${encodeURIComponent(localDateValue())}`);
      renderCollectorDashboard(data);
      if (activeWorkspaceTabs.collector === 'history') loadHistory('collector');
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
        <details class="collector-subscriber-row">
          <summary class="collector-subscriber-summary">
            <span class="collector-subscriber-heading"><strong>${escapeHtml(subscriber.name)}</strong><small>${escapeHtml(subscriber.code)} · ${escapeHtml(subscriber.investmentType)}</small></span>
            <span class="collector-row-action">Record collection <span aria-hidden="true">+</span></span>
          </summary>
          <form class="collector-entry-form form" data-subscriber-id="${escapeHtml(subscriber.id)}">
            <div class="collector-entry-fields">
              <label class="field"><span>Amount collected</span><input name="amount" type="number" min="0.01" max="9999999999.99" step="0.01" inputmode="decimal" required></label>
              <label class="field"><span>Date</span><input name="date" type="date" value="${todayValue}" required></label>
              <label class="field"><span>Status</span><select name="status"><option value="Collected">Collected</option></select></label>
            </div>
            <div class="collector-entry-footer">
              <label class="field"><span>Note <em>optional</em></span><input name="note" maxlength="200"></label>
              <button class="button button-primary collector-save-button" type="submit">Save collection</button>
            </div>
          </form>
        </details>
      `).join('')
      : `<div class="empty-state">${data.assignedSubscriberCount
        ? 'All assigned subscribers already have a collection recorded for today.'
        : 'The agent has not assigned subscribers to your collection list.'}</div>`;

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

    const query = new URLSearchParams(range).toString();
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
    $(`${prefix}-entries`).innerHTML = filteredEntries.length
      ? filteredEntries.map((entry) => {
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
        return `<article class="entry-card history-entry-card">
          <div class="entry-person"><strong>${escapeHtml(entry.subscriberName)}</strong><small>${escapeHtml(entry.subscriberCode)} · ${escapeHtml(sourceDetails)}</small></div>
          <div class="entry-meta">${escapeHtml(entry.date)}${details ? `<small>${escapeHtml(details)}</small>` : ''}</div>
          <div class="entry-amount">${formatAmount(entry.amountCents)}</div>
          <div class="entry-status"><span class="${getStatusClass(entry.status)}">${escapeHtml(formatStatus(entry.status))}</span></div>
        </article>`;
      }).join('')
      : '<div class="empty-state">No collection records match the selected filters.</div>';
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
          pin: $('new-pin').value,
          collectorId: $('new-subscriber-collector').value
        })
      });
      form.reset();
      $('subscriber-dialog').close();
      clearMessage('subscriber-message');
      showMessage('agent-action-message', 'Subscriber account created.', 'success');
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

  $('bulk-assignment-search').addEventListener('input', filterBulkAssignmentSubscribers);
  $('bulk-assignment-subscriber-list').addEventListener('change', updateBulkAssignmentCount);
  $('bulk-select-visible').addEventListener('click', () => {
    document.querySelectorAll('.bulk-assignment-option:not([hidden]) input[name="subscriberIds"]')
      .forEach((checkbox) => { checkbox.checked = true; });
    updateBulkAssignmentCount();
  });
  $('bulk-clear-selection').addEventListener('click', () => {
    document.querySelectorAll('#bulk-assignment-subscriber-list input[name="subscriberIds"]')
      .forEach((checkbox) => { checkbox.checked = false; });
    updateBulkAssignmentCount();
  });
  $('bulk-assignment-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearMessage('bulk-assignment-message');
    const form = event.currentTarget;
    const button = form.querySelector('button[type="submit"]');
    const subscriberIds = new FormData(form).getAll('subscriberIds');
    if (!subscriberIds.length) {
      showMessage('bulk-assignment-message', 'Select at least one subscriber.');
      return;
    }

    const collectorOption = $('bulk-assignment-collector').selectedOptions[0];
    const collectorName = collectorOption ? collectorOption.textContent : 'the collector';
    button.disabled = true;
    try {
      const result = await api(
        `/api/admin/collectors/${encodeURIComponent($('bulk-assignment-collector').value)}/assignments`,
        {
          method: 'POST',
          body: JSON.stringify({ subscriberIds })
        }
      );
      form.reset();
      await loadAgentDashboard();
      const assigned = result.assignedCount;
      const alreadyAssigned = result.alreadyAssignedCount;
      const message = assigned
        ? `${assigned} subscriber${assigned === 1 ? '' : 's'} assigned to ${collectorName}.${alreadyAssigned ? ` ${alreadyAssigned} already assigned.` : ''}`
        : `All ${alreadyAssigned} selected subscribers are already assigned to ${collectorName}.`;
      showMessage(
        'bulk-assignment-message',
        message,
        'success'
      );
    } catch (error) {
      showMessage('bulk-assignment-message', error.message);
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
  $('agent-collector-list-status').addEventListener('change', () => renderAgentCollectorLists());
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
