/**
 * Core.gs: pure booking logic for the EDLF 5310 oral-defense sign-up.
 *
 * No Google APIs are used here. Everything that touches the outside world
 * (time, storage, the lock, the calendar, script properties) comes in through
 * the `deps` object passed to handleRequest():
 *
 *   deps.now()                    -> Date (the only source of "now")
 *   deps.props                    -> {ADMIN_KEY, INSTRUCTOR_EMAIL, DEFENSE_LOCATION}
 *   deps.lock.acquire(ms)         -> boolean
 *   deps.lock.release()
 *   deps.store.getSlots()         -> [{slot_id, start_local, end_local, status}]
 *   deps.store.getRoster()        -> [{token, first_name, last_name, email}]
 *   deps.store.setRoster(rows)
 *   deps.store.getBookings()      -> [{token, slot_id, booked_at, updated_at,
 *                                      defense_event_id, access_event_id,
 *                                      invites, invite_error, canvas_synced_slot}]
 *   deps.store.saveBooking(row)   (upsert by token)
 *   deps.store.deleteBooking(token)
 *   deps.store.log(action, tokenPrefix, detail)
 *   deps.calendar.insert(resource)      -> event id
 *   deps.calendar.patch(id, resource)
 *   deps.calendar.remove(id)
 *
 * Local times: `new Date(y, m, d, h, mi)` and the getFullYear()/getHours()
 * getters use the runtime time zone. In Apps Script that is the manifest
 * timeZone (America/New_York); in Node the tests run with
 * TZ=America/New_York. Slot ids are local start times like 2026-12-16T12:00.
 *
 * Loaded by Apps Script as a project file and by dev/ in Node through vm.
 */

var CONFIG = {
  TZ: 'America/New_York',
  DAYS: ['2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'],
  DAY_START: '09:00',
  DAY_END: '16:00',          // a slot's span (SLOT_STEP_MIN) must end by this time
  SLOT_STEP_MIN: 30,         // slots start every 30 minutes
  DEFENSE_MIN: 30,           // defense calendar event length
  ACCESS_EVENT_MIN: 15,
  // Drop any slot whose span [start, start + SLOT_STEP_MIN) overlaps a range.
  BLOCKED: [
    { date: '2026-12-14', from: '11:00', to: '13:00' },
    { date: '2026-12-11', from: '14:15', to: '15:15' },
    { date: '2026-12-15', from: '12:00', to: '13:00' },
    { date: '2026-12-15', from: '13:30', to: '14:30' },
    { date: '2026-12-17', from: '11:00', to: '13:00' }
  ],
  // Trial window, in calendar days before the defense date and local clock time.
  WINDOW_OPEN: { daysBefore: 3, time: '18:00' },
  WINDOW_DUE: { daysBefore: 1, time: '18:00' },
  DEFAULT_LOCATION: 'Ridley 262',   // used when Script Property DEFENSE_LOCATION is unset
  TRIAL_POSTED: '2026-12-08T08:00', // a slot whose Trial would open before this is not offered
  TRIAL_HARD_STOP: null,            // e.g. '2026-12-18T17:00'; due = min(due, hard stop)
  LEAD_HOURS: 12,
  // After this (Eastern; null disables) a token with no booking cannot book and
  // nobody can cancel. Moves continue under LEAD_HOURS if ALLOW_MOVES_AFTER_DEADLINE.
  REGISTRATION_DEADLINE: '2026-12-08T09:00',
  ALLOW_MOVES_AFTER_DEADLINE: true,
  LOCK_TIMEOUT_MS: 10000,
  RECORD_LOCK_TIMEOUT_MS: 30000,
  COURSE: 'EDLF 5310'
};

/* ---------------------------------------------------------------- time */

function core_pad2(n) { return (n < 10 ? '0' : '') + n; }

/** 'YYYY-MM-DDTHH:MM' (local) -> Date, or null if malformed / not a real time. */
function core_parseLocal(s) {
  if (typeof s !== 'string') return null;
  var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  var d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], 0, 0);
  if (core_fmtLocal(d) !== s) return null;
  return d;
}

/** Date -> 'YYYY-MM-DDTHH:MM' in local time. */
function core_fmtLocal(d) {
  return d.getFullYear() + '-' + core_pad2(d.getMonth() + 1) + '-' + core_pad2(d.getDate()) +
    'T' + core_pad2(d.getHours()) + ':' + core_pad2(d.getMinutes());
}

function core_fmtDate(d) {
  return d.getFullYear() + '-' + core_pad2(d.getMonth() + 1) + '-' + core_pad2(d.getDate());
}

function core_addMinutes(d, n) { return new Date(d.getTime() + n * 60000); }

function core_iso(d) { return d.toISOString(); }

/** Trial window derived from a defense start. Calendar-day math, not 48-hour math. */
function core_dayAt(start, daysBefore, hhmm) {
  var hm = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!hm) throw new Error('CONFIG window time malformed: ' + hhmm);
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() - daysBefore, +hm[1], +hm[2], 0, 0);
}

function core_trialWindow(start) {
  var open = core_dayAt(start, CONFIG.WINDOW_OPEN.daysBefore, CONFIG.WINDOW_OPEN.time);
  var due = core_dayAt(start, CONFIG.WINDOW_DUE.daysBefore, CONFIG.WINDOW_DUE.time);
  if (CONFIG.TRIAL_HARD_STOP) {
    var stop = core_parseLocal(CONFIG.TRIAL_HARD_STOP);
    if (!stop) throw new Error('CONFIG.TRIAL_HARD_STOP is malformed');
    if (stop.getTime() < due.getTime()) due = stop;
  }
  return { open: open, due: due };
}

/** Last moment a booking whose Trial opens at `open` may be made, moved, or cancelled. */
function core_changeDeadline(open) {
  return new Date(open.getTime() - CONFIG.LEAD_HOURS * 3600000);
}

/** True while now is at least LEAD_HOURS before the Trial open time. */
function core_leadOk(open, now) {
  return now.getTime() <= core_changeDeadline(open).getTime();
}

/** Registration deadline as a Date, or null when disabled. */
function core_registrationDeadline() {
  if (!CONFIG.REGISTRATION_DEADLINE) return null;
  var d = core_parseLocal(CONFIG.REGISTRATION_DEADLINE);
  if (!d) throw new Error('CONFIG.REGISTRATION_DEADLINE is malformed');
  return d;
}

/** True up to and including the registration deadline (or always, if disabled). */
function core_registrationOpen(now) {
  var d = core_registrationDeadline();
  return !d || now.getTime() <= d.getTime();
}

/** Full derived times for a slot id (or null if the id is malformed). */
function core_slotTimes(slotId) {
  var start = core_parseLocal(slotId);
  if (!start) return null;
  var w = core_trialWindow(start);
  return {
    start: start,
    end: core_addMinutes(start, CONFIG.DEFENSE_MIN),
    open: w.open,
    due: w.due,
    deadline: core_changeDeadline(w.open)
  };
}

/* --------------------------------------------------------------- slots */

/** All slots CONFIG offers: [{slot_id, start_local, end_local}] in time order. */
function core_generateSlots() {
  var out = [];
  var posted = core_parseLocal(CONFIG.TRIAL_POSTED);
  for (var i = 0; i < CONFIG.DAYS.length; i++) {
    var day = CONFIG.DAYS[i];
    var t = core_parseLocal(day + 'T' + CONFIG.DAY_START);
    var stop = core_parseLocal(day + 'T' + CONFIG.DAY_END);
    if (!t || !stop) throw new Error('CONFIG day or hours malformed: ' + day);
    while (core_addMinutes(t, CONFIG.SLOT_STEP_MIN).getTime() <= stop.getTime()) {
      var spanEnd = core_addMinutes(t, CONFIG.SLOT_STEP_MIN);
      var blocked = false;
      for (var j = 0; j < CONFIG.BLOCKED.length; j++) {
        var b = CONFIG.BLOCKED[j];
        if (b.date !== day) continue;
        var bFrom = core_parseLocal(b.date + 'T' + b.from);
        var bTo = core_parseLocal(b.date + 'T' + b.to);
        if (t.getTime() < bTo.getTime() && bFrom.getTime() < spanEnd.getTime()) { blocked = true; break; }
      }
      var open = core_trialWindow(t).open;
      if (!blocked && posted && open.getTime() < posted.getTime()) blocked = true;
      if (!blocked) {
        out.push({
          slot_id: core_fmtLocal(t),
          start_local: core_fmtLocal(t),
          end_local: core_fmtLocal(core_addMinutes(t, CONFIG.DEFENSE_MIN))
        });
      }
      t = spanEnd;
    }
  }
  return out;
}

/** Slots from the store that are offered to students (status open, valid id). */
function core_offeredSlots(store) {
  var posted = core_parseLocal(CONFIG.TRIAL_POSTED);
  var rows = store.getSlots();
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var id = String(r.slot_id || '').trim();
    if (seen[id]) continue;
    if (String(r.status || '').trim().toLowerCase() !== 'open') continue;
    var times = core_slotTimes(id);
    if (!times) continue;
    if (posted && times.open.getTime() < posted.getTime()) continue;
    seen[id] = true;
    out.push({ slot_id: id, times: times });
  }
  out.sort(function (a, b) { return a.times.start.getTime() - b.times.start.getTime(); });
  return out;
}

/* --------------------------------------------------------- formatting */

var CORE_DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var CORE_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'Tue, Dec 15, 11:59 pm' in local (Eastern) time. */
function core_fmtHuman(d) {
  var h = d.getHours();
  var ampm = h < 12 ? 'am' : 'pm';
  var h12 = h % 12 === 0 ? 12 : h % 12;
  return CORE_DOW[d.getDay()] + ', ' + CORE_MON[d.getMonth()] + ' ' + d.getDate() + ', ' +
    h12 + ':' + core_pad2(d.getMinutes()) + ' ' + ampm;
}

/* ------------------------------------------------------------- helpers */

function core_err(code, message) {
  return { ok: false, error: code, message: message || code };
}

function core_findStudent(store, k) {
  if (typeof k !== 'string' || k === '') return null;
  var roster = store.getRoster();
  for (var i = 0; i < roster.length; i++) {
    if (String(roster[i].token) === k) return roster[i];
  }
  return null;
}

function core_findBooking(bookings, token) {
  for (var i = 0; i < bookings.length; i++) {
    if (String(bookings[i].token) === token) return bookings[i];
  }
  return null;
}

function core_copy(o) {
  var c = {};
  for (var key in o) if (Object.prototype.hasOwnProperty.call(o, key)) c[key] = o[key];
  return c;
}

function core_tok4(token) { return String(token || '').slice(0, 4); }

function core_safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false;
  var diff = a.length ^ b.length;
  var n = Math.max(a.length, b.length);
  for (var i = 0; i < n; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function core_errMsg(e) {
  return String((e && e.message) || e).slice(0, 300);
}

/* --------------------------------------------------------------- state */

function core_buildState(student, deps, now) {
  var store = deps.store;
  var token = String(student.token);
  var bookings = store.getBookings();
  var mine = core_findBooking(bookings, token);
  var takenBy = {};
  for (var i = 0; i < bookings.length; i++) takenBy[String(bookings[i].slot_id)] = String(bookings[i].token);

  var booking = null;
  if (mine) {
    var t = core_slotTimes(String(mine.slot_id));
    if (t) {
      booking = {
        slot_id: String(mine.slot_id),
        defense_start: core_iso(t.start),
        defense_end: core_iso(t.end),
        trial_open: core_iso(t.open),
        trial_due: core_iso(t.due),
        change_deadline: core_iso(t.deadline),
        locked: !core_leadOk(t.open, now),
        invites: mine.invites === 'sent' ? 'sent' : (mine.invites === 'error' ? 'error' : 'pending'),
        canvas_ready: !!mine.canvas_synced_slot && String(mine.canvas_synced_slot) === String(mine.slot_id)
      };
    }
  }

  var offered = core_offeredSlots(store);
  var days = [];
  var byDate = {};
  for (var j = 0; j < offered.length; j++) {
    var s = offered[j];
    var date = core_fmtDate(s.times.start);
    if (!byDate[date]) { byDate[date] = { date: date, slots: [] }; days.push(byDate[date]); }
    var status;
    if (mine && String(mine.slot_id) === s.slot_id) status = 'mine';
    else if (takenBy[s.slot_id]) status = 'taken';
    else if (!core_leadOk(s.times.open, now)) status = 'closed';
    else status = 'open';
    byDate[date].slots.push({
      id: s.slot_id,
      start: core_iso(s.times.start),
      end: core_iso(s.times.end),
      trial_open: core_iso(s.times.open),
      trial_due: core_iso(s.times.due),
      status: status
    });
  }

  return {
    ok: true,
    now: core_iso(now),
    student: { first_name: String(student.first_name || ''), email: String(student.email || '') },
    rules: {
      lead_hours: CONFIG.LEAD_HOURS,
      tz: CONFIG.TZ,
      registration_deadline: core_registrationDeadline() ? core_iso(core_registrationDeadline()) : null,
      registration_open: core_registrationOpen(now),
      allow_moves_after_deadline: !!CONFIG.ALLOW_MOVES_AFTER_DEADLINE
    },
    booking: booking,
    days: days
  };
}

/* ------------------------------------------------------------ calendar */

function core_eventResources(slotId, student, props) {
  var t = core_slotTimes(slotId);
  var name = (String(student.first_name || '') + ' ' + String(student.last_name || '')).trim();
  var attendees = [];
  if (student.email) attendees.push({ email: String(student.email) });
  if (props.INSTRUCTOR_EMAIL) attendees.push({ email: String(props.INSTRUCTOR_EMAIL) });
  var dueText = core_fmtHuman(t.due);
  var location = String(props.DEFENSE_LOCATION || CONFIG.DEFAULT_LOCATION);
  var defense = {
    summary: CONFIG.COURSE + ' oral defense: ' + name,
    location: location,
    description: 'Oral defense of your Expert Trial acceptance memo, in person in ' + location +
      '. To change this time, use your sign-up link. Changes close ' + CONFIG.LEAD_HOURS + ' hours before your Trial opens.',
    start: { dateTime: core_iso(t.start), timeZone: CONFIG.TZ },
    end: { dateTime: core_iso(t.end), timeZone: CONFIG.TZ },
    attendees: attendees
  };
  var access = {
    summary: CONFIG.COURSE + ' Expert Trial opens: ' + name + ' (due ' + dueText + ')',
    // The access event marks a Canvas opening, not a place: no location.
    description: 'Your Expert Trial opens on Canvas at this time and is due ' + dueText +
      '. Your oral defense is ' + core_fmtHuman(t.start) + '.',
    start: { dateTime: core_iso(t.open), timeZone: CONFIG.TZ },
    end: { dateTime: core_iso(core_addMinutes(t.open, CONFIG.ACCESS_EVENT_MIN)), timeZone: CONFIG.TZ },
    attendees: attendees,
    transparency: 'transparent',
    reminders: { useDefault: false, overrides: [] }
  };
  return { defense: defense, access: access };
}

/**
 * Create or update both events for a booking row. Never throws.
 * Returns {defense_event_id, access_event_id, invites, invite_error, inserted:[ids]}.
 */
function core_syncCalendar(row, student, deps) {
  var res = {
    defense_event_id: String(row.defense_event_id || ''),
    access_event_id: String(row.access_event_id || ''),
    inserted: [],
    invites: 'sent',
    invite_error: ''
  };
  var errors = [];
  if (!student.email) errors.push('no email on roster');
  if (!deps.props.INSTRUCTOR_EMAIL) errors.push('INSTRUCTOR_EMAIL not set');
  var resources;
  try {
    resources = core_eventResources(String(row.slot_id), student, deps.props);
  } catch (e) {
    errors.push('build: ' + core_errMsg(e));
  }
  if (resources && student.email) {
    var kinds = ['defense', 'access'];
    for (var i = 0; i < kinds.length; i++) {
      var kind = kinds[i];
      var key = kind + '_event_id';
      try {
        if (res[key]) {
          deps.calendar.patch(res[key], resources[kind]);
        } else {
          var id = deps.calendar.insert(resources[kind]);
          if (!id) throw new Error('insert returned no id');
          res[key] = String(id);
          res.inserted.push(String(id));
        }
      } catch (e2) {
        errors.push(kind + ': ' + core_errMsg(e2));
      }
    }
  }
  if (errors.length) {
    res.invites = 'error';
    res.invite_error = errors.join('; ').slice(0, 500);
  }
  return res;
}

function core_removeEvents(ids, deps, token) {
  for (var i = 0; i < ids.length; i++) {
    if (!ids[i]) continue;
    try {
      deps.calendar.remove(ids[i]);
    } catch (e) {
      deps.store.log('calendar_remove_error', core_tok4(token), ids[i] + ': ' + core_errMsg(e));
    }
  }
}

/**
 * Phase 3: under the lock again, write the event ids onto the booking row,
 * but only if the row is still the one we synced. Otherwise the events we
 * just inserted are stale and are removed.
 */
function core_recordCalendar(token, slotId, updatedAt, cal, deps) {
  if (!deps.lock.acquire(CONFIG.RECORD_LOCK_TIMEOUT_MS)) {
    deps.store.log('record_busy', core_tok4(token),
      'could not record event ids for ' + slotId + ': ' + cal.defense_event_id + ' / ' + cal.access_event_id);
    return false;
  }
  var stale = [];
  try {
    var cur = core_findBooking(deps.store.getBookings(), token);
    if (cur && String(cur.slot_id) === slotId && String(cur.updated_at) === updatedAt) {
      var row = core_copy(cur);
      row.defense_event_id = cal.defense_event_id;
      row.access_event_id = cal.access_event_id;
      row.invites = cal.invites;
      row.invite_error = cal.invite_error;
      deps.store.saveBooking(row);
      if (cal.invites !== 'sent') deps.store.log('invites_error', core_tok4(token), cal.invite_error);
    } else {
      stale = cal.inserted;
    }
  } finally {
    deps.lock.release();
  }
  if (stale.length) {
    deps.store.log('stale_events', core_tok4(token), 'removing ' + stale.join(', '));
    core_removeEvents(stale, deps, token);
  }
  return true;
}

/* ------------------------------------------------------ student actions */

function core_actionBook(body, deps) {
  var store = deps.store;
  var student = core_findStudent(store, body.k);
  if (!student) return core_err('unknown_link', 'This link is not recognized.');
  var token = String(student.token);
  var slotId = body.slot_id;
  if (typeof slotId !== 'string' || slotId === '') return core_err('bad_request', 'slot_id is required.');

  if (!deps.lock.acquire(CONFIG.LOCK_TIMEOUT_MS)) return core_err('busy', 'Server busy, try again.');
  var row = null;
  try {
    var now = deps.now(); // re-read after waiting for the lock
    var bookings = store.getBookings();
    var mine = core_findBooking(bookings, token);
    if (mine && String(mine.slot_id) === slotId) {
      row = null; // already booked there: nothing to do
    } else {
      var regOpen = core_registrationOpen(now);
      if (!mine && !regOpen) return core_err('registration_closed', 'Sign-up is closed.');
      var slot = null;
      var offered = core_offeredSlots(store);
      for (var i = 0; i < offered.length; i++) if (offered[i].slot_id === slotId) { slot = offered[i]; break; }
      if (!slot) return core_err('slot_unknown', 'That time is not offered.');
      if (mine) {
        var mt = core_slotTimes(String(mine.slot_id));
        if (mt && !core_leadOk(mt.open, now)) return core_err('booking_locked', 'Your times are final.');
        if (!regOpen && !CONFIG.ALLOW_MOVES_AFTER_DEADLINE) return core_err('registration_closed', 'Sign-up is closed.');
      }
      for (var j = 0; j < bookings.length; j++) {
        if (String(bookings[j].slot_id) === slotId && String(bookings[j].token) !== token) {
          return core_err('slot_taken', 'That time was just taken.');
        }
      }
      if (!core_leadOk(slot.times.open, now)) return core_err('slot_closed', 'That time can no longer be booked.');

      row = mine ? core_copy(mine) : {
        token: token, booked_at: core_iso(now), defense_event_id: '', access_event_id: '', canvas_synced_slot: ''
      };
      var from = mine ? String(mine.slot_id) : '';
      row.slot_id = slotId;
      row.updated_at = core_iso(now);
      row.invites = 'pending';
      row.invite_error = '';
      store.saveBooking(row);
      store.log(mine ? 'move' : 'book', core_tok4(token), mine ? from + ' -> ' + slotId : slotId);
    }
  } finally {
    deps.lock.release();
  }

  var warning = null;
  if (row) {
    var cal = core_syncCalendar(row, student, deps);
    core_recordCalendar(token, slotId, String(row.updated_at), cal, deps);
    if (cal.invites !== 'sent') warning = 'invites_pending';
  }
  var state = core_buildState(student, deps, deps.now());
  if (!warning && state.booking && state.booking.invites !== 'sent') warning = 'invites_pending';
  if (warning) state.warning = warning;
  return state;
}

function core_actionCancel(body, deps) {
  var store = deps.store;
  var student = core_findStudent(store, body.k);
  if (!student) return core_err('unknown_link', 'This link is not recognized.');
  var token = String(student.token);

  if (!deps.lock.acquire(CONFIG.LOCK_TIMEOUT_MS)) return core_err('busy', 'Server busy, try again.');
  var ids = [];
  try {
    var now = deps.now();
    var mine = core_findBooking(store.getBookings(), token);
    if (mine) {
      var t = core_slotTimes(String(mine.slot_id));
      if (t && !core_leadOk(t.open, now)) return core_err('booking_locked', 'Your times are final.');
      if (!core_registrationOpen(now)) return core_err('registration_closed', 'Sign-up is closed; cancelling is no longer possible.');
      ids = [String(mine.defense_event_id || ''), String(mine.access_event_id || '')];
      store.deleteBooking(token);
      store.log('cancel', core_tok4(token), String(mine.slot_id));
    }
  } finally {
    deps.lock.release();
  }
  core_removeEvents(ids, deps, token);
  return core_buildState(student, deps, deps.now());
}

/* -------------------------------------------------------- admin actions */

function core_isAdmin(body, deps) {
  return core_safeEqual(body.key, String(deps.props.ADMIN_KEY || ''));
}

function core_actionSetRoster(body, deps) {
  var list = body.roster;
  if (!Array.isArray(list)) return core_err('bad_request', 'roster must be an array.');
  var clean = [];
  var seen = {};
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    if (!r || typeof r.token !== 'string' || r.token.trim() === '') return core_err('bad_request', 'roster[' + i + '].token missing.');
    var tk = r.token.trim();
    if (seen[tk]) return core_err('bad_request', 'duplicate token at roster[' + i + '].');
    seen[tk] = true;
    clean.push({
      token: tk,
      first_name: String(r.first_name || '').trim(),
      last_name: String(r.last_name || '').trim(),
      email: String(r.email || '').trim()
    });
  }
  if (!deps.lock.acquire(CONFIG.LOCK_TIMEOUT_MS)) return core_err('busy', 'Server busy, try again.');
  var kept = [];
  var out;
  try {
    var bookings = deps.store.getBookings();
    var old = deps.store.getRoster();
    out = clean.slice();
    for (var j = 0; j < old.length; j++) {
      var ot = String(old[j].token);
      if (seen[ot]) continue;
      if (core_findBooking(bookings, ot)) { kept.push(ot); out.push(old[j]); }
    }
    deps.store.setRoster(out);
    deps.store.log('admin_set_roster', '', 'count=' + out.length + ' kept=' + kept.length);
  } finally {
    deps.lock.release();
  }
  return { ok: true, count: out.length, kept: kept };
}

function core_actionAdminBookings(body, deps) {
  var now = deps.now();
  var roster = deps.store.getRoster();
  var bookings = deps.store.getBookings();
  var list = [];
  var booked = {};
  for (var i = 0; i < bookings.length; i++) {
    var b = bookings[i];
    var t = core_slotTimes(String(b.slot_id));
    booked[String(b.token)] = true;
    list.push({
      token: String(b.token),
      slot_id: String(b.slot_id),
      defense_start: t ? core_iso(t.start) : null,
      defense_end: t ? core_iso(t.end) : null,
      trial_open: t ? core_iso(t.open) : null,
      trial_due: t ? core_iso(t.due) : null,
      booked_at: String(b.booked_at || ''),
      updated_at: String(b.updated_at || ''),
      invites: String(b.invites || ''),
      canvas_synced_slot: String(b.canvas_synced_slot || '')
    });
  }
  list.sort(function (a, b) { return a.slot_id < b.slot_id ? -1 : a.slot_id > b.slot_id ? 1 : 0; });
  var unbooked = [];
  for (var j = 0; j < roster.length; j++) {
    if (!booked[String(roster[j].token)]) unbooked.push(String(roster[j].token));
  }
  return { ok: true, now: core_iso(now), roster_count: roster.length, bookings: list, unbooked_tokens: unbooked };
}

function core_actionMarkSynced(body, deps) {
  var list = body.synced;
  if (!Array.isArray(list)) return core_err('bad_request', 'synced must be an array.');
  if (!deps.lock.acquire(CONFIG.LOCK_TIMEOUT_MS)) return core_err('busy', 'Server busy, try again.');
  var updated = 0;
  try {
    var bookings = deps.store.getBookings();
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (!s || typeof s.token !== 'string' || typeof s.slot_id !== 'string') continue;
      var b = core_findBooking(bookings, s.token);
      if (b && String(b.slot_id) === s.slot_id) {
        var row = core_copy(b);
        row.canvas_synced_slot = s.slot_id;
        deps.store.saveBooking(row);
        updated++;
      }
    }
    deps.store.log('admin_mark_synced', '', 'updated=' + updated);
  } finally {
    deps.lock.release();
  }
  return { ok: true, updated: updated };
}

function core_actionRetryInvites(body, deps) {
  if (!deps.lock.acquire(CONFIG.LOCK_TIMEOUT_MS)) return core_err('busy', 'Server busy, try again.');
  var todo = [];
  var roster;
  try {
    roster = deps.store.getRoster();
    var bookings = deps.store.getBookings();
    for (var i = 0; i < bookings.length; i++) {
      if (bookings[i].invites !== 'sent') todo.push(core_copy(bookings[i]));
    }
  } finally {
    deps.lock.release();
  }
  var sent = 0, failed = [];
  for (var j = 0; j < todo.length; j++) {
    var row = todo[j];
    var student = null;
    for (var r = 0; r < roster.length; r++) if (String(roster[r].token) === String(row.token)) student = roster[r];
    if (!student) { failed.push({ token: String(row.token), error: 'not on roster' }); continue; }
    var cal = core_syncCalendar(row, student, deps);
    core_recordCalendar(String(row.token), String(row.slot_id), String(row.updated_at), cal, deps);
    if (cal.invites === 'sent') sent++;
    else failed.push({ token: String(row.token), error: cal.invite_error });
  }
  deps.store.log('admin_retry_invites', '', 'attempted=' + todo.length + ' sent=' + sent);
  return { ok: true, attempted: todo.length, sent: sent, failed: failed };
}

/* ------------------------------------------------------------ dispatch */

/** Entry point shared by Code.gs doPost() and dev/mock_server.js. Never throws. */
function handleRequest(body, deps) {
  try {
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.action !== 'string') {
      return core_err('bad_request', 'Expected a JSON object with an action.');
    }
    var a = body.action;
    if (a.indexOf('admin_') === 0) {
      if (!core_isAdmin(body, deps)) return core_err('forbidden', 'forbidden');
      if (a === 'admin_set_roster') return core_actionSetRoster(body, deps);
      if (a === 'admin_bookings') return core_actionAdminBookings(body, deps);
      if (a === 'admin_mark_synced') return core_actionMarkSynced(body, deps);
      if (a === 'admin_retry_invites') return core_actionRetryInvites(body, deps);
      return core_err('bad_request', 'Unknown action.');
    }
    if (a === 'state') {
      var student = core_findStudent(deps.store, body.k);
      if (!student) return core_err('unknown_link', 'This link is not recognized.');
      return core_buildState(student, deps, deps.now());
    }
    if (a === 'book') return core_actionBook(body, deps);
    if (a === 'cancel') return core_actionCancel(body, deps);
    return core_err('bad_request', 'Unknown action.');
  } catch (e) {
    try { deps.store.log('server_error', core_tok4(body && body.k), core_errMsg(e)); } catch (ignore) {}
    return core_err('server_error', 'Server error.');
  }
}
