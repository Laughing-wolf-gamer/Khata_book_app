const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createApp, normalizeLegacyAccounts } = require('../server');

test('agent, collector, subscriber, and UPI-report permissions are isolated', async (t) => {
  const mongo = await MongoMemoryServer.create();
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

  async function createSubscriber(name, code, pin, assignedCollectorId, phoneNumber = '') {
    return request('/api/admin/subscribers', {
      method: 'POST',
      cookie: agentCookie,
      body: {
        name,
        code,
        pin,
        phoneNumber,
        investmentType: 'Savings plan',
        ...(assignedCollectorId ? { collectorId: assignedCollectorId } : {})
      }
    });
  }

  const assignedSubscriber = await createSubscriber(
    'Asha Subscriber',
    'SUB-1001',
    '123456',
    collectorId,
    '+91 98765 43210'
  );
  const unassignedSubscriber = await createSubscriber('Ravi Subscriber', 'SUB-2002', '234567');
  const secondUnassignedSubscriber = await createSubscriber('Mina Subscriber', 'SUB-3003', '345678');
  assert.equal(assignedSubscriber.response.status, 201);
  assert.equal(unassignedSubscriber.response.status, 201);
  assert.equal(secondUnassignedSubscriber.response.status, 201);
  const subscriberId = assignedSubscriber.body.subscriber.id;
  const otherSubscriberId = unassignedSubscriber.body.subscriber.id;
  const secondUnassignedSubscriberId = secondUnassignedSubscriber.body.subscriber.id;

  const invalidPhone = await createSubscriber('Bad Phone', 'SUB-4004', '456789', '', '123');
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

  const bulkAssignment = await request(`/api/admin/collectors/${collectorId}/assignments`, {
    method: 'POST',
    cookie: agentCookie,
    body: { subscriberIds: [otherSubscriberId] }
  });
  assert.equal(bulkAssignment.response.status, 200);
  assert.equal(bulkAssignment.body.assignedCount, 1);
  assert.equal(bulkAssignment.body.alreadyAssignedCount, 0);

  const existingAssignments = await request(`/api/admin/collectors/${collectorId}/assignments`, {
    method: 'POST',
    cookie: agentCookie,
    body: { subscriberIds: [subscriberId, otherSubscriberId] }
  });
  assert.equal(existingAssignments.response.status, 200);
  assert.equal(existingAssignments.body.assignedCount, 0);
  assert.equal(existingAssignments.body.alreadyAssignedCount, 2);

  const reassignment = await request(`/api/admin/collectors/${secondCollectorId}/assignments`, {
    method: 'POST',
    cookie: agentCookie,
    body: { subscriberIds: [otherSubscriberId] }
  });
  assert.equal(reassignment.response.status, 200);
  assert.equal(reassignment.body.assignedCount, 1);

  const invalidBulkAssignment = await request(`/api/admin/collectors/${collectorId}/assignments`, {
    method: 'POST',
    cookie: agentCookie,
    body: { subscriberIds: [secondUnassignedSubscriberId, 'invalid-id'] }
  });
  assert.equal(invalidBulkAssignment.response.status, 400);

  const collectorLogin = await request('/api/login', {
    method: 'POST',
    origin: 'https://localhost',
    body: { role: 'collector', code: 'COL-1001', pin: '654321', client: 'android' }
  });
  assert.equal(collectorLogin.response.status, 200);
  assert.equal(collectorLogin.response.headers.get('access-control-allow-origin'), 'https://localhost');
  const collectorAuth = `Bearer ${collectorLogin.body.sessionToken}`;

  const collectorCannotBulkAssign = await request(`/api/admin/collectors/${collectorId}/assignments`, {
    method: 'POST',
    authorization: collectorAuth,
    body: { subscriberIds: [secondUnassignedSubscriberId] }
  });
  assert.equal(collectorCannotBulkAssign.response.status, 403);

  const collectorDashboard = await request('/api/collector/dashboard?date=2026-12-01', {
    authorization: collectorAuth
  });
  assert.equal(collectorDashboard.response.status, 200);
  assert.deepEqual(collectorDashboard.body.subscribers.map((item) => item.name), ['Asha Subscriber']);
  assert.equal(Object.prototype.hasOwnProperty.call(collectorDashboard.body.collector, 'phoneNumber'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(
    collectorDashboard.body.subscribers[0],
    'phoneNumber'
  ), false);
  const collectorDashboardInvalidDate = await request('/api/collector/dashboard?date=not-a-date', {
    authorization: collectorAuth
  });
  assert.equal(collectorDashboardInvalidDate.response.status, 400);

  const agentCollectorLists = await request('/api/admin/collector-lists', { cookie: agentCookie });
  assert.equal(agentCollectorLists.response.status, 200);
  assert.equal(agentCollectorLists.body.collectors.length, 2);
  const kiranList = agentCollectorLists.body.collectors.find((item) => item.id === collectorId);
  assert.equal(kiranList.subscribers.length, 1);
  assert.equal(kiranList.subscribers[0].name, 'Asha Subscriber');
  assert.equal(kiranList.subscribers[0].collection, null);

  const collectionIdempotencyKey = crypto.randomUUID();
  const collection = await request('/api/collector/entries', {
    method: 'POST',
    authorization: collectorAuth,
    body: {
      subscriberId,
      amount: '25.50',
      date: '2026-12-01',
      note: 'Cash collected',
      status: 'Collected',
      requestId: collectionIdempotencyKey
    }
  });
  assert.equal(collection.response.status, 201);

  const updatedAgentCollectorLists = await request('/api/admin/collector-lists', {
    cookie: agentCookie
  });
  const updatedKiranList = updatedAgentCollectorLists.body.collectors.find(
    (item) => item.id === collectorId
  );
  assert.deepEqual(updatedKiranList.subscribers[0].collection, {
    amountCents: 2550,
    status: 'Collected',
    date: '2026-12-01',
    collectorName: 'Kiran Collector'
  });
  const dateSpecificCollectorLists = await request(
    '/api/admin/collector-lists?date=2026-12-02',
    { cookie: agentCookie }
  );
  assert.equal(dateSpecificCollectorLists.response.status, 200);
  const dateSpecificKiranList = dateSpecificCollectorLists.body.collectors.find(
    (item) => item.id === collectorId
  );
  assert.equal(dateSpecificKiranList.subscribers[0].collection, null);
  const invalidCollectorListDate = await request(
    '/api/admin/collector-lists?date=not-a-date',
    { cookie: agentCookie }
  );
  assert.equal(invalidCollectorListDate.response.status, 400);
  const collectorCannotViewAgentLists = await request('/api/admin/collector-lists', {
    authorization: collectorAuth
  });
  assert.equal(collectorCannotViewAgentLists.response.status, 403);

  const sameDayDashboard = await request('/api/collector/dashboard?date=2026-12-01', {
    authorization: collectorAuth
  });
  assert.equal(sameDayDashboard.response.status, 200);
  assert.equal(sameDayDashboard.body.assignedSubscriberCount, 1);
  assert.equal(sameDayDashboard.body.subscribers.length, 0);
  assert.equal(sameDayDashboard.body.transactions.length, 1);

  const nextDayDashboard = await request('/api/collector/dashboard?date=2026-12-02', {
    authorization: collectorAuth
  });
  assert.equal(nextDayDashboard.body.subscribers.length, 1);

  const duplicateCollection = await request('/api/collector/entries', {
    method: 'POST',
    authorization: collectorAuth,
    body: {
      subscriberId,
      amount: '25.50',
      date: '2026-12-01',
      requestId: crypto.randomUUID()
    }
  });
  assert.equal(duplicateCollection.response.status, 409);

  const collectorHistory = await request(
    '/api/collector/history?from=2026-12-01&to=2026-12-01',
    { authorization: collectorAuth }
  );
  assert.equal(collectorHistory.response.status, 200);
  assert.equal(collectorHistory.body.entries.length, 1);
  assert.equal(collectorHistory.body.entries[0].id, collection.body.id);
  assert.equal(collectorHistory.body.entries[0].subscriberName, 'Asha Subscriber');

  const collectorHistoryInvalidRange = await request(
    '/api/collector/history?from=2026-12-02&to=2026-12-01',
    { authorization: collectorAuth }
  );
  assert.equal(collectorHistoryInvalidRange.response.status, 400);
  const collectorCannotViewAgentHistory = await request('/api/admin/history', {
    authorization: collectorAuth
  });
  assert.equal(collectorCannotViewAgentHistory.response.status, 403);

  const unassignedCollection = await request('/api/collector/entries', {
    method: 'POST',
    authorization: collectorAuth,
    body: {
      subscriberId: secondUnassignedSubscriberId,
      amount: '25.50',
      date: '2026-12-01',
      requestId: crypto.randomUUID()
    }
  });
  assert.equal(unassignedCollection.response.status, 403);

  const collectorCannotEdit = await request(`/api/admin/entries/${collection.body.id}`, {
    method: 'PATCH',
    authorization: collectorAuth,
    body: { amount: '99.00' }
  });
  assert.equal(collectorCannotEdit.response.status, 403);

  const subscriberLogin = await request('/api/login', {
    method: 'POST',
    body: { role: 'subscriber', code: 'sub-1001', pin: '123456' }
  });
  assert.equal(subscriberLogin.response.status, 200);
  const subscriberCookie = subscriberLogin.response.headers.get('set-cookie').split(';')[0];

  const qr = await request('/api/me/payment-qr', { cookie: subscriberCookie });
  assert.equal(qr.response.status, 200);
  assert.equal(qr.body.available, true);
  assert.equal(qr.body.payeeName, 'Agent Ledger');
  assert.match(qr.body.qrDataUrl, /^data:image\/png;base64,/);

  const subscriberLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(subscriberLedger.response.status, 200);
  assert.equal(subscriberLedger.body.subscriber.name, 'Asha Subscriber');
  assert.equal(Object.prototype.hasOwnProperty.call(subscriberLedger.body.subscriber, 'phoneNumber'), false);
  assert.equal(subscriberLedger.body.entries.length, 1);
  assert.equal(subscriberLedger.body.entries[0].amountCents, 2550);
  assert.equal(subscriberLedger.body.balanceCents, 0);

  const otherSubscriberLogin = await request('/api/login', {
    method: 'POST',
    body: { role: 'subscriber', code: 'SUB-2002', pin: '234567' }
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
  const agentHistory = await request(
    '/api/admin/history?from=2026-12-01&to=2026-12-01',
    { cookie: agentCookie }
  );
  assert.equal(agentHistory.response.status, 200);
  assert.equal(agentHistory.body.entries.length, 2);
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
  assert.equal(reportedLedger.body.entries.length, 2);
  assert.equal(reportedLedger.body.balanceCents, 0);
  assert.equal(reportedLedger.body.entries[0].status, 'PaymentReported');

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
  assert.equal(
    agentDashboard.body.subscribers.find((item) => item.id === otherSubscriberId).collectorId,
    secondCollectorId
  );
  assert.equal(agentDashboard.body.paymentReportedCents, 4000);
  const agentCanVerify = await request(`/api/admin/entries/${paymentReport.body.id}/status`, {
    method: 'PATCH',
    cookie: agentCookie,
    body: { status: 'Submitted' }
  });
  assert.equal(agentCanVerify.response.status, 200);
  const verifiedLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(verifiedLedger.body.balanceCents, 4000);

  const agentCanCorrectCollectorEntry = await request(`/api/admin/entries/${collection.body.id}`, {
    method: 'PATCH',
    cookie: agentCookie,
    body: { amount: '30.00', date: '2026-11-30', note: 'Corrected by agent', status: 'Submitted' }
  });
  assert.equal(agentCanCorrectCollectorEntry.response.status, 200);
  const correctedLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(correctedLedger.body.balanceCents, 7000);
  assert.equal(correctedLedger.body.entries[1].note, 'Corrected by agent');
  const latestAgentCollectorLists = await request('/api/admin/collector-lists', {
    cookie: agentCookie
  });
  const latestKiranEntry = latestAgentCollectorLists.body.collectors
    .find((item) => item.id === collectorId)
    .subscribers[0].collection;
  assert.deepEqual(latestKiranEntry, {
    amountCents: 3000,
    status: 'Submitted',
    date: '2026-11-30',
    collectorName: 'Kiran Collector'
  });
  const collectionDateDashboard = await request('/api/collector/dashboard?date=2026-11-30', {
    authorization: collectorAuth
  });
  assert.equal(collectionDateDashboard.body.subscribers.length, 0);

  const archivedCollection = await request(`/api/admin/entries/${collection.body.id}`, {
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
  assert.equal(reopenedCollectionDashboard.body.subscribers.length, 1);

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
