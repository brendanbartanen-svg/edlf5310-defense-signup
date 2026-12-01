// Unit tests of apps_script/Core.gs.  Run: TZ=America/New_York node --test dev/
'use strict';

if (process.env.TZ !== 'America/New_York' || new Date(2026, 11, 16).getTimezoneOffset() !== 300) {
  throw new Error('Run tests with TZ=America/New_York (got TZ=' + process.env.TZ + '). ' +
    'Core.gs date math uses the runtime zone, as Apps Script uses the script zone.');
}

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadCore, createMock } = require('./mock_server.js');

const ET = (s) => new Date(s + '-05:00'); // Eastern standard time instant
const EARLY = '2026-12-01T10:00:00-05:00';

function fresh(now = EARLY) { return createMock({ now }); }
function setNow(m, s) { m.nowValue = new Date(s); }
function allSlots(state) { return state.days.flatMap((d) => d.slots); }
function slot(state, id) { return allSlots(state).find((s) => s.id === id); }

test('slot generation: counts per day and blocked ranges (30-minute slots)', () => {
  const core = loadCore();
  assert.equal(core.CONFIG.SLOT_STEP_MIN, 30);
  assert.equal(core.CONFIG.DEFENSE_MIN, 30);
  const slots = core.core_generateSlots();
  const perDay = {};
  for (const s of slots) perDay[s.slot_id.slice(0, 10)] = (perDay[s.slot_id.slice(0, 10)] || 0) + 1;
  assert.deepEqual(perDay, {
    '2026-12-11': 11, '2026-12-14': 10, '2026-12-15': 10,
    '2026-12-16': 14, '2026-12-17': 10, '2026-12-18': 14
  });
  assert.equal(slots.length, 69);
  const ids = new Set(slots.map((s) => s.slot_id));
  assert.ok(slots.every((s) => /:(00|30)$/.test(s.slot_id)));
  // first/last of an unblocked day
  assert.ok(ids.has('2026-12-16T09:00') && ids.has('2026-12-16T15:30') && !ids.has('2026-12-16T16:00'));
  // Dec 14 11:00-13:00: 10:30 span ends at 11:00 (kept); 11:00..12:30 dropped; 13:00 kept
  assert.ok(ids.has('2026-12-14T10:30') && ids.has('2026-12-14T13:00'));
  for (const t of ['11:00', '11:30', '12:00', '12:30']) assert.ok(!ids.has('2026-12-14T' + t), t);
  // Dec 11 14:15-15:15: 14:00 overlaps (span to 14:30); 15:00 overlaps; 15:30 kept
  for (const t of ['14:00', '14:30', '15:00']) assert.ok(!ids.has('2026-12-11T' + t), t);
  assert.ok(ids.has('2026-12-11T13:30') && ids.has('2026-12-11T15:30'));
  // Dec 15 12:00-13:00 and 13:30-14:30; 13:00 span ends at 13:30 (kept)
  for (const t of ['12:00', '12:30', '13:30', '14:00']) assert.ok(!ids.has('2026-12-15T' + t), t);
  assert.ok(ids.has('2026-12-15T11:30') && ids.has('2026-12-15T13:00') && ids.has('2026-12-15T14:30'));
  // Dec 17 same as Dec 14
  assert.ok(!ids.has('2026-12-17T11:00') && !ids.has('2026-12-17T12:30') && ids.has('2026-12-17T13:00'));
  // end_local is start + 30
  assert.equal(slots.find((s) => s.slot_id === '2026-12-16T12:00').end_local, '2026-12-16T12:30');
});

test('Dec 16 example: opens Sun Dec 13 6:00 pm, due Tue Dec 15 6:00 pm, change deadline Sun 6:00 am', () => {
  const core = loadCore();
  const t = core.core_slotTimes('2026-12-16T12:00');
  assert.equal(t.open.getTime(), ET('2026-12-13T18:00:00').getTime());
  assert.equal(t.due.getTime(), ET('2026-12-15T18:00:00').getTime());
  assert.equal(t.due.getTime() - t.open.getTime(), 48 * 3600 * 1000);
  assert.equal(t.deadline.getTime(), ET('2026-12-13T06:00:00').getTime());
  assert.equal(t.end.getTime(), ET('2026-12-16T12:30:00').getTime());
  assert.equal(t.open.getDay(), 0); // Sunday
  assert.equal(core.core_fmtHuman(t.due), 'Tue, Dec 15, 6:00 pm');
});

test('Dec 11 edge: opens Tue Dec 8 6:00 pm, after TRIAL_POSTED, so offered', () => {
  const m = fresh();
  const t = m.core.core_slotTimes('2026-12-11T09:00');
  assert.equal(t.open.getTime(), ET('2026-12-08T18:00:00').getTime());
  assert.equal(t.due.getTime(), ET('2026-12-10T18:00:00').getTime());
  const st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(st.days[0].date, '2026-12-11');
  assert.equal(st.days[0].slots.length, 11);
  assert.equal(slot(st, '2026-12-11T09:00').status, 'open');
});

test('TRIAL_POSTED check drops slots whose Trial would open before it', () => {
  const core = loadCore();
  core.CONFIG.TRIAL_POSTED = '2026-12-08T19:00';
  const ids = core.core_generateSlots().map((s) => s.slot_id);
  assert.ok(!ids.some((id) => id.startsWith('2026-12-11')));
  assert.equal(ids.length, 69 - 11);
});

test('Dec 18 defense is due Thu Dec 17 6:00 pm with no hard stop', () => {
  const core = loadCore();
  assert.equal(core.CONFIG.TRIAL_HARD_STOP, null);
  const t = core.core_slotTimes('2026-12-18T15:30');
  assert.equal(t.due.getTime(), ET('2026-12-17T18:00:00').getTime());
  assert.equal(t.open.getTime(), ET('2026-12-15T18:00:00').getTime());
});

test('TRIAL_HARD_STOP set: due = min(due, hard stop)', () => {
  const core = loadCore();
  core.CONFIG.TRIAL_HARD_STOP = '2026-12-16T12:00';
  assert.equal(core.core_slotTimes('2026-12-18T09:00').due.getTime(), ET('2026-12-16T12:00:00').getTime());
  assert.equal(core.core_slotTimes('2026-12-16T09:00').due.getTime(), ET('2026-12-15T18:00:00').getTime());
  core.CONFIG.TRIAL_HARD_STOP = 'nonsense';
  assert.throws(() => core.core_slotTimes('2026-12-16T09:00'));
});

test('parseLocal rejects malformed and impossible ids', () => {
  const core = loadCore();
  for (const s of ['2026-12-16 12:00', '2026-12-16T25:00', '2026-02-30T09:00', '', null, 5]) {
    assert.equal(core.core_parseLocal(s), null, String(s));
  }
});

test('lead time: open/closed boundary at exactly 12 hours before Trial opens', () => {
  const m = fresh('2026-12-08T06:00:00-05:00'); // Dec 11 opens Dec 8 18:00
  let st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(slot(st, '2026-12-11T09:00').status, 'open');
  setNow(m, '2026-12-08T06:00:01-05:00');
  st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(slot(st, '2026-12-11T09:00').status, 'closed');
  assert.equal(slot(st, '2026-12-14T09:00').status, 'open');
  const r = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-11T09:00' });
  assert.equal(r.error, 'slot_closed');
  assert.equal(m.bookings.length, 0);
});

test('book: creates booking, two calendar events, correct resources', () => {
  const m = fresh();
  const r = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  assert.equal(r.ok, true);
  assert.equal(r.warning, undefined);
  assert.deepEqual(r.booking, {
    slot_id: '2026-12-16T12:00',
    defense_start: '2026-12-16T17:00:00.000Z',
    defense_end: '2026-12-16T17:30:00.000Z',
    trial_open: '2026-12-13T23:00:00.000Z',
    trial_due: '2026-12-15T23:00:00.000Z',
    change_deadline: '2026-12-13T11:00:00.000Z',
    locked: false,
    invites: 'sent',
    canvas_ready: false
  });
  assert.equal(slot(r, '2026-12-16T12:00').status, 'mine');
  const ins = m.calls.filter((c) => c.op === 'insert');
  assert.equal(ins.length, 2);
  const [def, acc] = ins.map((c) => c.resource);
  assert.equal(def.summary, 'EDLF 5310 oral defense: Testy Alpha');
  assert.equal(def.location, 'Ridley 262');
  assert.equal(def.description, 'Oral defense of your Expert Trial acceptance memo, in person in Ridley 262. ' +
    'To change this time, use your sign-up link. Changes close 12 hours before your Trial opens.');
  assert.equal(def.start.dateTime, '2026-12-16T17:00:00.000Z');
  assert.equal(def.end.dateTime, '2026-12-16T17:30:00.000Z');
  assert.equal(def.start.timeZone, 'America/New_York');
  assert.deepEqual(def.attendees, [{ email: 'alpha.test@example.com' }, { email: 'instructor@example.com' }]);
  assert.equal(acc.summary, 'EDLF 5310 Expert Trial opens: Testy Alpha (due Tue, Dec 15, 6:00 pm)');
  assert.equal(acc.description, 'Your Expert Trial opens on Canvas at this time and is due Tue, Dec 15, 6:00 pm. ' +
    'Your oral defense is Wed, Dec 16, 12:00 pm.');
  assert.equal(acc.start.dateTime, '2026-12-13T23:00:00.000Z');
  assert.equal(acc.end.dateTime, '2026-12-13T23:15:00.000Z');
  assert.equal(acc.transparency, 'transparent');
  assert.deepEqual(acc.reminders, { useDefault: false, overrides: [] });
  assert.deepEqual(def.attendees, acc.attendees);
  const b = m.bookings[0];
  assert.equal(b.invites, 'sent');
  assert.ok(b.defense_event_id && b.access_event_id);
  assert.equal(m.logs.find((l) => l.action === 'book').token, 'test');
});

test('booking the same slot again is a no-op', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  const n = m.calls.length;
  const r = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  assert.equal(r.ok, true);
  assert.equal(m.calls.length, n);
});

test('move: one booking per token, events patched not duplicated', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  const before = { ...m.bookings[0] };
  const r = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-18T09:00' });
  assert.equal(r.ok, true);
  assert.equal(m.bookings.length, 1);
  assert.equal(m.bookings[0].slot_id, '2026-12-18T09:00');
  assert.equal(m.bookings[0].booked_at, before.booked_at);
  assert.equal(m.bookings[0].defense_event_id, before.defense_event_id);
  const patches = m.calls.filter((c) => c.op === 'patch');
  assert.equal(patches.length, 2);
  assert.equal(m.calls.filter((c) => c.op === 'insert').length, 2);
  assert.equal(m.events[before.access_event_id].summary, 'EDLF 5310 Expert Trial opens: Testy Alpha (due Thu, Dec 17, 6:00 pm)');
  assert.equal(slot(r, '2026-12-16T12:00').status, 'open');
  assert.equal(slot(r, '2026-12-18T09:00').status, 'mine');
});

test('cancel: deletes booking and both events', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  const ids = [m.bookings[0].defense_event_id, m.bookings[0].access_event_id];
  const r = m.handle({ action: 'cancel', k: 'test-aaaa' });
  assert.equal(r.ok, true);
  assert.equal(r.booking, null);
  assert.equal(m.bookings.length, 0);
  assert.deepEqual(m.calls.filter((c) => c.op === 'remove').map((c) => c.id), ids);
  assert.deepEqual(m.events, {});
  // cancelling with no booking is harmless
  assert.equal(m.handle({ action: 'cancel', k: 'test-aaaa' }).ok, true);
});

test('lock after the change deadline: no move, no cancel, state says locked', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  setNow(m, '2026-12-13T06:00:00-05:00');
  assert.equal(m.handle({ action: 'state', k: 'test-aaaa' }).booking.locked, false);
  setNow(m, '2026-12-13T06:00:01-05:00');
  const st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(st.booking.locked, true);
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-18T09:00' }).error, 'booking_locked');
  assert.equal(m.handle({ action: 'cancel', k: 'test-aaaa' }).error, 'booking_locked');
  assert.equal(m.bookings[0].slot_id, '2026-12-16T12:00');
});

test('a slot holds one student; taken shows as taken to others', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  const r = m.handle({ action: 'book', k: 'test-bbbb', slot_id: '2026-12-16T12:00' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'slot_taken');
  const st = m.handle({ action: 'state', k: 'test-bbbb' });
  assert.equal(slot(st, '2026-12-16T12:00').status, 'taken');
  assert.equal(st.booking, null);
});

test('race: second booking arriving during the first one\'s calendar phase loses', () => {
  const m = fresh();
  let inner = null;
  m.hooks.beforeInsert = () => {
    if (inner) return;
    m.hooks.beforeInsert = null;
    // The lock must be free here: calendar work happens outside it.
    assert.equal(m.lockHeld, false);
    inner = m.core.handleRequest({ action: 'book', k: 'test-bbbb', slot_id: '2026-12-16T12:00' }, m.deps);
  };
  const outer = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  assert.equal(outer.ok, true);
  assert.equal(inner.error, 'slot_taken');
  assert.equal(m.bookings.length, 1);
  assert.equal(m.bookings[0].token, 'test-aaaa');
});

test('race: cancel during the booking\'s calendar phase removes the stale events', () => {
  const m = fresh();
  let fired = false;
  m.hooks.beforeInsert = () => {
    if (fired) return;
    fired = true;
    m.core.handleRequest({ action: 'cancel', k: 'test-aaaa' }, m.deps);
  };
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  assert.equal(m.bookings.length, 0);
  assert.deepEqual(m.events, {});
  assert.ok(m.logs.some((l) => l.action === 'stale_events'));
});

test('busy: lock unavailable returns busy and writes nothing', () => {
  const m = fresh();
  m.lockBusy = true;
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' }).error, 'busy');
  assert.equal(m.handle({ action: 'cancel', k: 'test-aaaa' }).error, 'busy');
  assert.equal(m.bookings.length, 0);
  assert.equal(m.handle({ action: 'state', k: 'test-aaaa' }).ok, true); // reads need no lock
});

test('calendar failure: booking stands, invites error, warning, retry fixes it', () => {
  const m = fresh();
  m.failCalendar = true;
  const r = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  assert.equal(r.ok, true);
  assert.equal(r.warning, 'invites_pending');
  assert.equal(r.booking.invites, 'error');
  assert.equal(m.bookings[0].invites, 'error');
  assert.match(m.bookings[0].invite_error, /fake calendar failure/);
  assert.equal(m.lockHeld, false);
  // still failing
  let rr = m.handle({ action: 'admin_retry_invites', key: 'dev-admin-key' });
  assert.deepEqual([rr.attempted, rr.sent, rr.failed.length], [1, 0, 1]);
  m.failCalendar = false;
  rr = m.handle({ action: 'admin_retry_invites', key: 'dev-admin-key' });
  assert.deepEqual([rr.ok, rr.attempted, rr.sent], [true, 1, 1]);
  assert.equal(m.bookings[0].invites, 'sent');
  assert.equal(m.bookings[0].invite_error, '');
  assert.equal(Object.keys(m.events).length, 2);
  const st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(st.booking.invites, 'sent');
  assert.equal(st.warning, undefined);
});

test('calendar failure on cancel: booking is still cancelled', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  m.failCalendar = true;
  const r = m.handle({ action: 'cancel', k: 'test-aaaa' });
  assert.equal(r.ok, true);
  assert.equal(m.bookings.length, 0);
  assert.ok(m.logs.some((l) => l.action === 'calendar_remove_error'));
});

test('state leaks no other student\'s data', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-bbbb', slot_id: '2026-12-16T12:00' });
  m.handle({ action: 'book', k: 'test-cccc', slot_id: '2026-12-16T12:30' });
  const st = m.handle({ action: 'state', k: 'test-aaaa' });
  const text = JSON.stringify(st);
  for (const r of m.roster.filter((x) => x.token !== 'test-aaaa')) {
    for (const v of [r.token, r.first_name, r.last_name, r.email]) assert.ok(!text.includes(v), 'leaked ' + v);
  }
  assert.ok(!text.includes('Alpha')); // own last name is not needed either
  assert.ok(!text.includes('evt'));   // no event ids
  assert.deepEqual(Object.keys(st).sort(), ['booking', 'days', 'now', 'ok', 'rules', 'student']);
  assert.deepEqual(Object.keys(st.student).sort(), ['email', 'first_name']);
  assert.deepEqual(Object.keys(slot(st, '2026-12-16T12:00')).sort(), ['end', 'id', 'start', 'status', 'trial_due', 'trial_open']);
  assert.equal(slot(st, '2026-12-16T12:00').status, 'taken');
  // book/cancel responses carry the same shape
  const b = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T13:00' });
  assert.ok(!JSON.stringify(b).includes('test-bbbb'));
});

test('unknown link and bad requests', () => {
  const m = fresh();
  assert.equal(m.handle({ action: 'state', k: 'nope' }).error, 'unknown_link');
  assert.equal(m.handle({ action: 'state' }).error, 'unknown_link');
  assert.equal(m.handle({ action: 'book', k: 'nope', slot_id: '2026-12-16T12:00' }).error, 'unknown_link');
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa' }).error, 'bad_request');
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-14T11:00' }).error, 'slot_unknown');
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: 'garbage' }).error, 'slot_unknown');
  assert.equal(m.handle({ action: 'fly', k: 'test-aaaa' }).error, 'bad_request');
  assert.equal(m.handle(null).error, 'bad_request');
  assert.equal(m.handle([1]).error, 'bad_request');
});

test('instructor-blocked slot (status edited in Slots) is omitted and unbookable', () => {
  const m = fresh();
  m.slots.find((s) => s.slot_id === '2026-12-16T12:00').status = 'blocked';
  const st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(slot(st, '2026-12-16T12:00'), undefined);
  assert.equal(allSlots(st).length, 68);
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' }).error, 'slot_unknown');
});

test('admin key rejection', () => {
  const m = fresh();
  for (const key of [undefined, '', 'dev-admin-ke', 'dev-admin-keyy', 'DEV-ADMIN-KEY', 123]) {
    for (const action of ['admin_bookings', 'admin_set_roster', 'admin_mark_synced', 'admin_retry_invites']) {
      const r = m.handle({ action, key, roster: [], synced: [] });
      assert.deepEqual([r.ok, r.error], [false, 'forbidden'], action + ' ' + key);
    }
  }
  m.deps.props.ADMIN_KEY = '';
  assert.equal(m.handle({ action: 'admin_bookings', key: '' }).error, 'forbidden');
  assert.equal(loadCore().core_safeEqual('abc', 'abc'), true);
});

test('admin_set_roster: upsert, removal only without booking, kept reported', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-bbbb', slot_id: '2026-12-16T12:00' });
  const r = m.handle({
    action: 'admin_set_roster', key: 'dev-admin-key', roster: [
      { token: 'test-aaaa', first_name: 'Renamed', last_name: 'Alpha', email: 'new.alpha@example.com' },
      { token: 'test-eeee', first_name: 'New', last_name: 'Echo', email: 'echo.test@example.com' }
    ]
  });
  assert.deepEqual(r, { ok: true, count: 3, kept: ['test-bbbb'] });
  const tokens = m.roster.map((x) => x.token).sort();
  assert.deepEqual(tokens, ['test-aaaa', 'test-bbbb', 'test-eeee']);
  assert.equal(m.roster.find((x) => x.token === 'test-aaaa').first_name, 'Renamed');
  assert.equal(m.handle({ action: 'state', k: 'test-cccc' }).error, 'unknown_link');
  assert.equal(m.handle({ action: 'state', k: 'test-eeee' }).student.first_name, 'New');
  // validation
  assert.equal(m.handle({ action: 'admin_set_roster', key: 'dev-admin-key', roster: [{ first_name: 'x' }] }).error, 'bad_request');
  assert.equal(m.handle({ action: 'admin_set_roster', key: 'dev-admin-key', roster: [{ token: 'a' }, { token: 'a' }] }).error, 'bad_request');
  assert.equal(m.handle({ action: 'admin_set_roster', key: 'dev-admin-key', roster: 'x' }).error, 'bad_request');
});

test('admin_bookings and admin_mark_synced; canvas_ready follows the current slot', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  m.handle({ action: 'book', k: 'test-bbbb', slot_id: '2026-12-11T09:00' });
  const ab = m.handle({ action: 'admin_bookings', key: 'dev-admin-key' });
  assert.equal(ab.ok, true);
  assert.equal(ab.roster_count, 4);
  assert.deepEqual(ab.bookings.map((b) => b.token), ['test-bbbb', 'test-aaaa']);
  assert.deepEqual(ab.unbooked_tokens, ['test-cccc', 'test-dddd']);
  const a = ab.bookings[1];
  assert.equal(a.trial_open, '2026-12-13T23:00:00.000Z');
  assert.equal(a.trial_due, '2026-12-15T23:00:00.000Z');
  assert.equal(a.invites, 'sent');
  assert.equal(a.canvas_synced_slot, '');
  const ms = m.handle({
    action: 'admin_mark_synced', key: 'dev-admin-key', synced: [
      { token: 'test-aaaa', slot_id: '2026-12-16T12:00' },
      { token: 'test-bbbb', slot_id: '2026-12-11T09:30' }, // stale slot: ignored
      { token: 'test-zzzz', slot_id: '2026-12-11T09:00' }
    ]
  });
  assert.deepEqual(ms, { ok: true, updated: 1 });
  assert.equal(m.handle({ action: 'state', k: 'test-aaaa' }).booking.canvas_ready, true);
  assert.equal(m.handle({ action: 'state', k: 'test-bbbb' }).booking.canvas_ready, false);
  // moving makes canvas_ready false again until re-synced
  const mv = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-17T09:00' });
  assert.equal(mv.booking.canvas_ready, false);
});

test('Core.gs never calls new Date() without arguments', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps_script', 'Core.gs'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/new Date\(\s*\)/.test(src));
  assert.ok(!/Date\.now\(/.test(src));
});

/* ------------------------------------------------ registration deadline */

test('registration deadline: book just before / at / just after Tue Dec 8 9:00 am', () => {
  const m = fresh('2026-12-08T08:59:59-05:00');
  let st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(st.rules.registration_deadline, '2026-12-08T14:00:00.000Z');
  assert.equal(st.rules.registration_open, true);
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' }).ok, true);
  setNow(m, '2026-12-08T09:00:00-05:00');
  assert.equal(m.handle({ action: 'book', k: 'test-bbbb', slot_id: '2026-12-16T12:30' }).ok, true);
  setNow(m, '2026-12-08T09:00:01-05:00');
  st = m.handle({ action: 'state', k: 'test-cccc' });
  assert.equal(st.rules.registration_open, false);
  const r = m.handle({ action: 'book', k: 'test-cccc', slot_id: '2026-12-16T13:00' });
  assert.deepEqual([r.ok, r.error], [false, 'registration_closed']);
  assert.equal(m.bookings.length, 2);
});

test('after the deadline: move allowed under the 12-hour rule, cancel refused', () => {
  const m = fresh();
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  setNow(m, '2026-12-10T12:00:00-05:00');
  const mv = m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-17T09:00' });
  assert.equal(mv.ok, true);
  assert.equal(mv.booking.slot_id, '2026-12-17T09:00');
  // a slot whose Trial opens in < 12 h is still closed for a move
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-11T09:00' }).error, 'slot_closed');
  const c = m.handle({ action: 'cancel', k: 'test-aaaa' });
  assert.deepEqual([c.ok, c.error], [false, 'registration_closed']);
  assert.equal(m.bookings.length, 1);
  assert.equal(m.calls.filter((x) => x.op === 'remove').length, 0);
  // cancel with no booking after the deadline is a harmless state read
  assert.equal(m.handle({ action: 'cancel', k: 'test-bbbb' }).ok, true);
});

test('ALLOW_MOVES_AFTER_DEADLINE false refuses moves after the deadline only', () => {
  const m = fresh();
  m.core.CONFIG.ALLOW_MOVES_AFTER_DEADLINE = false;
  m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' });
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:30' }).ok, true); // before: fine
  setNow(m, '2026-12-08T09:00:01-05:00');
  const st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(st.rules.allow_moves_after_deadline, false);
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-17T09:00' }).error, 'registration_closed');
  assert.equal(m.bookings[0].slot_id, '2026-12-16T12:30');
});

test('REGISTRATION_DEADLINE null disables the rule', () => {
  const m = fresh('2026-12-10T12:00:00-05:00');
  m.core.CONFIG.REGISTRATION_DEADLINE = null;
  const st = m.handle({ action: 'state', k: 'test-aaaa' });
  assert.equal(st.rules.registration_deadline, null);
  assert.equal(st.rules.registration_open, true);
  assert.equal(m.handle({ action: 'book', k: 'test-aaaa', slot_id: '2026-12-16T12:00' }).ok, true);
  assert.equal(m.handle({ action: 'cancel', k: 'test-aaaa' }).ok, true);
});
