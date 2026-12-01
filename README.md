# Oral defense sign-up (EDLF 5310, Fall 2026)

A one-page sign-up for 30-minute oral-defense slots. Each student opens a personal
link (`index.html?k=<token>`) and books one slot. The defense date sets the
student's Expert Trial window (opens 6:00 pm Eastern three days before, due
6:00 pm the day before). Booking sends two Google Calendar invites, one for the
defense and one for the moment the Trial opens.

- `index.html`: the whole front end (no build step, no external requests except the API).
- `config.js`: `window.SIGNUP_API` holds the Apps Script web app URL. Empty means "Sign-up is not open yet."
- `apps_script/Core.gs`: all booking rules (`CONFIG` at the top). No Google APIs.
- `apps_script/Code.gs`: Sheets, LockService, Calendar, `doPost`, `setup()`.
- `dev/`: Node mock server and tests (Node 24, no npm packages).

No roster, tokens, or keys live in this folder. They live in the spreadsheet and its Script Properties.

## Deploy the Apps Script

1. Create a Google Sheet. Open Extensions > Apps Script.
2. In Project Settings, check "Show appsscript.json manifest file in editor". Replace the
   manifest with `apps_script/appsscript.json`. Add files `Core.gs` and `Code.gs` with the
   contents from this folder (delete the default `Code.gs` contents first).
3. Services: the manifest enables the Calendar advanced service (v3). Confirm it shows under Services.
4. Project Settings > Script Properties: set `ADMIN_KEY` (a long random string),
   `INSTRUCTOR_EMAIL`, and optionally `DEFENSE_LOCATION` (defaults to `Ridley 262`).
5. Run `setup()` once from the editor and accept the authorization. It creates the
   `Slots`, `Roster`, `Bookings`, and `Log` tabs and fills `Slots` from `CONFIG`.
   Re-running adds missing slots only. To block a slot, change its `status` to `blocked`.
6. Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone.
   Copy the `/exec` URL into `config.js`.
7. Load the roster with the admin API (`admin_set_roster`), for example from the instructor scripts.

After editing the code, use Deploy > Manage deployments > Edit > New version, so the `/exec` URL stays the same.

API: every call is a `POST` with a JSON body sent as `text/plain`. See the comments in `Core.gs`.

## Run the dev mock and tests

```sh
TZ=America/New_York node --test dev/
node dev/mock_server.js                     # http://127.0.0.1:8787/?k=test-aaaa
PORT=8797 MOCK_NOW=2026-12-01T10:00:00-05:00 node dev/mock_server.js
```

The mock uses the same `Core.gs` file (loaded with `vm`), an in-memory store, and a fake calendar.
It has four fake students, `test-aaaa` through `test-dddd`, and the admin key `dev-admin-key`.
Dev-only routes: `/__noapi/` serves the page with an empty API URL, `GET /__dev/calendar` lists
the recorded calendar calls, and `POST /__dev/control` accepts
`{"fail_calendar":true, "lock_busy":true, "now":"<ISO>", "reset":true}`.
The tests stop with an error unless `TZ=America/New_York`.
