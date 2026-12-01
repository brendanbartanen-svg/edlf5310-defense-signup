/**
 * Code.gs: Google glue for the oral-defense sign-up. All booking rules live in
 * Core.gs; this file adapts Sheets, LockService, the Calendar advanced service
 * and Script Properties to the `deps` interface that Core.handleRequest() uses.
 *
 * Container-bound to the sign-up spreadsheet. Script Properties:
 *   ADMIN_KEY, INSTRUCTOR_EMAIL, DEFENSE_LOCATION
 */

var SHEETS = {
  Slots: ['slot_id', 'start_local', 'end_local', 'status'],
  Roster: ['token', 'first_name', 'last_name', 'email'],
  Bookings: ['token', 'slot_id', 'booked_at', 'updated_at', 'defense_event_id', 'access_event_id',
    'invites', 'invite_error', 'canvas_synced_slot'],
  Log: ['timestamp', 'action', 'token', 'detail']
};

/* ------------------------------------------------------------ web app */

function doPost(e) {
  var body = null;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '');
  } catch (err) {
    return json_({ ok: false, error: 'bad_request', message: 'Body must be JSON.' });
  }
  var deps;
  try {
    deps = makeDeps_();
  } catch (err2) {
    return json_({ ok: false, error: 'server_error', message: 'Server error.' });
  }
  return json_(handleRequest(body, deps));
}

function doGet() {
  return json_({ ok: false, error: 'bad_request', message: 'Use POST.' });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* --------------------------------------------------------------- deps */

function makeDeps_() {
  var p = PropertiesService.getScriptProperties();
  var lock = LockService.getScriptLock();
  return {
    now: function () { return new Date(); },
    props: {
      ADMIN_KEY: p.getProperty('ADMIN_KEY') || '',
      INSTRUCTOR_EMAIL: p.getProperty('INSTRUCTOR_EMAIL') || '',
      DEFENSE_LOCATION: p.getProperty('DEFENSE_LOCATION') || CONFIG.DEFAULT_LOCATION
    },
    lock: {
      acquire: function (ms) { return lock.tryLock(ms); },
      release: function () {
        if (lock.hasLock()) {
          SpreadsheetApp.flush();
          lock.releaseLock();
        }
      }
    },
    store: sheetStore_(),
    calendar: {
      insert: function (resource) {
        var ev = Calendar.Events.insert(resource, 'primary', { sendUpdates: 'all' });
        return ev.id;
      },
      patch: function (id, resource) {
        Calendar.Events.patch(resource, 'primary', id, { sendUpdates: 'all' });
      },
      remove: function (id) {
        Calendar.Events.remove('primary', id, { sendUpdates: 'all' });
      }
    }
  };
}

/* --------------------------------------------------------- sheet store */

function sheet_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('Missing sheet ' + name + '; run setup().');
  return sh;
}

/** Rows as objects keyed by header, plus _row (1-based sheet row). Values are display strings. */
function readTable_(name) {
  var sh = sheet_(name);
  var lastRow = sh.getLastRow();
  var lastCol = sh.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { sheet: sh, header: [], rows: [] };
  var values = sh.getRange(1, 1, lastRow, lastCol).getDisplayValues();
  var header = values[0].map(function (h) { return String(h).trim(); });
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var obj = { _row: i + 1 };
    var blank = true;
    for (var c = 0; c < header.length; c++) {
      if (!header[c]) continue;
      obj[header[c]] = String(values[i][c]).trim();
      if (obj[header[c]] !== '') blank = false;
    }
    if (!blank) rows.push(obj);
  }
  return { sheet: sh, header: header, rows: rows };
}

function rowValues_(header, obj) {
  return header.map(function (h) {
    var v = obj[h];
    return v === undefined || v === null ? '' : String(v);
  });
}

function strip_(rows) {
  return rows.map(function (r) {
    var o = {};
    for (var k in r) if (k !== '_row') o[k] = r[k];
    return o;
  });
}

function sheetStore_() {
  return {
    getSlots: function () { return strip_(readTable_('Slots').rows); },
    getRoster: function () { return strip_(readTable_('Roster').rows); },
    getBookings: function () { return strip_(readTable_('Bookings').rows); },

    setRoster: function (rows) {
      var t = readTable_('Roster');
      var sh = t.sheet;
      var header = t.header.length ? t.header : SHEETS.Roster;
      var last = sh.getLastRow();
      if (last > 1) sh.getRange(2, 1, last - 1, header.length).clearContent();
      if (rows.length) {
        sh.getRange(2, 1, rows.length, header.length).setNumberFormat('@')
          .setValues(rows.map(function (r) { return rowValues_(header, r); }));
      }
    },

    saveBooking: function (row) {
      var t = readTable_('Bookings');
      var header = t.header;
      var vals = [rowValues_(header, row)];
      for (var i = 0; i < t.rows.length; i++) {
        if (t.rows[i].token === String(row.token)) {
          t.sheet.getRange(t.rows[i]._row, 1, 1, header.length).setNumberFormat('@').setValues(vals);
          return;
        }
      }
      var next = t.sheet.getLastRow() + 1;
      t.sheet.getRange(next, 1, 1, header.length).setNumberFormat('@').setValues(vals);
    },

    deleteBooking: function (token) {
      var t = readTable_('Bookings');
      for (var i = t.rows.length - 1; i >= 0; i--) {
        if (t.rows[i].token === String(token)) t.sheet.deleteRow(t.rows[i]._row);
      }
    },

    log: function (action, tok4, detail) {
      try {
        // appendRow, not getLastRow()+1: some log calls happen outside the lock.
        // setup() formats the Log columns as plain text, so the ISO string stays a string.
        sheet_('Log').appendRow([new Date().toISOString(), String(action), String(tok4 || ''),
          String(detail || '').slice(0, 1000)]);
      } catch (e) {
        console.error('log failed: ' + e);
      }
    }
  };
}

/* -------------------------------------------------------------- setup */

/**
 * Run once from the editor (and again after changing CONFIG days/hours).
 * Creates missing tabs and headers, formats them as plain text, and appends
 * any CONFIG slot that is not already on the Slots tab. Never deletes rows.
 */
function setup() {
  var ss = SpreadsheetApp.getActive();
  Object.keys(SHEETS).forEach(function (name) {
    var sh = ss.getSheetByName(name) || ss.insertSheet(name);
    var cols = SHEETS[name];
    sh.getRange(1, 1, sh.getMaxRows(), cols.length).setNumberFormat('@');
    var head = sh.getRange(1, 1, 1, cols.length).getDisplayValues()[0];
    var empty = head.every(function (h) { return String(h).trim() === ''; });
    if (empty) {
      sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
      sh.setFrozenRows(1);
    } else {
      for (var c = 0; c < cols.length; c++) {
        if (String(head[c]).trim() !== cols[c]) {
          throw new Error('Sheet ' + name + ' column ' + (c + 1) + ' is "' + head[c] + '", expected "' + cols[c] + '".');
        }
      }
    }
  });

  var t = readTable_('Slots');
  var have = {};
  t.rows.forEach(function (r) { have[r.slot_id] = true; });
  var add = core_generateSlots().filter(function (s) { return !have[s.slot_id]; })
    .map(function (s) { return [s.slot_id, s.start_local, s.end_local, 'open']; });
  if (add.length) {
    t.sheet.getRange(t.sheet.getLastRow() + 1, 1, add.length, 4).setNumberFormat('@').setValues(add);
  }

  var p = PropertiesService.getScriptProperties();
  var missing = ['ADMIN_KEY', 'INSTRUCTOR_EMAIL'].filter(function (k) { return !p.getProperty(k); });
  if (Session.getScriptTimeZone() !== CONFIG.TZ) {
    console.warn('Script time zone is ' + Session.getScriptTimeZone() + ', expected ' + CONFIG.TZ + '. Fix appsscript.json.');
  }
  console.log('setup: added ' + add.length + ' slots. Missing Script Properties: ' + (missing.join(', ') || 'none'));
}
