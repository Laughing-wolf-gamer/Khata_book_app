require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const express = require('express');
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

function createDatabase(dbPath) {
  const resolvedPath = path.resolve(dbPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const db = new Database(resolvedPath);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS subscribers (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL COLLATE NOCASE UNIQUE,
      name TEXT NOT NULL,
      investment_type TEXT NOT NULL,
      pin_salt TEXT NOT NULL,
      pin_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
      entry_date TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS entry_status_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL REFERENCES ledger_entries(id),
      status TEXT NOT NULL CHECK (status IN ('Collected', 'Submitted', 'Voided')),
      changed_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS ledger_entries_subscriber_date
      ON ledger_entries(subscriber_id, entry_date DESC);
    CREATE INDEX IF NOT EXISTS entry_status_events_latest
      ON entry_status_events(entry_id, id DESC);

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('agent', 'subscriber')),
      subscriber_id TEXT REFERENCES subscribers(id),
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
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
    id: row.id,
    code: row.code,
    name: row.name,
    investmentType: row.investment_type,
    active: Boolean(row.active)
  };
}

function createApp(options = {}) {
  const adminUsername = String(options.adminUsername || process.env.ADMIN_USERNAME || 'agent').trim();
  const adminPassword = String(options.adminPassword || process.env.ADMIN_PASSWORD || '');
  if (adminPassword.length < 12) {
    throw new Error('Set ADMIN_PASSWORD to a unique password of at least 12 characters before starting the app.');
  }

  const db = options.db || createDatabase(options.dbPath || process.env.DB_PATH || './data/khata.sqlite');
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

  function requireAuth(request, response, next) {
    const authorization = request.get('authorization') || '';
    const bearer = /^Bearer ([A-Za-z0-9_-]{40,60})$/.exec(authorization);
    const token = bearer ? bearer[1] : parseCookies(request.get('cookie'))[SESSION_COOKIE];
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
      return next(new HttpError(401, 'Please sign in to continue.'));
    }

    const tokenHash = hashToken(token);
    const session = db.prepare(`
      SELECT sessions.role, sessions.subscriber_id, sessions.expires_at,
             subscribers.active AS subscriber_active
      FROM sessions
      LEFT JOIN subscribers ON subscribers.id = sessions.subscriber_id
      WHERE sessions.token_hash = ?
    `).get(tokenHash);

    if (!session || session.expires_at <= Date.now() ||
        (session.role === 'subscriber' && !session.subscriber_active)) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      clearSessionCookie(response, secureCookies);
      return next(new HttpError(401, 'Your session expired. Please sign in again.'));
    }

    request.auth = { role: session.role, subscriberId: session.subscriber_id, tokenHash };
    next();
  }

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

  function getEntryRows(whereSql = '', parameters = []) {
    return db.prepare(`
      SELECT entries.id, entries.subscriber_id, entries.entry_date, entries.amount_cents,
             entries.note, entries.created_at,
             (SELECT status FROM entry_status_events
              WHERE entry_id = entries.id ORDER BY id DESC LIMIT 1) AS status
      FROM ledger_entries AS entries
      ${whereSql}
      ORDER BY entries.entry_date DESC, entries.created_at DESC
    `).all(...parameters);
  }

  app.post('/api/login', (request, response, next) => {
    try {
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
        const subscriber = db.prepare(
          'SELECT id, pin_salt, pin_hash, active FROM subscribers WHERE code = ?'
        ).get(code);
        if (subscriber && subscriber.active && /^\d{6,12}$/.test(pin)) {
          validCredentials = constantTimeEqual(hashPin(pin, subscriber.pin_salt), subscriber.pin_hash);
          if (validCredentials) subscriberId = subscriber.id;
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
      db.prepare(
        'INSERT INTO sessions (token_hash, role, subscriber_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(hashToken(token), role, subscriberId, now + SESSION_SECONDS * 1000, new Date(now).toISOString());
      if (body.client === 'android') {
        response.json({ role, sessionToken: token });
      } else {
        setSessionCookie(response, token, secureCookies);
        response.json({ role });
      }
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/logout', requireAuth, (request, response) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(request.auth.tokenHash);
    clearSessionCookie(response, secureCookies);
    response.json({ ok: true });
  });

  app.get('/api/session', (request, response) => {
    const authorization = request.get('authorization') || '';
    const bearer = /^Bearer ([A-Za-z0-9_-]{40,60})$/.exec(authorization);
    const token = bearer ? bearer[1] : parseCookies(request.get('cookie'))[SESSION_COOKIE];
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
      return response.json({ role: null });
    }

    const tokenHash = hashToken(token);
    const session = db.prepare(`
      SELECT sessions.role, sessions.expires_at, subscribers.active AS subscriber_active
      FROM sessions
      LEFT JOIN subscribers ON subscribers.id = sessions.subscriber_id
      WHERE sessions.token_hash = ?
    `).get(tokenHash);
    if (!session || session.expires_at <= Date.now() ||
        (session.role === 'subscriber' && !session.subscriber_active)) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      clearSessionCookie(response, secureCookies);
      return response.json({ role: null });
    }
    response.json({ role: session.role });
  });

  app.get('/api/me', requireAuth, (request, response, next) => {
    if (request.auth.role === 'agent') return response.json({ role: 'agent' });
    const subscriber = db.prepare('SELECT * FROM subscribers WHERE id = ?').get(request.auth.subscriberId);
    if (!subscriber || !subscriber.active) return next(new HttpError(401, 'This subscriber account is inactive.'));
    const entries = getEntryRows('WHERE entries.subscriber_id = ?', [subscriber.id]);
    const balanceCents = entries.reduce((sum, entry) => sum + (entry.status === 'Submitted' ? entry.amount_cents : 0), 0);
    response.json({
      role: 'subscriber',
      subscriber: safeSubscriber(subscriber),
      balanceCents,
      entries: entries.map((entry) => ({
        id: entry.id,
        date: entry.entry_date,
        amountCents: entry.amount_cents,
        note: entry.note,
        status: entry.status || 'Collected'
      }))
    });
  });

  app.get('/api/admin/dashboard', requireAuth, requireAgent, (request, response) => {
    const subscribers = db.prepare('SELECT * FROM subscribers ORDER BY name COLLATE NOCASE').all();
    const entries = getEntryRows();
    const transactions = entries.map((entry) => {
      const subscriber = subscribers.find((item) => item.id === entry.subscriber_id);
      return {
        id: entry.id,
        subscriberId: entry.subscriber_id,
        subscriberName: subscriber ? subscriber.name : 'Unknown subscriber',
        subscriberCode: subscriber ? subscriber.code : '',
        date: entry.entry_date,
        amountCents: entry.amount_cents,
        note: entry.note,
        status: entry.status || 'Collected'
      };
    });
    response.json({
      subscribers: subscribers.map(safeSubscriber),
      transactions,
      submittedCents: transactions.reduce((sum, entry) => sum + (entry.status === 'Submitted' ? entry.amountCents : 0), 0),
      awaitingCents: transactions.reduce((sum, entry) => sum + (entry.status === 'Collected' ? entry.amountCents : 0), 0)
    });
  });

  app.post('/api/admin/subscribers', requireAuth, requireAgent, (request, response, next) => {
    try {
      const body = request.body || {};
      const name = String(body.name || '').trim();
      const code = String(body.code || '').trim().toUpperCase();
      const investmentType = String(body.investmentType || '').trim();
      const pin = String(body.pin || '');
      if (!name || name.length > 100) throw new HttpError(400, 'Name is required (100 characters maximum).');
      if (!/^[A-Z0-9-]{4,24}$/.test(code)) throw new HttpError(400, 'Code must be 4-24 letters, numbers, or hyphens.');
      if (!investmentType || investmentType.length > 80) throw new HttpError(400, 'Investment type is required (80 characters maximum).');
      if (!/^\d{6,12}$/.test(pin)) throw new HttpError(400, 'PIN must contain 6-12 digits.');
      if (db.prepare('SELECT 1 FROM subscribers WHERE code = ?').get(code)) {
        throw new HttpError(409, 'That subscriber code is already in use.');
      }

      const id = crypto.randomUUID();
      const salt = crypto.randomBytes(16).toString('hex');
      const pinHash = hashPin(pin, salt);
      const createdAt = new Date().toISOString();
      db.prepare(`
        INSERT INTO subscribers (id, code, name, investment_type, pin_salt, pin_hash, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      `).run(id, code, name, investmentType, salt, pinHash, createdAt);
      response.status(201).json({ subscriber: safeSubscriber({ id, code, name, investment_type: investmentType, active: 1 }) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/admin/entries', requireAuth, requireAgent, (request, response, next) => {
    try {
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
      const subscriber = db.prepare('SELECT id FROM subscribers WHERE id = ? AND active = 1').get(subscriberId);
      if (!subscriber) throw new HttpError(400, 'Choose an active subscriber.');

      const existing = db.prepare('SELECT id FROM ledger_entries WHERE request_id = ?').get(requestId);
      if (existing) return response.json({ ok: true, id: existing.id });

      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      db.transaction(() => {
        db.prepare(`
          INSERT INTO ledger_entries (id, request_id, subscriber_id, entry_date, amount_cents, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, requestId, subscriberId, date, amountCents, note, createdAt);
        db.prepare(
          'INSERT INTO entry_status_events (entry_id, status, changed_at) VALUES (?, ?, ?)'
        ).run(id, status, createdAt);
      })();
      response.status(201).json({ ok: true, id });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/entries/:id/status', requireAuth, requireAgent, (request, response, next) => {
    try {
      const status = String((request.body || {}).status || '');
      if (!VALID_STATUSES.has(status)) throw new HttpError(400, 'Choose a valid status.');
      const entry = db.prepare('SELECT id FROM ledger_entries WHERE id = ?').get(request.params.id);
      if (!entry) throw new HttpError(404, 'Contribution was not found.');
      db.prepare(
        'INSERT INTO entry_status_events (entry_id, status, changed_at) VALUES (?, ?, ?)'
      ).run(entry.id, status, new Date().toISOString());
      response.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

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
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error(error);
    response.status(status).json({
      error: status >= 500 ? 'Something went wrong. Please try again.' : error.message
    });
  });

  app.locals.db = db;
  return app;
}

if (require.main === module) {
  try {
    const app = createApp();
    const port = Number(process.env.PORT || 3000);
    app.listen(port, '0.0.0.0', () => {
      console.log(`Khata Ledger is running on port ${port}`);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createApp, createDatabase };
