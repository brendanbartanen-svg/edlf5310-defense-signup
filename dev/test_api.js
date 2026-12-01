// Drives the mock server's API over HTTP.  Run: TZ=America/New_York node --test dev/
'use strict';

if (process.env.TZ !== 'America/New_York' || new Date(2026, 11, 16).getTimezoneOffset() !== 300) {
  throw new Error('Run tests with TZ=America/New_York (got TZ=' + process.env.TZ + ').');
}

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('./mock_server.js');

let server, base;

test.before(async () => {
  server = createServer({ now: '2026-12-01T10:00:00-05:00', delayMs: 5 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => new Promise((r) => server.close(r)));
test.beforeEach(() => control({ reset: true }));

async function api(body) {
  const r = await fetch(base + '/api', {
    method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body)
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/json/);
  return r.json();
}
async function control(c) {
  const r = await fetch(base + '/__dev/control', { method: 'POST', body: JSON.stringify(c) });
  return r.json();
}
async function calendar() { return (await fetch(base + '/__dev/calendar')).json(); }
const slots = (st) => st.days.flatMap((d) => d.slots);

test('serves the page, a config pointing at itself, and the no-API variant', async () => {
  const page = await (await fetch(base + '/?k=test-aaaa')).text();
  assert.match(page, /<h1>Oral defense sign-up<\/h1>/);
  assert.match(await (await fetch(base + '/config.js')).text(), /location\.origin \+ "\/api"/);
  assert.match(await (await fetch(base + '/__noapi/config.js')).text(), /SIGNUP_API = ""/);
});

test('state over HTTP: shape, ISO UTC instants, 69 slots, 6 days', async () => {
  const st = await api({ action: 'state', k: 'test-aaaa' });
  assert.equal(st.ok, true);
  assert.deepEqual(st.rules, { lead_hours: 12, tz: 'America/New_York', registration_deadline: '2026-12-08T14:00:00.000Z', registration_open: true, allow_moves_after_deadline: true });
  assert.deepEqual(st.student, { first_name: 'Testy', email: 'alpha.test@example.com' });
  assert.equal(st.booking, null);
  assert.deepEqual(st.days.map((d) => d.date), ['2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
  assert.equal(slots(st).length, 69);
  for (const s of slots(st)) {
    for (const k of ['start', 'end', 'trial_open', 'trial_due']) assert.match(s[k], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(s.status, 'open');
  }
  assert.match(st.now, /Z$/);
});

test('book, move, cancel over HTTP with calendar calls recorded', async () => {
  let r = await api({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  assert.equal(r.ok, true);
  assert.equal(r.booking.slot_id, '2026-12-16T12:00');
  assert.equal(r.booking.trial_open, '2026-12-13T23:00:00.000Z');
  let cal = await calendar();
  assert.deepEqual(cal.calls.map((c) => c.op), ['insert', 'insert']);

  r = await api({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-11T10:00' });
  assert.equal(r.booking.slot_id, '2026-12-11T10:00');
  cal = await calendar();
  assert.deepEqual(cal.calls.map((c) => c.op), ['insert', 'insert', 'patch', 'patch']);

  r = await api({ action: 'cancel', k: 'test-aaaa' });
  assert.equal(r.booking, null);
  cal = await calendar();
  assert.deepEqual(cal.calls.map((c) => c.op), ['insert', 'insert', 'patch', 'patch', 'remove', 'remove']);
  assert.deepEqual(cal.events, {});
});

test('four tokens racing for one slot over HTTP: exactly one wins', async () => {
  const tokens = ['test-aaaa', 'test-bbbb', 'test-cccc', 'test-dddd'];
  const results = await Promise.all(tokens.map((k) => api({ action: 'book', k, slot_id: '2026-12-15T09:00' })));
  const winners = results.filter((r) => r.ok);
  assert.equal(winners.length, 1);
  assert.ok(results.filter((r) => !r.ok).every((r) => r.error === 'slot_taken'));
  const ab = await api({ action: 'admin_bookings', key: 'dev-admin-key' });
  assert.equal(ab.bookings.length, 1);
  assert.equal(ab.unbooked_tokens.length, 3);
});

test('fifteen-ish simultaneous bookings of different slots all succeed', async () => {
  const roster = Array.from({ length: 15 }, (_, i) => ({
    token: 'load-' + String(i).padStart(2, '0'), first_name: 'Load', last_name: 'T' + i, email: `load${i}@example.com`
  }));
  assert.equal((await api({ action: 'admin_set_roster', key: 'dev-admin-key', roster })).count, 15);
  const st = await api({ action: 'state', k: 'load-00' });
  const ids = slots(st).slice(0, 15).map((s) => s.id);
  const res = await Promise.all(roster.map((r, i) => api({ action: 'book', k: r.token, slot_id: ids[i] })));
  assert.ok(res.every((r) => r.ok && r.booking.invites === 'sent'));
  const cal = await calendar();
  assert.equal(cal.calls.filter((c) => c.op === 'insert').length, 30);
});

test('second student sees the slot as taken; errors over HTTP', async () => {
  await api({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  const st = await api({ action: 'state', k: 'test-bbbb' });
  assert.equal(slots(st).find((s) => s.id === '2026-12-16T12:00').status, 'taken');
  assert.ok(!JSON.stringify(st).includes('test-aaaa'));
  assert.ok(!JSON.stringify(st).includes('alpha.test@example.com'));
  assert.equal((await api({ action: 'state', k: 'bogus' })).error, 'unknown_link');
  const bad = await fetch(base + '/api', { method: 'POST', body: 'not json' });
  assert.equal((await bad.json()).error, 'bad_request');
});

test('lead time and lock with MOCK now moved', async () => {
  await api({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  await control({ now: '2026-12-13T07:00:00-05:00' });
  const st = await api({ action: 'state', k: 'test-aaaa' });
  assert.equal(st.booking.locked, true);
  assert.equal(slots(st).find((s) => s.id === '2026-12-15T09:00').status, 'closed');
  assert.equal(slots(st).find((s) => s.id === '2026-12-17T09:00').status, 'open');
  assert.equal((await api({ action: 'cancel', k: 'test-aaaa' })).error, 'booking_locked');
  assert.equal((await api({ action: 'book', k: 'test-bbbb', slot_id: '2026-12-17T09:00' })).error, 'registration_closed');
  await control({ now: '2026-12-08T08:00:00-05:00' }); // before the registration deadline
  assert.equal((await api({ action: 'book', k: 'test-bbbb', slot_id: '2026-12-11T09:00' })).error, 'slot_closed');
});

test('calendar failure switch: ok with warning, then admin retry', async () => {
  await control({ fail_calendar: true });
  const r = await api({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  assert.equal(r.ok, true);
  assert.equal(r.warning, 'invites_pending');
  assert.equal(r.booking.invites, 'error');
  await control({ fail_calendar: false });
  const rr = await api({ action: 'admin_retry_invites', key: 'dev-admin-key' });
  assert.equal(rr.sent, 1);
  assert.equal((await api({ action: 'state', k: 'test-aaaa' })).booking.invites, 'sent');
});

test('busy when the lock cannot be had', async () => {
  await control({ lock_busy: true });
  assert.equal((await api({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' })).error, 'busy');
});

test('admin over HTTP: wrong key forbidden, mark synced makes canvas_ready', async () => {
  assert.deepEqual(
    (({ ok, error }) => ({ ok, error }))(await api({ action: 'admin_bookings', key: 'wrong' })),
    { ok: false, error: 'forbidden' });
  await api({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  const ms = await api({ action: 'admin_mark_synced', key: 'dev-admin-key', synced: [{ token: 'test-aaaa', slot_id: '2026-12-16T12:00' }] });
  assert.equal(ms.updated, 1);
  assert.equal((await api({ action: 'state', k: 'test-aaaa' })).booking.canvas_ready, true);
});
