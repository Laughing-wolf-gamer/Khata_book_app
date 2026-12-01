require('dotenv').config();

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const mongoose = require('mongoose');
const helmet = require('helmet');
const QRCode = require('qrcode');

const SESSION_COOKIE = 'khata_session';
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const VALID_STATUSES = new Set(['Collected', 'Submitted', 'Voided', 'PaymentReported']);
const ACCOUNT_ROLES = new Set(['subscriber', 'collector']);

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
    role: { type: String, enum: [...ACCOUNT_ROLES], default: 'subscriber', required: true },
    code: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    phoneNumber: { type: String, default: '', maxlength: 24 },
    investmentType: { type: String, default: '' },
    pinSalt: { type: String, select: false },
    pinHash: { type: String, select: false },
    collectorId: { type: mongoose.Schema.Types.ObjectId, ref: 'KhataSubscriber', default: null },
    active: { type: Boolean, default: true, required: true },
    createdAt: { type: Date, required: true }
  }, { versionKey: false });
  subscriberSchema.index({ role: 1, name: 1 });
  subscriberSchema.index({ collectorId: 1, role: 1, active: 1 });

  const entrySchema = new mongoose.Schema({
    requestId: { type: String, required: true, unique: true },
    subscriberId: { type: mongoose.Schema.Types.ObjectId, ref: 'KhataSubscriber', required: true },
    collectorId: { type: mongoose.Schema.Types.ObjectId, ref: 'KhataSubscriber', default: null },
    collectionKey: { type: String, select: false },
    source: { type: String, enum: ['agent', 'collector', 'upi'], default: 'agent', required: true },
    entryDate: { type: String, required: true },
    amountCents: { type: Number, required: true, min: 1 },
    note: { type: String, default: '' },
    paymentReference: { type: String, default: '' },
    createdAt: { type: Date, required: true },
    statusHistory: { type: [statusHistorySchema], required: true },
    deletedAt: { type: Date, default: null }
  }, { versionKey: false });
  entrySchema.index({ subscriberId: 1, entryDate: -1, createdAt: -1 });
  entrySchema.index({ collectorId: 1, entryDate: -1, createdAt: -1 });
  entrySchema.index({ collectionKey: 1 }, { unique: true, sparse: true });

  const sessionSchema = new mongoose.Schema({
    tokenHash: { type: String, required: true, unique: true },
    role: { type: String, enum: ['agent', 'subscriber', 'collector'], required: true },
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

async function normalizeLegacyAccounts(Account) {
  await Account.updateMany({ role: { $exists: false } }, { $set: { role: 'subscriber' } });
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

function parsePhoneNumber(value) {
  const phoneNumber = String(value == null ? '' : value).trim();
  const digitCount = (phoneNumber.match(/\d/g) || []).length;
  if (!phoneNumber) return '';
  if (phoneNumber.length > 24 || !/^\+?[0-9][0-9 ()-]*$/.test(phoneNumber) ||
      digitCount < 7 || digitCount > 15) {
    throw new HttpError(400, 'Enter a valid phone number with 7-15 digits.');
  }
  return phoneNumber;
}

function safeAccount(row) {
  return {
    id: String(row._id),
    role: row.role || 'subscriber',
    code: row.code,
    name: row.name,
    investmentType: row.investmentType || '',
    collectorId: row.collectorId ? String(row.collectorId) : '',
    active: row.active !== false
  };
}

function safeAgentAccount(row) {
  return {
    ...safeAccount(row),
    phoneNumber: row.phoneNumber || ''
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
  const mobileOrigins = (options.mobileOrigins || process.env.MOBILE_APP_ORIGINS || 'http://localhost')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  const allowedOrigins = new Set([allowedOrigin, ...mobileOrigins].filter(Boolean));
  const upiId = String(options.upiId == null ? process.env.UPI_ID || '' : options.upiId).trim();
  const upiPayeeName = String(options.upiPayeeName == null
    ? process.env.UPI_PAYEE_NAME || ''
    : options.upiPayeeName).trim();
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
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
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
    const account = session && ACCOUNT_ROLES.has(session.role)
      ? await models.Subscriber.findOne({
        _id: session.subscriberId,
        role: session.role,
        active: true
      }).select('_id').lean()
      : null;

    if (!session || session.expiresAt.getTime() <= Date.now() ||
        (ACCOUNT_ROLES.has(session.role) && !account)) {
      await models.Session.deleteOne({ tokenHash });
      clearSessionCookie(response, secureCookies);
      throw new HttpError(401, 'Your session expired. Please sign in again.');
    }

    request.auth = {
      role: session.role,
      accountId: session.subscriberId,
      subscriberId: session.subscriberId,
      tokenHash
    };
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

  function requireCollector(request, response, next) {
    if (request.auth.role !== 'collector') {
      return next(new HttpError(403, 'Only the assigned collector can record a collection.'));
    }
    next();
  }
  async function getEntryRows(filter = {}, includeArchived = false) {
    const query = includeArchived ? filter : { deletedAt: null, ...filter };
    const rows = await models.LedgerEntry.find(query)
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
        paymentReference: row.paymentReference || '',
        source: row.source || 'agent',
        collectorId: row.collectorId ? String(row.collectorId) : '',
        archived: Boolean(row.deletedAt),
        createdAt: row.createdAt,
        status: latestStatus ? latestStatus.status : 'Collected'
      };
    });
  }

  function getHistoryDateRange(query) {
    const from = String(query.from || '');
    const to = String(query.to || '');
    if (!from && !to) return null;
    if (!validDate(from) || !validDate(to) || from > to) {
      throw new HttpError(400, 'Choose a valid date range with the start on or before the end.');
    }
    return { $gte: from, $lte: to };
  }

  async function getHistoryRows(request, filter) {
    const entryDate = getHistoryDateRange(request.query);
    const rows = await getEntryRows({
      ...filter,
      ...(entryDate ? { entryDate } : {})
    }, true);
    const subscriberIds = [...new Set(rows.map((row) => row.subscriberId))];
    const subscribers = subscriberIds.length
      ? await models.Subscriber.find({ _id: { $in: subscriberIds } }).select('_id name code').lean()
      : [];
    const collectorIds = [...new Set(rows
      .map((row) => row.collectorId)
      .filter(Boolean))];
    const collectors = collectorIds.length
      ? await models.Subscriber.find({
        _id: { $in: collectorIds },
        role: 'collector'
      }).select('_id name').lean()
      : [];
    const subscriberById = new Map(
      subscribers.map((subscriber) => [String(subscriber._id), subscriber])
    );
    const collectorById = new Map(
      collectors.map((collector) => [String(collector._id), collector])
    );
    return rows.map((row) => {
      const subscriber = subscriberById.get(row.subscriberId);
      const collector = row.collectorId && collectorById.get(row.collectorId);
      return {
        id: row.id,
        subscriberName: subscriber ? subscriber.name : 'Unknown subscriber',
        subscriberCode: subscriber ? subscriber.code : '',
        collectorName: collector ? collector.name : '',
        archived: row.archived,
        date: row.entryDate,
        amountCents: row.amountCents,
        note: row.note,
        paymentReference: row.paymentReference,
        source: row.source,
        status: row.status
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
    } else if (body.role === 'subscriber' || body.role === 'collector') {
      role = body.role;
      const code = String(body.code || '').trim().toUpperCase();
      const pin = String(body.pin || '');
      const account = await models.Subscriber.findOne({ code, role }).select('+pinSalt +pinHash');
      if (account && account.active && account.pinSalt && account.pinHash &&
          /^\d{6,12}$/.test(pin)) {
        validCredentials = constantTimeEqual(hashPin(pin, account.pinSalt), account.pinHash);
        if (validCredentials) subscriberId = account._id;
      }
    } else {
      throw new HttpError(400, 'Choose agent, collector, or subscriber sign-in.');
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
    const account = session && ACCOUNT_ROLES.has(session.role)
      ? await models.Subscriber.findOne({
        _id: session.subscriberId,
        role: session.role,
        active: true
      }).select('_id').lean()
      : null;
    if (!session || session.expiresAt.getTime() <= Date.now() ||
        (ACCOUNT_ROLES.has(session.role) && !account)) {
      await models.Session.deleteOne({ tokenHash });
      clearSessionCookie(response, secureCookies);
      return response.json({ role: null });
    }
    response.json({ role: session.role });
  }));

  app.get('/api/me', requireAuth, requireSubscriber, asyncRoute(async (request, response, next) => {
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
      subscriber: safeAccount(subscriber),
      balanceCents,
      entries: entries.map((entry) => ({
        id: entry.id,
        date: entry.entryDate,
        amountCents: entry.amountCents,
        note: entry.note,
        paymentReference: entry.paymentReference,
        status: entry.status
      }))
    });
  }));

  app.get('/api/me/payment-qr', requireAuth, requireSubscriber, asyncRoute(async (request, response) => {
    if (!upiId || !upiPayeeName) {
      return response.json({ available: false });
    }
    if (!/^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,64}$/.test(upiId)) {
      throw new HttpError(503, 'The agent UPI ID is not configured correctly.');
    }
    const parameters = new URLSearchParams({
      pa: upiId,
      pn: upiPayeeName,
      cu: 'INR'
    });
    const paymentUri = `upi://pay?${parameters.toString()}`;
    const qrDataUrl = await QRCode.toDataURL(paymentUri, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 260
    });
    response.json({ available: true, payeeName: upiPayeeName, qrDataUrl });
  }));

  app.post('/api/me/payment-reports', requireAuth, requireSubscriber, asyncRoute(async (request, response) => {
    if (!upiId || !upiPayeeName) {
      throw new HttpError(503, 'UPI payments are not configured by the agent yet.');
    }
    const body = request.body || {};
    const requestId = String(body.requestId || '');
    const date = body.date;
    const paymentReference = String(body.paymentReference || '').trim();
    if (!/^[A-Za-z0-9-]{12,64}$/.test(requestId)) throw new HttpError(400, 'Refresh the page and try again.');
    if (!validDate(date)) throw new HttpError(400, 'Choose a valid payment date.');
    if (!/^[A-Za-z0-9/-]{6,80}$/.test(paymentReference)) {
      throw new HttpError(400, 'Enter the UPI transaction reference shown by your payment app.');
    }
    const amountCents = parseAmountToCents(body.amount);
    const existing = await models.LedgerEntry.findOne({ requestId })
      .select('_id subscriberId source')
      .lean();
    if (existing) {
      if (String(existing.subscriberId) !== String(request.auth.accountId) || existing.source !== 'upi') {
        throw new HttpError(409, 'This payment report has already been used.');
      }
      return response.json({ ok: true, id: String(existing._id) });
    }

    const createdAt = new Date();
    try {
      const entry = await models.LedgerEntry.create({
        requestId,
        subscriberId: request.auth.accountId,
        source: 'upi',
        entryDate: date,
        amountCents,
        paymentReference,
        note: '',
        createdAt,
        statusHistory: [{ status: 'PaymentReported', changedAt: createdAt }]
      });
      response.status(201).json({ ok: true, id: String(entry._id) });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const duplicate = await models.LedgerEntry.findOne({ requestId })
        .select('_id subscriberId source')
        .lean();
      if (!duplicate || String(duplicate.subscriberId) !== String(request.auth.accountId) ||
          duplicate.source !== 'upi') {
        throw new HttpError(409, 'This payment report has already been used.');
      }
      response.json({ ok: true, id: String(duplicate._id) });
    }
  }));

  app.get('/api/collector/dashboard', requireAuth, requireCollector, asyncRoute(async (request, response) => {
    const date = String(request.query.date || new Date().toISOString().slice(0, 10));
    if (!validDate(date)) throw new HttpError(400, 'Choose a valid collection date.');
    const [collector, assignedSubscribers] = await Promise.all([
      models.Subscriber.findById(request.auth.accountId).select('name code').lean(),
      models.Subscriber.find({
        role: 'subscriber',
        active: true,
        collectorId: request.auth.accountId
      }).sort({ name: 1 }).lean()
    ]);
    const subscriberIds = assignedSubscribers.map((subscriber) => subscriber._id);
    const entries = subscriberIds.length
      ? await getEntryRows({
        subscriberId: { $in: subscriberIds },
        collectorId: request.auth.accountId,
        source: 'collector'
      })
      : [];
    const collectedSubscriberIds = new Set(subscriberIds.length
      ? (await models.LedgerEntry.distinct('subscriberId', {
        source: 'collector',
        entryDate: date,
        deletedAt: null,
        subscriberId: { $in: subscriberIds }
      })).map(String)
      : []);
    const subscriberById = new Map(
      assignedSubscribers.map((subscriber) => [String(subscriber._id), subscriber])
    );
    response.json({
      role: 'collector',
      collector: collector ? { id: String(collector._id), name: collector.name } : null,
      assignedSubscriberCount: assignedSubscribers.length,
      subscribers: assignedSubscribers
        .filter((subscriber) => !collectedSubscriberIds.has(String(subscriber._id)))
        .map(safeAccount),
      transactions: entries.map((entry) => ({
        id: entry.id,
        subscriberId: entry.subscriberId,
        subscriberName: subscriberById.get(entry.subscriberId).name,
        date: entry.entryDate,
        amountCents: entry.amountCents,
        note: entry.note,
        status: entry.status
      }))
    });
  }));

  app.get('/api/collector/history', requireAuth, requireCollector, asyncRoute(async (request, response) => {
    const entries = await getHistoryRows(request, {
      collectorId: request.auth.accountId,
      source: 'collector'
    });
    response.json({ entries });
  }));

  app.post('/api/collector/entries', requireAuth, requireCollector, asyncRoute(async (request, response) => {
    const body = request.body || {};
    const subscriberId = String(body.subscriberId || '');
    const requestId = String(body.requestId || '');
    const date = body.date;
    const note = String(body.note || '').trim();
    if (!/^[A-Za-z0-9-]{12,64}$/.test(requestId)) throw new HttpError(400, 'Refresh the page and try again.');
    if (!validDate(date)) throw new HttpError(400, 'Choose a valid collection date.');
    if (note.length > 200) throw new HttpError(400, 'Note must be 200 characters or fewer.');
    if (body.status && body.status !== 'Collected') {
      throw new HttpError(400, 'Collectors can only record a collection as Collected.');
    }
    const amountCents = parseAmountToCents(body.amount);
    if (!mongoose.isValidObjectId(subscriberId) ||
        !await models.Subscriber.exists({
          _id: subscriberId,
          role: 'subscriber',
          active: true,
          collectorId: request.auth.accountId
        })) {
      throw new HttpError(403, 'This subscriber is not assigned to your collection list.');
    }

    const existing = await models.LedgerEntry.findOne({ requestId })
      .select('_id subscriberId collectorId source')
      .lean();
    if (existing) {
      if (String(existing.subscriberId) !== subscriberId ||
          String(existing.collectorId) !== String(request.auth.accountId) ||
          existing.source !== 'collector') {
        throw new HttpError(409, 'This collection record has already been used.');
      }
      return response.json({ ok: true, id: String(existing._id) });
    }

    const collectionKey = `${subscriberId}:${date}`;
    const existingCollection = await models.LedgerEntry.findOne({
      subscriberId,
      source: 'collector',
      entryDate: date,
      deletedAt: null
    }).select('_id').lean();
    if (existingCollection) {
      throw new HttpError(409, 'A collection is already recorded for this subscriber on this date.');
    }

    const createdAt = new Date();
    try {
      const entry = await models.LedgerEntry.create({
        requestId,
        subscriberId,
        collectorId: request.auth.accountId,
        collectionKey,
        source: 'collector',
        entryDate: date,
        amountCents,
        note,
        createdAt,
        statusHistory: [{ status: 'Collected', changedAt: createdAt }]
      });
      response.status(201).json({ ok: true, id: String(entry._id) });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const duplicate = await models.LedgerEntry.findOne({ requestId })
        .select('_id subscriberId collectorId source')
        .lean();
      if (duplicate) {
        if (String(duplicate.subscriberId) !== subscriberId ||
            String(duplicate.collectorId) !== String(request.auth.accountId) ||
            duplicate.source !== 'collector') {
          throw new HttpError(409, 'This collection record has already been used.');
        }
        return response.json({ ok: true, id: String(duplicate._id) });
      }
      const conflictingCollection = await models.LedgerEntry.findOne({
        collectionKey
      }).select('_id').lean();
      if (conflictingCollection) {
        throw new HttpError(409, 'A collection is already recorded for this subscriber on this date.');
      }
      throw error;
    }
  }));

  app.get('/api/admin/dashboard', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const [subscribers, collectors, entries] = await Promise.all([
      models.Subscriber.find({ role: 'subscriber' }).sort({ name: 1 }).lean(),
      models.Subscriber.find({ role: 'collector' }).sort({ name: 1 }).lean(),
      getEntryRows()
    ]);
    const accountsById = new Map([...subscribers, ...collectors].map((account) => [String(account._id), account]));
    const transactions = entries.map((entry) => {
      const subscriber = accountsById.get(entry.subscriberId);
      return {
        id: entry.id,
        subscriberId: entry.subscriberId,
        subscriberName: subscriber ? subscriber.name : 'Unknown subscriber',
        subscriberCode: subscriber ? subscriber.code : '',
        date: entry.entryDate,
        amountCents: entry.amountCents,
        note: entry.note,
        paymentReference: entry.paymentReference,
        source: entry.source,
        status: entry.status
      };
    });
    response.json({
      subscribers: subscribers.map(safeAgentAccount),
      collectors: collectors.map(safeAgentAccount),
      transactions,
      submittedCents: transactions.reduce(
        (sum, entry) => sum + (entry.status === 'Submitted' ? entry.amountCents : 0),
        0
      ),
      awaitingCents: transactions.reduce(
        (sum, entry) => sum + (entry.status === 'Collected' ? entry.amountCents : 0),
        0
      ),
      paymentReportedCents: transactions.reduce(
        (sum, entry) => sum + (entry.status === 'PaymentReported' ? entry.amountCents : 0),
        0
      )
    });
  }));

  app.get('/api/admin/history', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const entries = await getHistoryRows(request, {});
    response.json({ entries });
  }));

  app.get('/api/admin/collector-lists', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const date = String(request.query.date || '');
    if (date && !validDate(date)) {
      throw new HttpError(400, 'Choose a valid payment date.');
    }
    const [collectors, subscribers] = await Promise.all([
      models.Subscriber.find({ role: 'collector', active: true })
        .select('_id name code')
        .sort({ name: 1 })
        .lean(),
      models.Subscriber.find({
        role: 'subscriber',
        active: true,
        collectorId: { $ne: null }
      }).sort({ name: 1 }).lean()
    ]);
    const subscribersByCollector = new Map(
      collectors.map((collector) => [String(collector._id), []])
    );
    subscribers.forEach((subscriber) => {
      const assigned = subscribersByCollector.get(String(subscriber.collectorId || ''));
      if (assigned) assigned.push(subscriber);
    });
    const collectorIds = collectors.map((collector) => collector._id);
    const subscriberIds = subscribers.map((subscriber) => subscriber._id);
    const latestEntries = collectorIds.length && subscriberIds.length
      ? await models.LedgerEntry.aggregate([
        {
          $match: {
            subscriberId: { $in: subscriberIds },
            source: 'collector',
            deletedAt: null,
            ...(date ? { entryDate: date } : {})
          }
        },
        { $sort: { entryDate: -1, createdAt: -1 } },
        {
          $group: {
            _id: '$subscriberId',
            entry: { $first: '$$ROOT' }
          }
        }
      ])
      : [];
    const entryCollectorIds = [...new Set(latestEntries
      .map(({ entry }) => entry.collectorId && String(entry.collectorId))
      .filter(Boolean))];
    const entryCollectors = entryCollectorIds.length
      ? await models.Subscriber.find({ _id: { $in: entryCollectorIds } }).select('_id name').lean()
      : [];
    const entryCollectorById = new Map(
      entryCollectors.map((entryCollector) => [String(entryCollector._id), entryCollector])
    );
    const collectionBySubscriber = new Map(latestEntries.map(({ _id, entry }) => {
      const latestStatus = entry.statusHistory[entry.statusHistory.length - 1];
      const entryCollector = entry.collectorId && entryCollectorById.get(String(entry.collectorId));
      return [String(_id), {
        amountCents: entry.amountCents,
        status: latestStatus ? latestStatus.status : 'Collected',
        date: entry.entryDate,
        collectorName: entryCollector ? entryCollector.name : ''
      }];
    }));
    response.json({
      collectors: collectors.map((collector) => ({
        id: String(collector._id),
        name: collector.name,
        code: collector.code,
        subscribers: (subscribersByCollector.get(String(collector._id)) || []).map((subscriber) => {
          const entry = collectionBySubscriber.get(String(subscriber._id));
          return {
            id: String(subscriber._id),
            name: subscriber.name,
            code: subscriber.code,
            investmentType: subscriber.investmentType || '',
            collection: entry || null
          };
        })
      }))
    });
  }));

  app.post('/api/admin/subscribers', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const body = request.body || {};
    const name = String(body.name || '').trim();
    const code = String(body.code || '').trim().toUpperCase();
    const investmentType = String(body.investmentType || '').trim();
    const pin = String(body.pin || '');
    const phoneNumber = parsePhoneNumber(body.phoneNumber);
    const collectorId = String(body.collectorId || '');
    if (!name || name.length > 100) throw new HttpError(400, 'Name is required (100 characters maximum).');
    if (!/^[A-Z0-9-]{4,24}$/.test(code)) throw new HttpError(400, 'Code must be 4-24 letters, numbers, or hyphens.');
    if (!investmentType || investmentType.length > 80) throw new HttpError(400, 'Investment type is required (80 characters maximum).');
    if (!/^\d{6,12}$/.test(pin)) throw new HttpError(400, 'PIN must contain 6-12 digits.');
    if (await models.Subscriber.exists({ code })) {
      throw new HttpError(409, 'That account code is already in use.');
    }
    if (collectorId && (!mongoose.isValidObjectId(collectorId) ||
        !await models.Subscriber.exists({ _id: collectorId, role: 'collector', active: true }))) {
      throw new HttpError(400, 'Choose an active collector or leave the subscriber unassigned.');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const subscriber = await models.Subscriber.create({
      role: 'subscriber',
      code,
      name,
      phoneNumber,
      investmentType,
      pinSalt: salt,
      pinHash: hashPin(pin, salt),
      collectorId: collectorId || null,
      active: true,
      createdAt: new Date()
    });
    response.status(201).json({ subscriber: safeAccount(subscriber) });
  }));

  app.post('/api/admin/collectors', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const body = request.body || {};
    const name = String(body.name || '').trim();
    const code = String(body.code || '').trim().toUpperCase();
    const pin = String(body.pin || '');
    const phoneNumber = parsePhoneNumber(body.phoneNumber);
    if (!name || name.length > 100) throw new HttpError(400, 'Name is required (100 characters maximum).');
    if (!/^[A-Z0-9-]{4,24}$/.test(code)) throw new HttpError(400, 'Code must be 4-24 letters, numbers, or hyphens.');
    if (!/^\d{6,12}$/.test(pin)) throw new HttpError(400, 'PIN must contain 6-12 digits.');
    if (await models.Subscriber.exists({ code })) {
      throw new HttpError(409, 'That account code is already in use.');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const collector = await models.Subscriber.create({
      role: 'collector',
      code,
      name,
      phoneNumber,
      investmentType: '',
      pinSalt: salt,
      pinHash: hashPin(pin, salt),
      collectorId: null,
      active: true,
      createdAt: new Date()
    });
    response.status(201).json({ collector: safeAccount(collector) });
  }));

  app.post('/api/admin/collectors/:id/assignments', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const collectorId = String(request.params.id || '');
    const subscriberIds = (request.body || {}).subscriberIds;
    if (!mongoose.isValidObjectId(collectorId)) throw new HttpError(404, 'Collector was not found.');
    if (!Array.isArray(subscriberIds) || subscriberIds.length < 1 || subscriberIds.length > 200) {
      throw new HttpError(400, 'Select between 1 and 200 subscribers.');
    }

    const ids = subscriberIds.map((id) => String(id));
    if (new Set(ids).size !== ids.length || ids.some((id) => !mongoose.isValidObjectId(id))) {
      throw new HttpError(400, 'Subscriber selection is invalid. Refresh and try again.');
    }

    const collector = await models.Subscriber.findOne({
      _id: collectorId,
      role: 'collector',
      active: true
    }).select('_id').lean();
    if (!collector) throw new HttpError(404, 'Active collector was not found.');

    const subscribers = await models.Subscriber.find({
      _id: { $in: ids },
      role: 'subscriber',
      active: true
    }).select('_id collectorId').lean();
    if (subscribers.length !== ids.length) {
      throw new HttpError(400, 'One or more selected subscribers are inactive or unavailable.');
    }

    const toAssign = subscribers
      .filter((subscriber) => String(subscriber.collectorId || '') !== collectorId)
      .map((subscriber) => subscriber._id);
    if (toAssign.length) {
      const result = await models.Subscriber.updateMany(
        { _id: { $in: toAssign }, role: 'subscriber', active: true },
        { $set: { collectorId: collector._id } }
      );
      if (result.matchedCount !== toAssign.length) {
        throw new HttpError(409, 'Some accounts changed during assignment. Refresh and review the collector list.');
      }
    }

    response.json({
      ok: true,
      assignedCount: toAssign.length,
      alreadyAssignedCount: ids.length - toAssign.length
    });
  }));

  app.patch('/api/admin/accounts/:id', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(404, 'Account was not found.');
    const account = await models.Subscriber.findById(request.params.id).select('+pinSalt +pinHash');
    if (!account) throw new HttpError(404, 'Account was not found.');
    const body = request.body || {};

    if (body.name !== undefined) {
      const name = String(body.name || '').trim();
      if (!name || name.length > 100) throw new HttpError(400, 'Name is required (100 characters maximum).');
      account.name = name;
    }
    if (body.code !== undefined) {
      const code = String(body.code || '').trim().toUpperCase();
      if (!/^[A-Z0-9-]{4,24}$/.test(code)) throw new HttpError(400, 'Code must be 4-24 letters, numbers, or hyphens.');
      if (await models.Subscriber.exists({ _id: { $ne: account._id }, code })) {
        throw new HttpError(409, 'That account code is already in use.');
      }
      account.code = code;
    }
    if (body.phoneNumber !== undefined) {
      account.phoneNumber = parsePhoneNumber(body.phoneNumber);
    }
    if (body.role !== undefined) {
      throw new HttpError(400, 'Use the account role endpoint to change roles.');
    }
    if (body.investmentType !== undefined) {
      const investmentType = String(body.investmentType || '').trim();
      if (account.role === 'subscriber' && (!investmentType || investmentType.length > 80)) {
        throw new HttpError(400, 'Investment type is required (80 characters maximum).');
      }
      account.investmentType = investmentType;
    }
    if (body.collectorId !== undefined) {
      const collectorId = String(body.collectorId || '');
      if (account.role !== 'subscriber' && collectorId) {
        throw new HttpError(400, 'Only subscribers can be assigned to a collector.');
      }
      if (collectorId && (!mongoose.isValidObjectId(collectorId) ||
          !await models.Subscriber.exists({ _id: collectorId, role: 'collector', active: true }))) {
        throw new HttpError(400, 'Choose an active collector or clear the assignment.');
      }
      account.collectorId = collectorId || null;
    }
    if (body.pin !== undefined && String(body.pin || '')) {
      const pin = String(body.pin);
      if (!/^\d{6,12}$/.test(pin)) throw new HttpError(400, 'PIN must contain 6-12 digits.');
      const salt = crypto.randomBytes(16).toString('hex');
      account.pinSalt = salt;
      account.pinHash = hashPin(pin, salt);
    }
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') throw new HttpError(400, 'Active must be true or false.');
      account.active = body.active;
    }

    await account.save();
    if (!account.active) {
      await models.Session.deleteMany({ subscriberId: account._id });
      if (account.role === 'collector') {
        await models.Subscriber.updateMany(
          { role: 'subscriber', collectorId: account._id },
          { $set: { collectorId: null } }
        );
      }
    }
    response.json({ account: safeAccount(account) });
  }));

  app.patch('/api/admin/accounts/:id/role', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(404, 'Account was not found.');
    const account = await models.Subscriber.findById(request.params.id);
    if (!account) throw new HttpError(404, 'Account was not found.');
    const role = String((request.body || {}).role || '');
    if (!ACCOUNT_ROLES.has(role)) throw new HttpError(400, 'Choose subscriber or collector as the role.');
    if (role === account.role) return response.json({ account: safeAccount(account) });

    const previousRole = account.role;
    if (role === 'subscriber') {
      const investmentType = String((request.body || {}).investmentType || account.investmentType || '').trim();
      if (!investmentType || investmentType.length > 80) {
        throw new HttpError(400, 'Set an investment type before changing this account to subscriber.');
      }
      account.investmentType = investmentType;
    } else {
      account.investmentType = '';
    }
    account.role = role;
    account.collectorId = null;
    await account.save();
    if (previousRole === 'collector') {
      await models.Subscriber.updateMany(
        { role: 'subscriber', collectorId: account._id },
        { $set: { collectorId: null } }
      );
    }
    await models.Session.deleteMany({ subscriberId: account._id });
    response.json({ account: safeAccount(account) });
  }));

  app.delete('/api/admin/accounts/:id', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(404, 'Account was not found.');
    const account = await models.Subscriber.findByIdAndUpdate(
      request.params.id,
      { $set: { active: false, collectorId: null } },
      { returnDocument: 'after' }
    );
    if (!account) throw new HttpError(404, 'Account was not found.');
    await models.Session.deleteMany({ subscriberId: account._id });
    if (account.role === 'collector') {
      await models.Subscriber.updateMany(
        { role: 'subscriber', collectorId: account._id },
        { $set: { collectorId: null } }
      );
    }
    response.json({ ok: true, account: safeAccount(account) });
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
        !await models.Subscriber.exists({ _id: subscriberId, role: 'subscriber', active: true })) {
      throw new HttpError(400, 'Choose an active subscriber.');
    }

    const existing = await models.LedgerEntry.findOne({ requestId }).select('_id').lean();
    if (existing) return response.json({ ok: true, id: String(existing._id) });

    const createdAt = new Date();
    try {
      const entry = await models.LedgerEntry.create({
        requestId,
        subscriberId,
        source: 'agent',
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

  app.patch('/api/admin/entries/:id', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(404, 'Contribution was not found.');
    const existingEntry = await models.LedgerEntry.findOne({
      _id: request.params.id,
      deletedAt: null
    }).select('subscriberId collectorId source entryDate').lean();
    if (!existingEntry) throw new HttpError(404, 'Contribution was not found.');
    const body = request.body || {};
    const set = {};

    if (body.subscriberId !== undefined) {
      const subscriberId = String(body.subscriberId || '');
      if (!mongoose.isValidObjectId(subscriberId) ||
          !await models.Subscriber.exists({ _id: subscriberId, role: 'subscriber', active: true })) {
        throw new HttpError(400, 'Choose an active subscriber.');
      }
      set.subscriberId = subscriberId;
    }
    if (body.amount !== undefined) set.amountCents = parseAmountToCents(body.amount);
    if (body.date !== undefined) {
      if (!validDate(body.date)) throw new HttpError(400, 'Choose a valid transaction date.');
      set.entryDate = body.date;
    }
    if (body.note !== undefined) {
      const note = String(body.note || '').trim();
      if (note.length > 200) throw new HttpError(400, 'Note must be 200 characters or fewer.');
      set.note = note;
    }
    if (body.paymentReference !== undefined) {
      const reference = String(body.paymentReference || '').trim();
      if (reference.length > 80) throw new HttpError(400, 'Payment reference must be 80 characters or fewer.');
      set.paymentReference = reference;
    }
    if (existingEntry.source === 'collector' && existingEntry.collectorId &&
        (set.subscriberId !== undefined || set.entryDate !== undefined)) {
      const subscriberId = String(set.subscriberId || existingEntry.subscriberId);
      const entryDate = String(set.entryDate || existingEntry.entryDate);
      const conflictingCollection = await models.LedgerEntry.findOne({
        _id: { $ne: request.params.id },
        subscriberId,
        source: 'collector',
        entryDate,
        deletedAt: null
      }).select('_id').lean();
      if (conflictingCollection) {
        throw new HttpError(409, 'A collection is already recorded for this subscriber on this date.');
      }
      set.collectionKey = `${subscriberId}:${entryDate}`;
    }
    const update = {};
    if (Object.keys(set).length) update.$set = set;
    if (body.status !== undefined) {
      const status = String(body.status || '');
      if (!VALID_STATUSES.has(status)) throw new HttpError(400, 'Choose a valid status.');
      update.$push = { statusHistory: { status, changedAt: new Date() } };
    }
    if (!Object.keys(update).length) throw new HttpError(400, 'Choose at least one field to update.');
    let result;
    try {
      result = await models.LedgerEntry.updateOne(
        { _id: request.params.id, deletedAt: null },
        update,
        { runValidators: true }
      );
    } catch (error) {
      if (error.code === 11000 && set.collectionKey) {
        throw new HttpError(409, 'A collection is already recorded for this subscriber on this date.');
      }
      throw error;
    }
    if (!result.matchedCount) throw new HttpError(404, 'Contribution was not found.');
    response.json({ ok: true });
  }));

  app.patch('/api/admin/entries/:id/status', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    const status = String((request.body || {}).status || '');
    if (!VALID_STATUSES.has(status)) throw new HttpError(400, 'Choose a valid status.');
    if (!mongoose.isValidObjectId(request.params.id)) {
      throw new HttpError(404, 'Contribution was not found.');
    }
    const result = await models.LedgerEntry.updateOne(
      { _id: request.params.id, deletedAt: null },
      { $push: { statusHistory: { status, changedAt: new Date() } } }
    );
    if (!result.matchedCount) throw new HttpError(404, 'Contribution was not found.');
    response.json({ ok: true });
  }));

  app.delete('/api/admin/entries/:id', requireAuth, requireAgent, asyncRoute(async (request, response) => {
    if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(404, 'Contribution was not found.');
    const now = new Date();
    const result = await models.LedgerEntry.updateOne(
      { _id: request.params.id, deletedAt: null },
      {
        $set: { deletedAt: now },
        $unset: { collectionKey: 1 },
        $push: { statusHistory: { status: 'Voided', changedAt: now } }
      }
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
        ? 'That account code is already in use.'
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
      await normalizeLegacyAccounts(app.locals.models.Subscriber);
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

module.exports = { createApp, createModels, connectDatabase, normalizeLegacyAccounts };
