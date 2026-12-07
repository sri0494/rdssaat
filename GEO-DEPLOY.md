# RD-SSAAT — Geofenced attendance, location master, bulk upload (deploy notes)

## 1. What changed
**New files (add to repo root):** `geo-schema.sql`, `migrate-geo.js`, `geo-utils.js`, `locations.js`, `geo-attendance.js`,
`geo-reports.js`, `admin-locations.js`, `xlsx-util.js`, `bulkEmployees.js` (rewritten), `geo.test.js`, `test-db-shim.js`.

**Existing files with small, marked edits (search for `GEO`):**
| File | Change |
|---|---|
| `server.js` | mounts the new routers (order matters), JSON 404 for unknown `/api` paths, extra rate limit on verify steps |
| `attendance.js` | old `POST /` is refused only when `GEOFENCE_MODE=enforced` |
| `faces.js` | `GET /` returns the face descriptor **only for the caller's own record** (was: everyone's) |
| `package.json` | adds `exceljs`, `multer`, script `migrate:geo`, dev deps for tests |
| `index.html` | new employee card, admin "Locations & Offices", "GPS Attendance Reports"; old attendance card untouched |

Not changed: `auth.js`, `employees.js`, `leaves.js`, `authmw.js`, `db.js`, `audit.js`, `migrate.js`, `mailer.js`, existing tables/rows.

## 2. Deploy (in this order)
1. Create branch `feature/gp-geofence-attendance`, copy the files, commit.
2. `npm install`
3. **Staging DB first:** `npm run migrate:geo` (additive; safe to re-run; existing attendance rows become `attendance_source='legacy'`).
4. Run `UI_HTML=index.html npm run test:geo` locally (needs `npm i`; uses an in-memory DB, never your real DB or SMTP).
5. Render env vars (all optional):
   | Var | Default | Meaning |
   |---|---|---|
   | `GEOFENCE_MODE` | `optional` | `off` = hidden · `optional` = both flows (pilot) · `enforced` = only geofenced flow |
   | `GEO_MAX_ACCURACY_M` | 100 | reject GPS readings worse than this |
   | `GEO_ACCURACY_MODE` | `threshold` | `strict` = distance + accuracy must be ≤ radius |
   | `GEO_MAX_LOCATION_AGE_SEC` | 180 | reject stale GPS fixes |
   | `GEO_VERIFY_TTL_MIN` | 10 | location→face→submit window |
   | `FACE_MATCH_MIN_PERCENT` | 70 | same threshold as the existing flow |
   | `GEO_FACE_MAX_TRIES` | 5 | face attempts per verification |
   | `LIVENESS_REQUIRED` | true | blink check |
   | `GEO_DUPLICATE_WINDOW_MIN` | 10 | same employee + same office |
   Already needed: `APP_URL`, `SMTP_*`, `JWT_SECRET`, `DATABASE_URL`.
6. Deploy; open `/api/employees/bulk/ping` → `{"success":true,"bulkUpload":"mounted"}`.
7. Admin → **Locations & Offices**: import the location master, then office GPS; verify offices; then pilot with `optional`; switch to `enforced` when ready.

## 3. Rollback
- Set `GEOFENCE_MODE=off` (instant, no redeploy of code): the old flow works exactly as before.
- Code rollback: redeploy the previous commit. The new tables/columns are unused by old code and can stay.
- Data rollback (only if ever needed, staging first): `DROP TABLE attendance_attempts, panchayat_office_history, location_import_log, panchayat_offices, gram_panchayats, mandals, districts, states CASCADE;` and drop the added `attendance` columns.

## 4. Import template (16 columns, exact order)
State Code, State Name, District Code, District Name, Mandal Code, Mandal Name, Gram Panchayat Code, Gram Panchayat Name,
Panchayat Office Code, Panchayat Office Name, Office Address, Latitude, Longitude, GPS Verification Status, Geofence Radius Metres, Active Status.
Download it from Admin → Locations & Offices. Re-importing is safe (matched by official code, never duplicated).

## 5. Known limitations / data still needed
- **No location data is included.** Obtain the official district/mandal/GP list (e.g. LGD download) and map it to the template. **Actual Panchayat Office coordinates must come from an authorised source or a field survey** — nothing is invented; offices without verified coordinates can't be used.
- GPS and a browser cannot prove presence. Signals recorded: stale fix, impossible travel, over-perfect accuracy, mock flag (only if a native wrapper supplies it). They are flagged in reports, not blocked (except mock flag / stale).
- **Liveness is a basic blink check performed in the browser**; the server verifies the employee's face descriptor and requires the liveness flag, but a determined attacker controlling the client could fake it. For stronger assurance use a managed liveness service.
- Face matching still computes the descriptor in the browser (face-api.js); the server compares it to the stored one. Models/threshold unchanged.
- No native Android/iOS code exists in the repo files provided; mobile browsers use the same web flow. A native app would call the same endpoints and could add real mock-location/device-integrity signals (`device.mockLocation`).
- Authorised exception workflow (genuine GPS failure / field duty) is **not built yet** — failed attempts are logged; an approval flow is a follow-up.
- Haversine on a sphere differs from the WGS-84 ellipsoid by ≤0.3 % (≈1.5 m at 500 m).
- Employees do not receive office coordinates (only distance) — a deliberate hardening versus the spec's step 3.
- Imports run in one request: up to 25,000 rows / 15 MB; split bigger files.
