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
    body: { name: 'Kiran Collector', code: 'COL-1001', pin: '654321' }
  });
  assert.equal(collectorCreated.response.status, 201);
  const collectorId = collectorCreated.body.collector.id;

  async function createSubscriber(name, code, pin, assignedCollectorId) {
    return request('/api/admin/subscribers', {
      method: 'POST',
      cookie: agentCookie,
      body: {
        name,
        code,
        pin,
        investmentType: 'Savings plan',
        ...(assignedCollectorId ? { collectorId: assignedCollectorId } : {})
      }
    });
  }

  const assignedSubscriber = await createSubscriber('Asha Subscriber', 'SUB-1001', '123456', collectorId);
  const unassignedSubscriber = await createSubscriber('Ravi Subscriber', 'SUB-2002', '234567');
  assert.equal(assignedSubscriber.response.status, 201);
  assert.equal(unassignedSubscriber.response.status, 201);
  const subscriberId = assignedSubscriber.body.subscriber.id;
  const otherSubscriberId = unassignedSubscriber.body.subscriber.id;

  const collectorLogin = await request('/api/login', {
    method: 'POST',
    origin: 'https://localhost',
    body: { role: 'collector', code: 'COL-1001', pin: '654321', client: 'android' }
  });
  assert.equal(collectorLogin.response.status, 200);
  assert.equal(collectorLogin.response.headers.get('access-control-allow-origin'), 'https://localhost');
  const collectorAuth = `Bearer ${collectorLogin.body.sessionToken}`;

  const collectorDashboard = await request('/api/collector/dashboard', {
    authorization: collectorAuth
  });
  assert.equal(collectorDashboard.response.status, 200);
  assert.deepEqual(collectorDashboard.body.subscribers.map((item) => item.name), ['Asha Subscriber']);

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

  const unassignedCollection = await request('/api/collector/entries', {
    method: 'POST',
    authorization: collectorAuth,
    body: {
      subscriberId: otherSubscriberId,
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
  const reportedLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(reportedLedger.body.entries.length, 2);
  assert.equal(reportedLedger.body.balanceCents, 0);
  assert.equal(reportedLedger.body.entries[0].status, 'PaymentReported');

  const agentDashboard = await request('/api/admin/dashboard', { cookie: agentCookie });
  assert.equal(agentDashboard.response.status, 200);
  assert.equal(agentDashboard.body.collectors.length, 1);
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
