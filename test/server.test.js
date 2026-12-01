const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createApp } = require('../server');

test('agent manages ledger entries and subscribers can only read their own', async (t) => {
  const mongo = await MongoMemoryServer.create();
  const connection = await mongoose.createConnection(mongo.getUri()).asPromise();
  const app = createApp({
    connection,
    adminUsername: 'agent',
    adminPassword: 'a-strong-test-password',
    secureCookies: false
  });
  await Promise.all(Object.values(app.locals.models).map((model) => model.init()));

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

  const unauthenticated = await request('/api/admin/dashboard');
  assert.equal(unauthenticated.response.status, 401);

  const nativePreflight = await fetch(origin + '/api/login', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://localhost',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type'
    }
  });
  assert.equal(nativePreflight.status, 204);
  assert.equal(nativePreflight.headers.get('access-control-allow-origin'), 'https://localhost');

  const agentLogin = await request('/api/login', {
    method: 'POST',
    body: { role: 'agent', username: 'agent', password: 'a-strong-test-password' }
  });
  assert.equal(agentLogin.response.status, 200);
  const agentCookie = agentLogin.response.headers.get('set-cookie').split(';')[0];

  async function createSubscriber(name, code, pin) {
    return request('/api/admin/subscribers', {
      method: 'POST',
      cookie: agentCookie,
      body: { name, code, investmentType: 'Savings plan', pin }
    });
  }

  const firstCreated = await createSubscriber('Asha', 'KH-1001', '123456');
  const secondCreated = await createSubscriber('Ravi', 'KH-2002', '654321');
  assert.equal(firstCreated.response.status, 201);
  assert.equal(secondCreated.response.status, 201);

  async function record(subscriberId, amount, status) {
    return request('/api/admin/entries', {
      method: 'POST',
      cookie: agentCookie,
      body: {
        subscriberId,
        amount,
        date: '2026-12-01',
        status,
        note: '',
        requestId: crypto.randomUUID()
      }
    });
  }

  const collected = await record(firstCreated.body.subscriber.id, '125.00', 'Collected');
  const submitted = await record(firstCreated.body.subscriber.id, '10.02', 'Submitted');
  const privateEntry = await record(secondCreated.body.subscriber.id, '999.00', 'Submitted');
  assert.equal(collected.response.status, 201);
  assert.equal(submitted.response.status, 201);
  assert.equal(privateEntry.response.status, 201);

  const subscriberLogin = await request('/api/login', {
    method: 'POST',
    body: { role: 'subscriber', code: 'kh-1001', pin: '123456' }
  });
  assert.equal(subscriberLogin.response.status, 200);
  const subscriberCookie = subscriberLogin.response.headers.get('set-cookie').split(';')[0];

  const ownLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(ownLedger.response.status, 200);
  assert.equal(ownLedger.body.balanceCents, 1002);
  assert.equal(ownLedger.body.entries.length, 2);
  assert.deepEqual(
    ownLedger.body.entries.map((entry) => entry.amountCents).sort((a, b) => a - b),
    [1002, 12500]
  );

  const nativeLogin = await request('/api/login', {
    method: 'POST',
    origin: 'https://localhost',
    body: { role: 'subscriber', code: 'kh-1001', pin: '123456', client: 'android' }
  });
  assert.equal(nativeLogin.response.status, 200);
  assert.equal(nativeLogin.response.headers.get('access-control-allow-origin'), 'https://localhost');
  assert.equal(nativeLogin.response.headers.get('set-cookie'), null);
  const nativeLedger = await request('/api/me', {
    origin: 'https://localhost',
    authorization: `Bearer ${nativeLogin.body.sessionToken}`
  });
  assert.equal(nativeLedger.response.status, 200);
  assert.equal(nativeLedger.body.balanceCents, 1002);

  const subscriberAdminView = await request('/api/admin/dashboard', { cookie: subscriberCookie });
  assert.equal(subscriberAdminView.response.status, 403);

  const subscriberWrite = await request('/api/admin/entries', {
    method: 'POST',
    cookie: subscriberCookie,
    body: {
      subscriberId: firstCreated.body.subscriber.id,
      amount: '50.00',
      date: '2026-12-01',
      status: 'Submitted',
      requestId: crypto.randomUUID()
    }
  });
  assert.equal(subscriberWrite.response.status, 403);

  const invalidDate = await request('/api/admin/entries', {
    method: 'POST',
    cookie: agentCookie,
    body: {
      subscriberId: firstCreated.body.subscriber.id,
      amount: '50.00',
      date: '2026-02-29',
      status: 'Submitted',
      requestId: crypto.randomUUID()
    }
  });
  assert.equal(invalidDate.response.status, 400);

  const updateStatus = await request(`/api/admin/entries/${collected.body.id}/status`, {
    method: 'PATCH',
    cookie: agentCookie,
    body: { status: 'Submitted' }
  });
  assert.equal(updateStatus.response.status, 200);
  const updatedLedger = await request('/api/me', { cookie: subscriberCookie });
  assert.equal(updatedLedger.body.balanceCents, 13502);
});
