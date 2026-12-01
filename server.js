require('dotenv').config();

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const mongoose = require('mongoose');
const helmet = require('helmet');

const SESSION_COOKIE = 'khata_session';
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const VALID_STATUSES = new Set(['Collected', 'Submitted', 'Voided']);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function createModels(connection) {
  const statusHistorySchema = new mongoose.Schema({
    status: { type: String, enum: [...VALID_STATUSES], required: true },
    changedAt: { type: Date, required: true }
  }, { _id: false });

  const subscriberSchema = new mongoose.Schema({
    code: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    investmentType: { type: String, required: true },
    pinSalt: { type: String, required: true, select: false },
    pinHash: { type: String, required: true, select: false },
    active: { type: Boolean, default: true, required: true },
    createdAt: { type: Date, required: true }
  }, { versionKey: false });
  subscriberSchema.index({ name: 1 });

  const entrySchema = new mongoose.Schema({
    requestId: { type: String, required: true, unique: true },
    subscriberId: { type: mongoose.Schema.Types.ObjectId, ref: 'KhataSubscriber', required: true },
    entryDate: { type: String, required: true },
    amountCents: { type: Number, required: true, min: 1 },
    note: { type: String, default: '' },
    createdAt: { type: Date, required: true },
    statusHistory: { type: [statusHistorySchema], required: true }
  }, { versionKey: false });
  entrySchema.index({ subscriberId: 1, entryDate: -1, createdAt: -1 });

  const sessionSchema = new mongoose.Schema({
    tokenHash: { type: String, required: true, unique: true },
    role: { type: String, enum: ['agent', 'subscriber'], required: true },
    subscriberId: { type: mongoose.Schema.Types.ObjectId, ref: 'KhataSubscriber', default: null },
    expiresAt: { type: Date, required: true },
    createdAt: { type: Date, required: true }
  }, { versionKey: false });
  sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  return {
    Subscriber: connection.models.KhataSubscriber ||
      connection.model('KhataSubscriber', subscriberSchema),
    LedgerEntry: connection.models.KhataLedgerEntry ||
      connection.model('KhataLedgerEntry', entrySchema),
    Session: connection.models.KhataSession ||
      connection.model('KhataSession', sessionSchema)
  };
}

async function connectDatabase(uri) {
  if (!uri || !/^mongodb(?:\+srv)?:\/\//i.test(uri)) {
    throw new Error('Set MONGODB_URI to a valid MongoDB connection string before starting the app.');
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
  return mongoose.connection;
}

function hashPin(pin, salt) {
  return crypto.scryptSync(pin, salt, 64, { N: 32768, maxmem: 64 * 1024 * 1024 }).toString('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function constantTimeEqual(left, right) {
  const leftHash = crypto.createHash('sha256').update(String(left)).digest();
  const rightHash = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(leftHash, rightHash);
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = '';
    }
  }
  return cookies;
}

function sessionToken(request) {
  const authorization = request.get('authorization') || '';
  const bearer = /^Bearer ([A-Za-z0-9_-]{40,60})$/.exec(authorization);
  return bearer ? bearer[1] : parseCookies(request.get('cookie'))[SESSION_COOKIE];
}

function setSessionCookie(response, token, secure) {
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_SECONDS}`
  ];
  if (secure) attributes.push('Secure');
  response.setHeader('Set-Cookie', attributes.join('; '));
}

function clearSessionCookie(response, secure) {
  const attributes = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) attributes.push('Secure');
  response.setHeader('Set-Cookie', attributes.join('; '));
}

function parseAmountToCents(value) {
  const amount = String(value == null ? '' : value).trim();
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(amount)) {
    throw new HttpError(400, 'Enter an amount with up to two decimal places.');
  }
  const [whole, fraction = ''] = amount.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new HttpError(400, 'Amount must be greater than zero.');
  }
  return cents;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function safeSubscriber(row) {
  return {
    id: String(row._id),
    code: row.code,
    name: row.name,
    investmentType: row.investmentType,
    active: Boolean(row.active)
  };
}

function asyncRoute(handler) {
  return (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);
}

function createApp(options = {}) {
  const adminUsername = String(options.adminUsername || process.env.ADMIN_USERNAME || 'agent').trim();
  const adminPassword = String(options.adminPassword || process.env.ADMIN_PASSWORD || '');
  if (adminPassword.length < 12) {
    throw new Error('Set ADMIN_PASSWORD to a unique password of at least 12 characters before starting the app.');
  }

  const connection = options.connection || mongoose.connection;
  const models = createModels(connection);
  const secureCookies = options.secureCookies == null
    ? process.env.NODE_ENV === 'production'
    : Boolean(options.secureCookies);
  const allowedOrigin = options.allowedOrigin || process.env.APP_ORIGIN || '';
  const mobileOrigins = (options.mobileOrigins || process.env.MOBILE_APP_ORIGINS || 'https://localhost')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  const allowedOrigins = new Set([allowedOrigin, ...mobileOrigins].filter(Boolean));
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"]
      }
    }
  }));
  app.use(express.json({ limit: '16kb' }));

  app.use('/api', (request, response, next) => {
    const origin = request.get('origin');
    if (origin && allowedOrigins.has(origin)) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Allow-Credentials', 'true');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
      response.vary('Origin');
    }
    if (request.method === 'OPTIONS') {
      if (origin && allowedOrigins.has(origin)) return response.sendStatus(204);
      return next(new HttpError(403, 'Request origin is not allowed.'));
    }
    next();
  });

  const loginAttempts = new Map();
  app.use('/api', (request, response, next) => {
    if (!['POST', 'PATCH', 'DELETE'].includes(request.method)) return next();
    const origin = request.get('origin');
    if (origin) {
      let parsed;
      try {
        parsed = new URL(origin);
      } catch {
        return next(new HttpError(403, 'Request origin is not allowed.'));
      }
      const originAllowed = allowedOrigins.has(origin)
        ? true
        : allowedOrigin
        ? origin === allowedOrigin
        : parsed.host === request.get('host') &&
          (process.env.NODE_ENV !== 'production' || parsed.protocol === 'https:');
      if (!originAllowed) return next(new HttpError(403, 'Request origin is not allowed.'));
    }
    next();
  });

  const requireAuth = asyncRoute(async (request, response, next) => {
    const token = sessionToken(request);
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
      throw new HttpError(401, 'Please sign in to continue.');
    }

    const tokenHash = hashToken(token);
    const session = await models.Session.findOne({ tokenHash }).lean();
    const subscriber = session && session.role === 'subscriber'
      ? await models.Subscriber.findOne({ _id: session.subscriberId, active: true }).select('_id').lean()
      : null;

    if (!session || session.expiresAt.getTime() <= Date.now() ||
        (session.role === 'subscriber' && !subscriber)) {
      await models.Session.deleteOne({ tokenHash });
      clearSessionCookie(response, secureCookies);
      throw new HttpError(401, 'Your session expired. Please sign in again.');
    }

    request.auth = { role: session.role, subscriberId: session.subscriberId, tokenHash };
    next();
  });

  function requireAgent(request, response, next) {
    if (request.auth.role !== 'agent') {
      return next(new HttpError(403, 'Only the agent can change ledger records.'));
    }
    next();
  }

  function requireSubscriber(request, response, next) {
    if (request.auth.role !== 'subscriber') {
      return next(new HttpError(403, 'Sign in with a subscriber account to view this ledger.'));
    }
    next();
  }

  async function getEntryRows(filter = {}) {
    const rows = await models.LedgerEntry.find(filter)
      .sort({ entryDate: -1, createdAt: -1 })
      .lean();
    return rows.map((row) => {
      const latestStatus = row.statusHistory[row.statusHistory.length - 1];
      return {
        id: String(row._id),
        subscriberId: String(row.subscriberId),
        entryDate: row.entryDate,
        amountCents: row.amountCents,
        note: row.note,
        createdAt: row.createdAt,
        status: latestStatus ? latestStatus.status : 'Collected'
      };
    });
  }

  app.post('/api/login', asyncRoute(async (request, response) => {
    const ip = request.ip || 'unknown';
    const now = Date.now();
    const attempts = loginAttempts.get(ip);
    if (attempts && attempts.expiresAt <= now) loginAttempts.delete(ip);
    const activeAttempts = loginAttempts.get(ip);
    if (activeAttempts && activeAttempts.count >= 10) {
      throw new HttpError(429, 'Too many sign-in attempts. Try again in 15 minutes.');
    }

    const body = request.body || {};
    let role;
    let subscriberId = null;
    let validCredentials = false;

    if (body.role === 'agent') {
      role = 'agent';
      validCredentials = constantTimeEqual(body.username || '', adminUsername) &&
        constantTimeEqual(body.password || '', adminPassword);
    } else if (body.role === 'subscriber') {
      role = 'subscriber';
      const code = String(body.code || '').trim().toUpperCase();
      const pin = String(body.pin || '');
      const subscriber = await models.Subscriber.findOne({ code }).select('+pinSalt +pinHash');
      if (subscriber && subscriber.active && /^\d{6,12}$/.test(pin)) {
        validCredentials = constantTimeEqual(hashPin(pin, subscriber.pinSalt), subscriber.pinHash);
        if (validCredentials) subscriberId = subscriber._id;
      }
    } else {
      throw new HttpError(400, 'Choose agent or subscriber sign-in.');
    }

    if (!validCredentials) {
      const previous = loginAttempts.get(ip);
      loginAttempts.set(ip, {
        count: (previous && previous.expiresAt > now ? previous.count : 0) + 1,
        expiresAt: now + 15 * 60 * 1000
      });
      throw new HttpError(401, 'Invalid sign-in details.');
    }

    loginAttempts.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url');
    await models.Session.create({
      tokenHash: hashToken(token),
      role,
      subscriberId,
      expiresAt: new Date(now + SESSION_SECONDS * 1000),
      createdAt: new Date(now)
    });
    if (body.client === 'android') {
      return response.json({ role, sessionToken: token });
    }
    setSessionCookie(response, token, secureCookies);
    response.json({ role });
  }));

  app.post('/api/logout', requireAuth, asyncRoute(async (request, response) => {
    await models.Session.deleteOne({ tokenHash: request.auth.tokenHash });
    clearSessionCookie(response, secureCookies);
    response.json({ ok: true });
  }));

  app.get('/api/session', asyncRoute(async (request, response) => {
    const token = sessionToken(request);
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
      return response.json({ role: null });
    }

    const tokenHash = hashToken(token);
    const session = await models.Session.findOne({ tokenHash }).lean();
    const subscriber = session && session.role === 'subscriber'
      ? await models.Subscriber.findOne({ _id: session.subscriberId, active: true }).select('_id').lean()
      : null;
    if (!session || session.expiresAt.getTime() <= Date.now() ||
        (session.role === 'subscriber' && !subscriber)) {
      await models.Session.deleteOne({ tokenHash });
      clearSessionCookie(response, secureCookies);
      return response.json({ role: null });
    }
    response.json({ role: session.role });
  }));

  app.get('/api/me', requireAuth, asyncRoute(async (request, response, next) => {
    if (request.auth.role === 'agent') return response.json({ role: 'agent' });
    const subscriber = await models.Subscriber.findById(request.auth.subscriberId).lean();
    if (!subscriber || !subscriber.active) {
      return next(new HttpError(401, 'This subscriber account is inactive.'));
    }
    const entries = await getEntryRows({ subscriberId: subscriber._id });
    const balanceCents = entries.reduce(
      (sum, entry) => sum + (entry.status === 'Submitted' ? entry.amountCents : 0),
      0
    );
    response.json({
      role: 'subscriber',
      subscriber: safeSubscriber(subscriber),
      balanceCents,
      entries: entries.map((entry) => ({
        id: entry.id,
        date: entry.entryDate,
        amountCents: entry.amountCents,
        note: entry.note,
        status: entry.status
      }))
    });
  }));

  app.get('/api/admin/dashboard', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const [subscribers, entries] = await Promise.all([
      models.Subscriber.find().sort({ name: 1 }).lean(),
      getEntryRows()
    ]);
    const subscriberById = new Map(subscribers.map((subscriber) => [String(subscriber._id), subscriber]));
    const transactions = entries.map((entry) => {
      const subscriber = subscriberById.get(entry.subscriberId);
      return {
        id: entry.id,
        subscriberId: entry.subscriberId,
        subscriberName: subscriber ? subscriber.name : 'Unknown subscriber',
        subscriberCode: subscriber ? subscriber.code : '',
        date: entry.entryDate,
        amountCents: entry.amountCents,
        note: entry.note,
        status: entry.status
      };
    });
    response.json({
      subscribers: subscribers.map(safeSubscriber),
      transactions,
      submittedCents: transactions.reduce(
        (sum, entry) => sum + (entry.status === 'Submitted' ? entry.amountCents : 0),
        0
      ),
      awaitingCents: transactions.reduce(
        (sum, entry) => sum + (entry.status === 'Collected' ? entry.amountCents : 0),
        0
      )
    });
  }));

  app.post('/api/admin/subscribers', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const body = request.body || {};
    const name = String(body.name || '').trim();
    const code = String(body.code || '').trim().toUpperCase();
    const investmentType = String(body.investmentType || '').trim();
    const pin = String(body.pin || '');
    if (!name || name.length > 100) throw new HttpError(400, 'Name is required (100 characters maximum).');
    if (!/^[A-Z0-9-]{4,24}$/.test(code)) throw new HttpError(400, 'Code must be 4-24 letters, numbers, or hyphens.');
    if (!investmentType || investmentType.length > 80) throw new HttpError(400, 'Investment type is required (80 characters maximum).');
    if (!/^\d{6,12}$/.test(pin)) throw new HttpError(400, 'PIN must contain 6-12 digits.');
    if (await models.Subscriber.exists({ code })) {
      throw new HttpError(409, 'That subscriber code is already in use.');
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const subscriber = await models.Subscriber.create({
      code,
      name,
      investmentType,
      pinSalt: salt,
      pinHash: hashPin(pin, salt),
      active: true,
      createdAt: new Date()
    });
    response.status(201).json({ subscriber: safeSubscriber(subscriber) });
  }));

  app.post('/api/admin/entries', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const body = request.body || {};
    const subscriberId = String(body.subscriberId || '');
    const requestId = String(body.requestId || '');
    const date = body.date;
    const note = String(body.note || '').trim();
    if (!/^[A-Za-z0-9-]{12,64}$/.test(requestId)) throw new HttpError(400, 'Refresh the page and try again.');
    if (!validDate(date)) throw new HttpError(400, 'Choose a valid transaction date.');
    if (note.length > 200) throw new HttpError(400, 'Note must be 200 characters or fewer.');
    const amountCents = parseAmountToCents(body.amount);
    const status = String(body.status || '');
    if (status !== 'Collected' && status !== 'Submitted') {
      throw new HttpError(400, 'Choose Collected or Submitted as the status.');
    }
    if (!mongoose.isValidObjectId(subscriberId) ||
        !await models.Subscriber.exists({ _id: subscriberId, active: true })) {
      throw new HttpError(400, 'Choose an active subscriber.');
    }

    const existing = await models.LedgerEntry.findOne({ requestId }).select('_id').lean();
    if (existing) return response.json({ ok: true, id: String(existing._id) });

    const createdAt = new Date();
    try {
      const entry = await models.LedgerEntry.create({
        requestId,
        subscriberId,
        entryDate: date,
        amountCents,
        note,
        createdAt,
        statusHistory: [{ status, changedAt: createdAt }]
      });
      response.status(201).json({ ok: true, id: String(entry._id) });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const duplicate = await models.LedgerEntry.findOne({ requestId }).select('_id').lean();
      if (!duplicate) throw error;
      response.json({ ok: true, id: String(duplicate._id) });
    }
  }));

  app.patch('/api/admin/entries/:id/status', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const status = String((request.body || {}).status || '');
    if (!VALID_STATUSES.has(status)) throw new HttpError(400, 'Choose a valid status.');
    if (!mongoose.isValidObjectId(request.params.id)) {
      throw new HttpError(404, 'Contribution was not found.');
    }
    const result = await models.LedgerEntry.updateOne(
      { _id: request.params.id },
      { $push: { statusHistory: { status, changedAt: new Date() } } }
    );
    if (!result.matchedCount) throw new HttpError(404, 'Contribution was not found.');
    response.json({ ok: true });
  }));

  app.use(express.static(path.join(__dirname, 'public'), {
    index: 'index.html',
    etag: true,
    maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0
  }));

  app.use('/api', (request, response) => {
    response.status(404).json({ error: 'API route not found.' });
  });

  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    if (error instanceof SyntaxError && Object.prototype.hasOwnProperty.call(error, 'body')) {
      return response.status(400).json({ error: 'Request body must be valid JSON.' });
    }
    const status = Number.isInteger(error.status)
      ? error.status
      : error.code === 11000
      ? 409
      : 500;
    if (status >= 500) console.error(error);
    response.status(status).json({
      error: status >= 500
        ? 'Something went wrong. Please try again.'
        : error.code === 11000
        ? 'That subscriber code is already in use.'
        : error.message
    });
  });

  app.locals.models = models;
  app.locals.connection = connection;
  return app;
}

if (require.main === module) {
  connectDatabase(process.env.MONGODB_URI)
    .then(async () => {
      const app = createApp();
      await Promise.all(Object.values(app.locals.models).map((model) => model.init()));
      const port = Number(process.env.PORT || 3000);
      app.listen(port, '0.0.0.0', () => {
        console.log(`Khata Ledger is running on port ${port}`);
      });
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}

module.exports = { createApp, createModels, connectDatabase };
