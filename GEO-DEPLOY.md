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

---
# Email not arriving? (forgot password / invites)

**Why it looks "sent" but isn't:** `auth.js` always answers "check your email" (so nobody can probe which emails exist), even when no account matches or the SMTP send fails. The truth is in the server log and in the new **Admin → Email Test** screen.

**Most likely cause on Render:** FREE web services block outbound SMTP ports 25/465/587 (since 26 Sep 2025). Paid instances allow 465/587 (never 25). GMass working proves your Gmail credentials are fine, not that Render can reach Gmail.

## 1. Triage in Neon (30 seconds)
```sql
-- Did the click reach the "send" step? A new row appears per request (max one per account per minute)
SELECT employee_id, created_at, used, expires_at FROM password_reset_tokens ORDER BY id DESC LIMIT 5;
-- Does an ACTIVE account exist for the email you typed?
SELECT employee_id, email, is_active FROM employees WHERE LOWER(email) = LOWER('you@example.com');
-- Who has no email at all? (migrate.js creates the admin WITHOUT an email)
SELECT employee_id, name FROM employees WHERE email IS NULL OR email = '';
-- Give the admin a real email
UPDATE employees SET email = 'you@yourdomain.com' WHERE employee_id = 'admin';
```
- **No new token row** → no active employee has that email (fix the data above).
- **New token row, no mail** → the account was found; the SEND failed (transport problem) → step 2.

## 2. See the real error
Deploy, then Render → Logs. At startup you'll see `📧 Email check: OK …` or `PROBLEM … HINT: …`. Each send logs `[mail] … delivered via …` or `FAILED … HINT …`.
In the app: **Admin → Email Test → Check connection / Send test email** shows the same error in plain English.

## 3. Fix (pick one)
**A. Keep Gmail SMTP** → upgrade the Render service to a paid instance. Env: `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_USER=<full gmail>`, `SMTP_PASS=<16-char App Password, no spaces>`, `SMTP_FROM=RD-SSAAT <same gmail>`.
**B. Free plan → HTTP email API (port 443, not blocked):**
1. Create a Brevo account → *Senders & IP* → add and verify your sender address (a domain address such as noreply@yourdomain is best; a @gmail.com sender may land in spam).
2. *SMTP & API → API keys* → create a key.
3. Render env: `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY=<key>`, `SMTP_FROM=RD-SSAAT <verified sender>`. (Resend works too: `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, and a verified domain.)
4. Redeploy → Admin → Email Test → Send test email. Check the spam folder on the first try.
Brevo's free plan has a daily sending cap — check their current limits.

---
# Face / blink check fails on a phone ("No blink detected")

**What changed:** the blink detector now learns each person's own open-eye level and treats a clear dip + re-open as a blink (one closed frame is enough, because phone cameras only give a few frames per second). It also waits for the camera video to be playing, and it now says which part failed: **"No face found"** (hold the phone at eye level, whole face in frame, good light) vs **"Face found but no blink"** (look straight at the camera, blink slowly once, no glare on glasses). While scanning it shows live feedback ("Blink now — eyes 92% open").

**Emergency switch (no redeploy of code):** if some phones still fail, set `LIVENESS_REQUIRED=false` in Render and redeploy/restart. Attendance then needs location + face match only; rows record liveness as *not checked* (NULL), never "passed". Turn it back on later. A wrong face is still rejected.

**Tuning data:** if it still fails on a specific phone, note the live "eyes NN% open" value shown while blinking and the "No face found / no blink" message — that tells which part to adjust.

# Mobile layout
Fixed at 390 px width on: employee geofence card, Locations & Offices (tiles, import, table, editor), GPS reports, Email Test. The page no longer scrolls sideways. Existing older screens were not re-audited. See `screenshots/` for before/after.

---
## Update — liveness is now "blink OR slow head turn" (replaces blink-only)
Field result: the blink-only check found the face but missed real blinks on a phone (phone cameras give few frames per second and the face landmarks barely move when the eyelid closes). The check now passes on **either** a blink (dip of ≥12 % below this person's own open-eye level, then re-open) **or** a slow head turn (nose-tip sideways swing ≥ 0.28 of the eye span; tilting the head does not count). On failure the screen prints what it measured, e.g. `scan: 24 frames (4.8/s), lowest eye openness 93%, head movement 6%` — send those numbers if it still fails and the thresholds can be tuned from real data.
Staff instruction: *keep your whole face in the frame, then blink once — or slowly turn your head left and right.*
Emergency switch unchanged: `LIVENESS_REQUIRED=false` in Render.
Security note: both signals stop a still photo, not a replayed video. The server-side face match and the GPS geofence remain the main controls.

## Update — Employee Management list on phones
Edit/Delete buttons used to spill past the card. Rows now stack: details, status badge, then Edit | Delete side by side. Other older list screens were not audited.

---
# Update (build 2026-12-14.6): why fixes "didn't show up", supervisor review, extra face samples, desktop list

## 1. "I deployed but still see the old screen"
`server.js` served HTML with `maxAge: '1d'`, so phones kept an old `index.html` for up to a day. HTML is now sent with `Cache-Control: no-cache` (other files still cached). The attendance card shows **"App build 2026-12-14.6"** at the bottom — if you don't see that line, the phone is running an old version (reload; if needed clear the site data once).

## 2. Liveness no longer blocks people permanently
- Liveness = blink **or** slow head turn (unchanged).
- Every failed scan is now **sent to the server and counted** (the face is still checked).
- After `LIVENESS_EXCEPTION_AFTER` (default 2) counted failures, the employee sees **"Can't complete the liveness check?"** and may mark attendance **for supervisor review**: they must still pass the **face match**, and must type a reason (≥5 characters).
- Such attendance is permanently flagged `liveness_exception` with the reason; `liveness_passed = false` (never "passed"). Find them in **GPS Attendance Reports → "Suspicious only"** and the new **Review exceptions** tile; the reason is in the report and Excel export.
- A **wrong face can never use this path.** Residual risk: a good photo of the right person could be used through the review path — that is exactly why it is flagged for a human to check.
- Settings: `LIVENESS_EXCEPTION_AFTER`, `LIVENESS_REQUIRED=false` (switch the check off entirely).

## 3. Beard / haircut / glasses / lighting changes → extra face samples
Instead of loosening the match bar for everybody, enroll the person again as an **extra sample**:
Admin → Employee Management → **Enroll Face** → select the employee → tick **"Add as an extra sample"** → (optional label, e.g. "with beard") → Start Capture. The existing face is kept. At verification the server uses the **best match across the main template + extra samples** (max `FACE_SAMPLES_MAX`, default 5).
Safeguards: admin/HR only; a sample must still look like the enrolled person (`FACE_SAMPLE_MAX_DISTANCE`, default 0.6) so a stranger cannot be added under someone's account; the API never returns biometric data; removing someone's face enrolment also removes their samples.
Tip: enroll with good frontal light; add a sample when a person's look changes a lot. Watch **Face match %** in the reports — people sitting just above 70 % are the ones to give an extra sample.
The match bar itself is unchanged (70 %, `FACE_MATCH_MIN_PERCENT`).

## 4. Database
New: table `face_samples`; columns `attendance_attempts.liveness_failures`, `attendance_attempts.liveness_exception_reason`, `attendance.liveness_exception_reason`. All additive. **The server now applies `geo-schema.sql` itself at every start** (idempotent; look for "Geo schema : up to date" in the Render log; disable with `AUTO_MIGRATE_GEO=false`). `npm run migrate:geo` still works.

## 5. Desktop employee list
The name column was being crushed to ~8 px beside the buttons in narrow cards. Rows now wrap by available width: buttons sit under the name when the card is narrow (desktop and phone).

## 6. Honest limits
- "Deep facial feature" liveness (a trained anti-spoof model, or a managed liveness service) was NOT added: it can't be validated without real devices here. If you need stronger assurance later, use a managed liveness service (the review/exception design stays useful as the fallback).
- Nothing here was tried on a physical phone; the blink/turn thresholds are the part most likely to need tuning — the failure message prints what it measured (`scan: N frames, lowest eye openness X%, head movement Y%`).
