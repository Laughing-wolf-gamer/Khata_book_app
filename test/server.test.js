const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { createApp, normalizeLegacyAccounts } = require('../server');

test('agent, collector, subscriber, and UPI-report permissions are isolated', async (t) => {
  const mongo = await MongoMemoryReplSet.create();
  const connection = await mongoose.createConnection(mongo.getUri()).asPromise();
  const app = createApp({
    connection,
    adminUsername: 'agent',
    adminPassword: 'a-strong-test-password',
    mobileOrigins: 'https://localhost',
    upiId: 'agent@upi',
    upiPayeeName: 'Agent Ledger',
    secureCookies: false
  });
  await Promise.all(Object.values(app.locals.models).map((model) => model.init()));
  await normalizeLegacyAccounts(app.locals.models.Subscriber);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await connection.close();
    await mongo.stop();
  });

  async function request(url, options = {}) {
    const response = await fetch(origin + url, {
      method: options.method || 'GET',
      headers: {
        Origin: options.origin || origin,
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.authorization ? { Authorization: options.authorization } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {})
    });
    const body = await response.json();
    return { response, body };
  }

  const unauthenticatedDashboard = await request('/api/admin/dashboard');
  assert.equal(unauthenticatedDashboard.response.status, 401);
  const publicLedger = await request('/api/public/ledger');
  assert.equal(publicLedger.response.status, 404);

  const agentLogin = await request('/api/login', {
    method: 'POST',
    body: { role: 'agent', username: 'agent', password: 'a-strong-test-password' }
  });
  assert.equal(agentLogin.response.status, 200);
  const agentCookie = agentLogin.response.headers.get('set-cookie').split(';')[0];

  const collectorCreated = await request('/api/admin/collectors', {
    method: 'POST',
    cookie: agentCookie,
    body: {
      name: 'Kiran Collector',
      code: 'COL-1001',
      pin: '654321',
      phoneNumber: '+91 98765 43211'
    }
  });
  assert.equal(collectorCreated.response.status, 201);
  const collectorId = collectorCreated.body.collector.id;
  const secondCollectorCreated = await request('/api/admin/collectors', {
    method: 'POST',
    cookie: agentCookie,
    body: { name: 'Meena Collector', code: 'COL-2002', pin: '765432' }
  });
  assert.equal(secondCollectorCreated.response.status, 201);
  const secondCollectorId = secondCollectorCreated.body.collector.id;

  async function createSubscriber(name, code, pin, phoneNumber = '', dailyInstallmentAmount, installmentFrequency) {
    return request('/api/admin/subscribers', {
      method: 'POST',
      cookie: agentCookie,
      body: {
        name,
        code,
        pin,
        phoneNumber,
        investmentType: 'Savings plan',
        dailyInstallmentAmount,
        installmentFrequency
      }
    });
  }

  const firstSubscriber = await createSubscriber(
    'Asha Subscriber',
    '001001',
    '123456',
    '+91 98765 43210',
    '30.50'
  );
  const secondSubscriber = await createSubscriber('Ravi Subscriber', '2002', '234567');
  const thirdSubscriber = await createSubscriber('Mina Subscriber', '3003', '345678', '', '100', 'monthly');
  assert.equal(firstSubscriber.response.status, 201);
  assert.equal(secondSubscriber.response.status, 201);
  assert.equal(thirdSubscriber.response.status, 201);
  const subscriberId = firstSubscriber.body.subscriber.id;
  const otherSubscriberId = secondSubscriber.body.subscriber.id;
  const thirdSubscriberId = thirdSubscriber.body.subscriber.id;

  // Legacy assignment data must not limit access or appear in account responses.
  await app.locals.models.Subscriber.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(subscriberId) },
    { $set: { collectorId: new mongoose.Types.ObjectId(secondCollectorId) } }
  );

  const invalidCode = await createSubscriber('Bad Code', 'SUB-4004', '456789');
  assert.equal(invalidCode.response.status, 400);
  assert.equal(firstSubscriber.body.subscriber.code, '001001');
  const invalidPhone = await createSubscriber('Bad Phone', '4004', '456789', '123');
  assert.equal(invalidPhone.response.status, 400);

  const subscriberPhoneUpdate = await request(`/api/admin/accounts/${subscriberId}`, {
    method: 'PATCH',
    cookie: agentCookie,
    body: { phoneNumber: '+91 98765 43212' }
  });
  assert.equal(subscriberPhoneUpdate.response.status, 200);
  const collectorPhoneUpdate = await request(`/api/admin/accounts/${collectorId}`, {
    method: 'PATCH',
    cookie: agentCookie,
    body: { phoneNumber: '+91 98765 43213' }
  });
  assert.equal(collectorPhoneUpdate.response.status, 200);

  const collectorLogin = await request('/api/login', {
    method: 'POST',
    origin: 'https://localhost',
    body: { role: 'collector', code: 'COL-1001', pin: '654321', client: 'android' }
  });
  assert.equal(collectorLogin.response.status, 200);
  assert.equal(collectorLogin.response.headers.get('access-control-allow-origin'), 'https://localhost');
  const collectorAuth = `Bearer ${collectorLogin.body.sessionToken}`;

  const collectorDashboard = await request('/api/collector/dashboard?date=2026-12-01', {
    authorization: collectorAuth
  });
  assert.equal(collectorDashboard.response.status, 200);
  assert.deepEqual(collectorDashboard.body.subscribers[0], {
    id: subscriberId, name: 'Asha Subscriber', code: '01', dailyInstallmentCents: 3050
  });
  assert.deepEqual(
    collectorDashboard.body.subscribers.map((item) => item.id),
    [subscriberId, thirdSubscriberId, otherSubscriberId]
  );
  const secondCollectorLogin = await request('/api/login', {
    method: 'POST',
    body: { role: 'collector', code: 'COL-2002', pin: '765432', client: 'android' }
  });
  assert.equal(secondCollectorLogin.response.status, 200);
  const secondDashboard = await request('/api/collector/dashboard?date=2026-12-01', {
    authorization: `Bearer ${secondCollectorLogin.body.sessionToken}`
  });
  assert.equal(secondDashboard.response.status, 200);
  assert.deepEqual(secondDashboard.body.subscribers, collectorDashboard.body.subscribers);
  assert.equal(collectorDashboard.body.subscribers.find((item) => item.id === thirdSubscriberId).installmentFrequency, 'monthly');
  for (const [amount, expected, frequency] of [['42.75', 4275, 'daily'], ['', undefined, 'monthly']]) {
    const updated = await request(`/api/admin/accounts/${thirdSubscriberId}`, {
      method: 'PATCH', cookie: agentCookie, body: { dailyInstallmentAmount: amount, installmentFrequency: frequency }
    });
    assert.equal(updated.response.status, 200);
    const dashboard = await request('/api/collector/dashboard?date=2026-12-01', { authorization: collectorAuth });
    const customer = dashboard.body.subscribers.find((item) => item.id === thirdSubscriberId);
    assert.equal(customer.dailyInstallmentCents, expected);
    assert.equal(customer.installmentFrequency || 'daily', frequency);
  }
  const removedAssignment = await request(`/api/admin/collectors/${collectorId}/assignments`, {
    method: 'POST', cookie: agentCookie, body: { subscriberIds: [subscriberId] }
  });
  assert.equal(removedAssignment.response.status, 404);
  assert.equal(Object.prototype.hasOwnProperty.call(collectorDashboard.body.collector, 'phoneNumber'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(
    collectorDashboard.body.subscribers[0],
    'phoneNumber'
  ), false);
  const collectorDashboardInvalidDate = await request('/api/collector/dashboard?date=not-a-date', {
    authorization: collectorAuth
  });
  assert.equal(collectorDashboardInvalidDate.response.status, 400);

  const collectionId = String(new mongoose.Types.ObjectId());
  const secondId = String(new mongoose.Types.ObjectId());
  const dayUrl = '/api/collector/days/2026-12-01';
  const agentHistoryUrl = '/api/admin/posted-collections?date=2026-12-01';
  const saveDraft = (id, body) => request(`${dayUrl}/entries/${id}`, {
    method: 'PUT',
    authorization: collectorAuth,
    body
  });
  const collectionBody = { subscriberId, amount: '25.50', entryDate: '2026-12-01', note: 'Cash collected', paymentMode: 'cash' };
  assert.equal((await saveDraft(collectionId, { ...collectionBody, paymentMode: 'other' })).response.status, 400);
  assert.equal((await saveDraft(collectionId, collectionBody)).response.status, 200);
  const partialDraftId = String(new mongoose.Types.ObjectId());
  const partialDraft = await saveDraft(partialDraftId, { ...collectionBody, amount: '5.00' });
  assert.equal(partialDraft.response.status, 200, partialDraft.body.error);
  const dailyBalanceUrl = `/api/collector/customers/${subscriberId}/daily-balance`;
  const dailyBalance = (date) => request(`${dailyBalanceUrl}?date=${date}`, { authorization: collectorAuth });
  assert.deepEqual((await dailyBalance('2026-12-01')).body, {
    referenceCents: 3050, postedCents: 0, draftCents: 3050, remainingCents: 0
  });
  assert.equal((await request(`${dayUrl}/entries/${partialDraftId}`, {
    method: 'DELETE', authorization: collectorAuth
  })).response.status, 200);
  const otherCollectorDraftId = String(new mongoose.Types.ObjectId());
  assert.equal((await request(`/api/collector/days/2026-12-02/entries/${otherCollectorDraftId}`, {
    method: 'PUT',
    authorization: `Bearer ${secondCollectorLogin.body.sessionToken}`,
    body: collectionBody
  })).response.status, 200);
  assert.equal((await request(`/api/collector/days/2026-12-02/entries/${otherCollectorDraftId}`, {
    method: 'DELETE',
    authorization: `Bearer ${secondCollectorLogin.body.sessionToken}`
  })).response.status, 200);
  assert.equal((await saveDraft(collectionId, collectionBody)).response.status, 200);
  assert.equal((await saveDraft(secondId, {
    subscriberId, amount: '12.00', entryDate: '2026-11-29', paymentMode: 'online'
  })).response.status, 200);
  assert.equal((await saveDraft(secondId, {
    subscriberId, amount: '15.00', entryDate: '2026-11-29', edit: true
  })).response.status, 200);
  const removableId = String(new mongoose.Types.ObjectId());
  const competingId = String(new mongoose.Types.ObjectId());
  const competingAuth = `Bearer ${secondCollectorLogin.body.sessionToken}`;
  const removablePayment = { subscriberId: otherSubscriberId, amount: '3.00', entryDate: '2026-12-01' };
  const [firstDraft, secondDraft] = await Promise.all([
    saveDraft(removableId, removablePayment),
    request(`${dayUrl}/entries/${competingId}`, {
      method: 'PUT',
      authorization: competingAuth,
      body: { ...removablePayment, entryDate: '2026-11-30' }
    })
  ]);
  assert.deepEqual([firstDraft.response.status, secondDraft.response.status], [200, 200]);
  assert.equal((await request(`${dayUrl}/entries/${removableId}`, {
    method: 'DELETE', authorization: collectorAuth
  })).response.status, 200);
  assert.equal((await request(`${dayUrl}/entries/${competingId}`, {
    method: 'DELETE', authorization: competingAuth
  })).response.status, 200);
  assert.deepEqual((await request(agentHistoryUrl, { cookie: agentCookie })).body.collections, []);
  assert.equal((await request(agentHistoryUrl, { authorization: collectorAuth })).response.status, 403);
  const post = () => request(`${dayUrl}/post`, { method: 'POST', authorization: collectorAuth });
  const [posted, retry] = await Promise.all([post(), post()]);
  assert.equal(posted.response.status, 200);
  assert.equal(retry.body.postedAt, posted.body.postedAt);
  const [report] = (await request(agentHistoryUrl, { cookie: agentCookie })).body.collections;
  assert.equal(report.name, 'Kiran Collector');
  assert.equal(report.totalCents, 4050);
  assert.deepEqual(report.entries.map((entry) => entry.paymentMode), ['cash', 'online']);
  assert.deepEqual(report.entries.map((item) => [item.subscriberName, item.entryDate]), [
    ['Asha Subscriber', '2026-12-01'], ['Asha Subscriber', '2026-11-29']
  ]);
  const secondCollectorAuth = `Bearer ${secondCollectorLogin.body.sessionToken}`;
  const secondCollectorEntryId = String(new mongoose.Types.ObjectId());
  assert.equal((await request(`${dayUrl}/entries/${secondCollectorEntryId}`, {
    method: 'PUT', authorization: secondCollectorAuth,
    body: { subscriberId: thirdSubscriberId, amount: '9.50', entryDate: '2026-11' }
  })).response.status, 200);
  const partialEntryId = String(new mongoose.Types.ObjectId());
  assert.equal((await request(`${dayUrl}/entries/${partialEntryId}`, {
    method: 'PUT', authorization: secondCollectorAuth,
    body: { subscriberId: thirdSubscriberId, amount: '5.00', entryDate: '2026-11-20' }
  })).response.status, 200);
  const balanceUrl = `/api/collector/customers/${thirdSubscriberId}/monthly-balance`;
  const monthlyBalance = (month) => request(`${balanceUrl}?month=${month}`, { authorization: collectorAuth });
  assert.equal((await monthlyBalance('2026-11')).body.remainingCents, null);
  assert.equal((await request(`/api/admin/accounts/${thirdSubscriberId}`, {
    method: 'PATCH', cookie: agentCookie, body: { dailyInstallmentAmount: '20.00' }
  })).response.status, 200);
  assert.deepEqual((await monthlyBalance('2026-11')).body, {
    referenceCents: 2000, postedCents: 0, draftCents: 1450, remainingCents: 550
  });
  assert.equal((await monthlyBalance('2026-12')).body.remainingCents, 2000);
  assert.equal((await request(`${dayUrl}/post`, {
    method: 'POST', authorization: secondCollectorAuth
  })).response.status, 200);
  assert.deepEqual((await monthlyBalance('2026-11')).body, {
    referenceCents: 2000, postedCents: 1450, draftCents: 0, remainingCents: 550
  });

  const allCollectors = await request(agentHistoryUrl, { cookie: agentCookie });
  assert.equal(allCollectors.body.totalCents, 5500);
  assert.equal(allCollectors.body.collections.length, 2);
  const monthlyEntries = allCollectors.body.collections.find((item) => item.collectorId === secondCollectorId).entries;
  assert.deepEqual(monthlyEntries.map((entry) => [entry.installmentFrequency, entry.entryDate, entry.amountCents]), [
    ['monthly', '2026-11-01', 950], ['monthly', '2026-11-01', 500]
  ]);
  for (const [frequency, totalCents, id] of [['daily', 4050, collectorId], ['monthly', 1450, secondCollectorId]]) {
    const filtered = await request(`${agentHistoryUrl}&frequency=${frequency}`, { cookie: agentCookie });
    assert.equal(filtered.response.status, 200);
    assert.equal(filtered.body.totalCents, totalCents);
    assert.deepEqual(filtered.body.collections.map((item) => item.collectorId), [id]);
    assert.ok(filtered.body.collections[0].entries.every((entry) => entry.installmentFrequency === frequency));
  }
  const latestLedger = await request('/api/admin/dashboard', { cookie: agentCookie });
  assert.deepEqual(latestLedger.body.postedCollections.map((card) => ({
    name: card.collectorName, customers: card.customerCount, total: card.totalCents, entries: card.entryIds
  })), [
    { name: 'Meena Collector', customers: 1, total: 1450, entries: [secondCollectorEntryId, partialEntryId] },
    { name: 'Kiran Collector', customers: 1, total: 4050, entries: [collectionId, secondId] }
  ]);
  for (const [search, expectedId] of [
    [' kIrAn ', collectorId], ['col-2002', secondCollectorId], [secondCollectorId, secondCollectorId]
  ]) {
    const filtered = await request(`${agentHistoryUrl}&collector=${encodeURIComponent(search)}`, { cookie: agentCookie });
    assert.equal(filtered.body.totalCents, 5500);
    assert.deepEqual(filtered.body.collections.map((collection) => collection.collectorId), [expectedId]);
  }
  const noMatches = await request(`${agentHistoryUrl}&collector=unknown`, { cookie: agentCookie });
  assert.deepEqual(noMatches.body, { totalCents: 5500, collections: [] });
  const differentDay = await request('/api/admin/posted-collections?date=2026-12-02', { cookie: agentCookie });
  assert.deepEqual(differentDay.body, { totalCents: 0, collections: [] });
  const laterPartialId = String(new mongoose.Types.ObjectId());
  const laterPartialUrl = `/api/collector/days/2026-12-02/entries/${laterPartialId}`;
  assert.equal((await request(laterPartialUrl, {
    method: 'PUT', authorization: secondCollectorAuth,
    body: { subscriberId: thirdSubscriberId, amount: '3.00', entryDate: '2026-11' }
  })).response.status, 200);
  assert.equal((await monthlyBalance('2026-11')).body.remainingCents, 250);
  assert.equal((await request(laterPartialUrl, { method: 'DELETE', authorization: secondCollectorAuth })).response.status, 200);

  const sameDayDashboard = await request('/api/collector/dashboard?date=2026-12-01', {
    authorization: collectorAuth
  });
  assert.equal(sameDayDashboard.response.status, 200);
  assert.ok(sameDayDashboard.body.subscribers.some((item) => item.id === subscriberId));
  assert.equal(sameDayDashboard.body.transactions.length, 2);
  assert.ok(sameDayDashboard.body.transactions.every((entry) => entry.subscriberCode === '01'));
  assert.equal(sameDayDashboard.body.postedAt, posted.body.postedAt);

  const nextDayDashboard = await request('/api/collector/dashboard?date=2026-12-02', {
    authorization: collectorAuth
  });
  assert.equal(nextDayDashboard.body.subscribers.length, sameDayDashboard.body.subscribers.length);
  assert.equal(nextDayDashboard.body.postedAt, null);

  assert.equal((await saveDraft(String(new mongoose.Types.ObjectId()), collectionBody)).response.status, 409);
  assert.equal((await saveDraft(collectionId, { ...collectionBody, edit: true })).response.status, 409);
  assert.equal((await request(`${dayUrl}/entries/${collectionId}`, {
    method: 'DELETE', authorization: collectorAuth
  })).response.status, 409);

  const laterDay = '/api/collector/days/2026-12-02';
  const laterDayEntryId = String(new mongoose.Types.ObjectId());
  assert.equal((await request(`${laterDay}/entries/${laterDayEntryId}`, {
    method: 'PUT', authorization: collectorAuth, body: collectionBody
  })).response.status, 200);
  assert.equal((await request(`${laterDay}/entries/${laterDayEntryId}`, {
    method: 'DELETE', authorization: collectorAuth
  })).response.status, 200);
  const laterDashboard = await request('/api/collector/dashboard?date=2026-12-02', { authorization: collectorAuth });
  assert.deepEqual(laterDashboard.body.transactions, []);

  const future = '2999-01-01';
  const futureEntryId = String(new mongoose.Types.ObjectId());
  assert.equal((await request(`${laterDay}/entries/${futureEntryId}`, {
    method: 'PUT',
    authorization: collectorAuth,
    body: { ...collectionBody, entryDate: future }
  })).response.status, 200);
  assert.equal((await dailyBalance(future)).body.remainingCents, 500);
  assert.equal((await request(`${laterDay}/entries/${futureEntryId}`, {
    method: 'DELETE', authorization: collectorAuth
  })).response.status, 200);
  assert.equal((await request(`/api/collector/days/${future}/entries/${new mongoose.Types.ObjectId()}`, {
    method: 'PUT', authorization: collectorAuth, body: collectionBody
  })).response.status, 400);

  const collectorHistory = await request(
    '/api/collector/history?from=2026-12-01&to=2026-12-01',
    { authorization: collectorAuth }
  );
  assert.equal(collectorHistory.response.status, 200);
  assert.equal(collectorHistory.body.entries.length, 1);
  assert.equal(collectorHistory.body.entries[0].id, collectionId);
  assert.equal(collectorHistory.body.entries[0].subscriberName, 'Asha Subscriber');
  assert.equal(collectorHistory.body.entries[0].subscriberCode, '01');
  assert.equal(collectorHistory.body.entries[0].paymentMode, 'cash');
  const collectionDayHistory = await request(
    '/api/collector/history?dateBasis=collection&from=2026-12-01&to=2026-12-01',
    { authorization: collectorAuth }
  );
  assert.deepEqual(collectionDayHistory.body.entries.map(({ date, collectionDay }) => [date, collectionDay]), [
    ['2026-12-01', '2026-12-01'], ['2026-11-29', '2026-12-01']
  ]);

  const collectorHistoryInvalidRange = await request(
    '/api/collector/history?from=2026-12-02&to=2026-12-01',
    { authorization: collectorAuth }
  );
  assert.equal(collectorHistoryInvalidRange.response.status, 400);
  const collectorCannotViewAgentHistory = await request('/api/admin/history', {
    authorization: collectorAuth
  });
  assert.equal(collectorCannotViewAgentHistory.response.status, 403);

  const collectorCannotEdit = await request(`/api/admin/entries/${collectionId}`, {
    method: 'PATCH',
    authorization: collectorAuth,
    body: { amount: '99.00' }
  });
  assert.equal(collectorCannotEdit.response.status, 403);

  const subscriberLogin = await request('/api/login', {
    method: 'POST',
    body: { role: 'subscriber', code: '001001', pin: '123456' }
  });
  assert.equal(subscriberLogin.response.status, 200);
  const subscriberCookie = subscriberLogin.response.headers.get('set-cookie').split(';')[0];

  const qr = await request('/api/me/payment-qr', { cookie: subscriberCookie });
  assert.equal(qr.response.status, 200);
  assert.equal(qr.body.available, true);
  assert.equal(qr.body.upiId, 'agent@upi');
  assert.equal(qr.body.payeeName, 'Agent Ledger');
  assert.match(qr.body.qrDataUrl, /^data:image\/png;base64,/);
  const collectorQr = await request('/api/collector/payment-qr', { authorization: collectorAuth });
  assert.equal(collectorQr.response.status, 200);
  assert.deepEqual(collectorQr.body, qr.body);
  const unauthorizedQr = await request('/api/collector/payment-qr', { cookie: subscriberCookie });
  assert.equal(unauthorizedQr.response.status, 403);

  const subscriberLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(subscriberLedger.response.status, 200);
  assert.equal(subscriberLedger.body.subscriber.name, 'Asha Subscriber');
  assert.equal(Object.prototype.hasOwnProperty.call(subscriberLedger.body.subscriber, 'phoneNumber'), false);
  assert.equal(subscriberLedger.body.entries.length, 2);
  assert.equal(subscriberLedger.body.entries[0].amountCents, 2550);
  assert.equal(subscriberLedger.body.balanceCents, 0);
  assert.equal(subscriberLedger.body.lifetimeInstallmentCents, 4050);
  const earlierInstallment = subscriberLedger.body.entries.find((entry) => entry.date === '2026-11-29');
  assert.equal(earlierInstallment.collectionDay, '2026-12-01');
  assert.equal(earlierInstallment.collectorName, 'Kiran Collector');
  assert.equal(earlierInstallment.paymentMode, 'online');

  const otherSubscriberLogin = await request('/api/login', {
    method: 'POST',
    body: { role: 'subscriber', code: '2002', pin: '234567' }
  });
  const otherCookie = otherSubscriberLogin.response.headers.get('set-cookie').split(';')[0];
  const otherLedger = await request('/api/me', { cookie: otherCookie });
  assert.equal(otherLedger.response.status, 200);
  assert.equal(otherLedger.body.entries.length, 0);
  assert.equal(otherLedger.body.subscriber.name, 'Ravi Subscriber');

  const subscriberCannotViewAgentHistory = await request('/api/admin/history', {
    cookie: subscriberCookie
  });
  assert.equal(subscriberCannotViewAgentHistory.response.status, 403);
  const subscriberCannotViewCollectorHistory = await request('/api/collector/history', {
    cookie: subscriberCookie
  });
  assert.equal(subscriberCannotViewCollectorHistory.response.status, 403);

  const subscriberCannotSeeCollectorList = await request('/api/collector/dashboard', {
    cookie: subscriberCookie
  });
  assert.equal(subscriberCannotSeeCollectorList.response.status, 403);

  const paymentReport = await request('/api/me/payment-reports', {
    method: 'POST',
    cookie: subscriberCookie,
    body: {
      amount: '40.00',
      date: '2026-12-01',
      paymentReference: '123456789012',
      requestId: crypto.randomUUID()
    }
  });
  assert.equal(paymentReport.response.status, 201);
  const duplicateReport = await request('/api/me/payment-reports', {
    method: 'POST', cookie: otherCookie,
    body: { amount: '40.00', date: '2026-12-01', paymentReference: '123456789012', requestId: crypto.randomUUID() }
  });
  assert.equal(duplicateReport.response.status, 409);
  const agentHistory = await request(
    '/api/admin/history?from=2026-12-01&to=2026-12-01',
    { cookie: agentCookie }
  );
  assert.equal(agentHistory.response.status, 200);
  assert.equal(agentHistory.body.entries.length, 2);
  assert.ok(agentHistory.body.entries.every((entry) => entry.subscriberId === subscriberId));
  assert.ok(agentHistory.body.entries.every((entry) => entry.subscriberCode === '001001'));
  assert.equal(agentHistory.body.entries.find((entry) => entry.source === 'upi').collectionDay, null);
  assert.equal(agentHistory.body.entries.find((entry) => entry.source === 'upi').paymentMode, 'online');
  assert.equal(agentHistory.body.entries.find((entry) => entry.source === 'collector').paymentMode, 'cash');
  const installmentHistory = await request('/api/admin/history?from=2026-11-29&to=2026-11-29', { cookie: agentCookie });
  assert.deepEqual(installmentHistory.body.entries.map(({ date, collectionDay }) => [date, collectionDay]), [
    ['2026-11-29', '2026-12-01']
  ]);
  assert.deepEqual(
    agentHistory.body.entries.map((entry) => entry.source).sort(),
    ['collector', 'upi']
  );
  assert.equal(
    agentHistory.body.entries.find((entry) => entry.source === 'collector').collectorName,
    'Kiran Collector'
  );
  const agentCannotViewCollectorHistory = await request('/api/collector/history', {
    cookie: agentCookie
  });
  assert.equal(agentCannotViewCollectorHistory.response.status, 403);

  const agentHistoryInvalidDate = await request(
    '/api/admin/history?from=2026-02-29&to=2026-03-01',
    { cookie: agentCookie }
  );
  assert.equal(agentHistoryInvalidDate.response.status, 400);
  const reportedLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(reportedLedger.body.entries.length, 3);
  assert.equal(reportedLedger.body.balanceCents, 4000);
  assert.equal(reportedLedger.body.lifetimeInstallmentCents, 8050);
  assert.equal(reportedLedger.body.entries.find((entry) => entry.id === paymentReport.body.id).status, 'Submitted');

  const agentDashboard = await request('/api/admin/dashboard', { cookie: agentCookie });
  assert.equal(agentDashboard.response.status, 200);
  assert.equal(agentDashboard.body.collectors.length, 2);
  assert.equal(
    agentDashboard.body.subscribers.find((item) => item.id === subscriberId).phoneNumber,
    '+91 98765 43212'
  );
  assert.equal(
    agentDashboard.body.collectors.find((item) => item.id === collectorId).phoneNumber,
    '+91 98765 43213'
  );
  assert.equal(Object.hasOwn(
    agentDashboard.body.subscribers.find((item) => item.id === subscriberId), 'collectorId'
  ), false);
  assert.equal(agentDashboard.body.paymentReportedCents, 0);
  assert.equal(agentDashboard.body.submittedCents, 4000);

  const agentCanCorrectCollectorEntry = await request(`/api/admin/entries/${collectionId}`, {
    method: 'PATCH',
    cookie: agentCookie,
    body: { amount: '30.00', date: '2026-11-30', note: 'Corrected by agent', status: 'Submitted' }
  });
  assert.equal(agentCanCorrectCollectorEntry.response.status, 200);
  const correctedLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(correctedLedger.body.balanceCents, 7000);
  assert.equal(correctedLedger.body.entries[1].note, 'Corrected by agent');
  const collectionDateDashboard = await request('/api/collector/dashboard?date=2026-11-30', {
    authorization: collectorAuth
  });
  assert.ok(collectionDateDashboard.body.subscribers.some((item) => item.id === subscriberId));

  const archivedCollection = await request(`/api/admin/entries/${collectionId}`, {
    method: 'DELETE',
    cookie: agentCookie
  });
  assert.equal(archivedCollection.response.status, 200);
  const archivedCollectorHistory = await request(
    '/api/collector/history?from=2026-11-30&to=2026-12-01',
    { authorization: collectorAuth }
  );
  assert.equal(archivedCollectorHistory.response.status, 200);
  assert.equal(archivedCollectorHistory.body.entries.length, 1);
  assert.equal(archivedCollectorHistory.body.entries[0].status, 'Voided');
  assert.equal(archivedCollectorHistory.body.entries[0].archived, true);
  const reopenedCollectionDashboard = await request('/api/collector/dashboard?date=2026-11-30', {
    authorization: collectorAuth
  });
  assert.ok(reopenedCollectionDashboard.body.subscribers.some((item) => item.id === subscriberId));

  const roleChange = await request(`/api/admin/accounts/${collectorId}/role`, {
    method: 'PATCH',
    cookie: agentCookie,
    body: { role: 'subscriber', investmentType: 'Savings plan' }
  });
  assert.equal(roleChange.response.status, 200);
  assert.equal(roleChange.body.account.role, 'subscriber');
  const staleCollectorSession = await request('/api/session', { authorization: collectorAuth });
  assert.equal(staleCollectorSession.body.role, null);

  const removedAccount = await request(`/api/admin/accounts/${otherSubscriberId}`, {
    method: 'DELETE',
    cookie: agentCookie
  });
  assert.equal(removedAccount.response.status, 200);
  assert.equal(removedAccount.body.account.active, false);

  const invalidDate = await request('/api/admin/entries', {
    method: 'POST',
    cookie: agentCookie,
    body: {
      subscriberId,
      amount: '50.00',
      date: '2026-02-29',
      status: 'Submitted',
      requestId: crypto.randomUUID()
    }
  });
  assert.equal(invalidDate.response.status, 400);
});
