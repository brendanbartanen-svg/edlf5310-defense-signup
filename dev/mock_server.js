#!/usr/bin/env node
// Dev mock for the oral-defense sign-up. Serves ../index.html and implements
// the API with ../apps_script/Core.gs (the same file Apps Script runs), an
// in-memory store and a fake calendar.
//
//   node dev/mock_server.js            # http://localhost:8787/?k=test-aaaa
//   PORT=9000 MOCK_NOW=2026-12-01T10:00:00-05:00 node dev/mock_server.js
//
// Dev-only routes:
//   GET  /__noapi/            the page with window.SIGNUP_API = ""
//   GET  /__dev/calendar      recorded calendar calls
//   POST /__dev/control       {fail_calendar, lock_busy, now, reset}
'use strict';

if (require.main === module && !process.env.TZ) process.env.TZ = 'America/New_York';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const CORE_PATH = path.join(ROOT, 'apps_script', 'Core.gs');

/** Load Core.gs into a fresh vm context; returns the context (globals = Core functions). */
function loadCore() {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(CORE_PATH, 'utf8'), ctx, { filename: 'Core.gs' });
  return ctx;
}

const FAKE_ROSTER = [
  { token: 'test-aaaa', first_name: 'Testy', last_name: 'Alpha', email: 'alpha.test@example.com' },
  { token: 'test-bbbb', first_name: 'Mock', last_name: 'Bravo', email: 'bravo.test@example.com' },
  { token: 'test-cccc', first_name: 'Sample', last_name: 'Charlie', email: 'charlie.test@example.com' },
  { token: 'test-dddd', first_name: 'Fake', last_name: 'Delta', email: 'delta.test@example.com' }
];

/** In-memory deps for Core.handleRequest. */
function createMock(opts = {}) {
  const core = opts.core || loadCore();
  const m = {
    core,
    nowValue: opts.now ? new Date(opts.now) : null,
    failCalendar: false,
    lockBusy: false,
    lockHeld: false,
    slots: core.core_generateSlots().map((s) => ({ ...s, status: 'open' })),
    roster: (opts.roster || FAKE_ROSTER).map((r) => ({ ...r })),
    bookings: [],
    logs: [],
    calls: [],
    events: {},
    nextId: 1,
    hooks: {} // tests may set hooks.beforeInsert = fn
  };
  m.deps = {
    now: () => (m.nowValue ? new Date(m.nowValue.getTime()) : new Date(Date.now())),
    props: { ADMIN_KEY: 'dev-admin-key', INSTRUCTOR_EMAIL: 'instructor@example.com', DEFENSE_LOCATION: '' },
    lock: {
      acquire: () => {
        if (m.lockBusy || m.lockHeld) return false;
        m.lockHeld = true;
        return true;
      },
      release: () => { m.lockHeld = false; }
    },
    store: {
      getSlots: () => m.slots.map((r) => ({ ...r })),
      getRoster: () => m.roster.map((r) => ({ ...r })),
      setRoster: (rows) => { m.roster = Array.from(rows, (r) => ({ ...r })); }, // outer-realm array
      getBookings: () => m.bookings.map((r) => ({ ...r })),
      saveBooking: (row) => {
        const i = m.bookings.findIndex((b) => b.token === row.token);
        if (i >= 0) m.bookings[i] = { ...row }; else m.bookings.push({ ...row });
      },
      deleteBooking: (token) => { m.bookings = m.bookings.filter((b) => b.token !== token); },
      log: (action, tok, detail) => { m.logs.push({ timestamp: new Date().toISOString(), action, token: tok, detail }); }
    },
    calendar: {
      insert: (resource) => {
        if (m.hooks.beforeInsert) m.hooks.beforeInsert(resource);
        m.calls.push({ op: 'insert', resource: JSON.parse(JSON.stringify(resource)) });
        if (m.failCalendar) throw new Error('fake calendar failure');
        const id = 'evt' + m.nextId++;
        m.events[id] = JSON.parse(JSON.stringify(resource));
        return id;
      },
      patch: (id, resource) => {
        m.calls.push({ op: 'patch', id, resource: JSON.parse(JSON.stringify(resource)) });
        if (m.failCalendar) throw new Error('fake calendar failure');
        if (!m.events[id]) throw new Error('Not Found');
        Object.assign(m.events[id], JSON.parse(JSON.stringify(resource)));
      },
      remove: (id) => {
        m.calls.push({ op: 'remove', id });
        if (m.failCalendar) throw new Error('fake calendar failure');
        if (!m.events[id]) throw new Error('Not Found');
        delete m.events[id];
      }
    }
  };
  m.handle = (body) => JSON.parse(JSON.stringify(core.handleRequest(body, m.deps)));
  return m;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function createServer(opts = {}) {
  let mock = createMock(opts);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/__noapi/' || p === '/__noapi/index.html')) {
        return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(path.join(ROOT, 'index.html')));
      }
      if (req.method === 'GET' && p === '/config.js') {
        return send(res, 200, 'text/javascript', 'window.SIGNUP_API = location.origin + "/api";\n');
      }
      if (req.method === 'GET' && p === '/__noapi/config.js') {
        return send(res, 200, 'text/javascript', 'window.SIGNUP_API = "";\n');
      }
      if (req.method === 'POST' && p === '/api') {
        const raw = await readBody(req);
        let body;
        try { body = JSON.parse(raw); } catch {
          return send(res, 200, 'application/json', JSON.stringify({ ok: false, error: 'bad_request', message: 'Body must be JSON.' }));
        }
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        return send(res, 200, 'application/json', JSON.stringify(mock.handle(body)));
      }
      if (req.method === 'GET' && p === '/__dev/calendar') {
        return send(res, 200, 'application/json', JSON.stringify({ calls: mock.calls, events: mock.events }));
      }
      if (req.method === 'POST' && p === '/__dev/control') {
        const c = JSON.parse((await readBody(req)) || '{}');
        if (c.reset) mock = createMock(opts);
        if ('fail_calendar' in c) mock.failCalendar = !!c.fail_calendar;
        if ('lock_busy' in c) mock.lockBusy = !!c.lock_busy;
        if ('now' in c) mock.nowValue = c.now ? new Date(c.now) : null;
        return send(res, 200, 'application/json', JSON.stringify({ ok: true }));
      }
      return send(res, 404, 'text/plain', 'not found');
    } catch (e) {
      return send(res, 500, 'application/json', JSON.stringify({ ok: false, error: 'server_error', message: String(e.message) }));
    }
  });
  server.getMock = () => mock;
  return server;
}

module.exports = { loadCore, createMock, createServer, FAKE_ROSTER };

if (require.main === module) {
  const port = Number(process.env.PORT || 8787);
  const server = createServer({ now: process.env.MOCK_NOW || null });
  server.listen(port, '127.0.0.1', () => {
    console.log(`mock sign-up on http://127.0.0.1:${port}/?k=test-aaaa  (TZ=${process.env.TZ}, now=${process.env.MOCK_NOW || 'real'})`);
    console.log('tokens: ' + FAKE_ROSTER.map((r) => r.token).join(', ') + '  admin key: dev-admin-key');
  });
}
