// geo-attendance.js — GPS-geofenced + face-verified attendance (flat structure)
//
// Mount BEFORE the legacy router:   app.use('/api/attendance', require('./geo-attendance'));
// (paths below don't overlap with the legacy '/', '/my', '/stats', '/export')
//
//   GET  /config                 → mode + policy the UI needs
//   GET  /nearby-offices         → eligible offices around a GPS fix (no coordinates returned)
//   POST /verify-location        → server computes distance; on success issues a single-use verificationId
//   POST /verify-face            → server compares the face descriptor to the employee's enrolled one
//   POST /submit                 → server re-checks everything and writes the attendance row
//   GET  /history                → my geofenced attendance
//
// Nothing the browser says about distance, face result or time is trusted: distance, match score,
// timestamps and the permitted radius are all computed/read on the server. Location → face → submit are
// bound together by one short-lived, single-use attendance_attempts row.
const router = require('express').Router();
const crypto = require('crypto');
const db     = require('./db');
const { authenticate } = require('./authmw');
const { logAction } = require('./audit');
const { OFFICE_SELECT } = require('./locations');
const { haversineM, validLatLng, euclidean, faceMatchPercent, geoConfig, isNum } = require('./geo-utils');

router.use(authenticate);

const fail = (res, status, message, data) => res.status(status).json({ success: false, message, ...(data ? { data } : {}) });
const idParam = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

// Only whitelisted, size-limited device fields are stored.
function cleanDevice(d) {
  if (!d || typeof d !== 'object') return {};
  const s = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  return {
    platform: s(d.platform, 40), userAgent: s(d.userAgent, 300), provider: s(d.provider, 40), appVersion: s(d.appVersion, 20),
    mockLocation: d.mockLocation === true ? true : undefined,
  };
}

router.get('/config', (req, res) => {
  const c = geoConfig();
  res.json({ success: true, data: {
    mode: c.mode, geofenceEnabled: c.mode !== 'off', legacyAllowed: c.mode !== 'enforced',
    defaultRadiusMeters: c.defaultRadiusM, maxAccuracyMeters: c.maxAccuracyM,
    livenessRequired: c.livenessRequired, faceMinPercent: c.faceMinPercent, verifyTtlMinutes: c.verifyTtlMin,
  } });
});

// ───────────────────────── verify-location ─────────────────────────
router.post('/verify-location', async (req, res) => {
  const cfg = geoConfig();
  if (cfg.mode === 'off') return fail(res, 403, 'Geofenced attendance is not enabled');
  const empId = req.user.employeeId;
  try {
    const { officeId, lat, lng, accuracy, capturedAt, device } = req.body || {};
    const oid = idParam(officeId);
    if (!oid) return fail(res, 400, 'Select a Panchayat Office first');
    if (!validLatLng(lat, lng)) return fail(res, 400, 'Invalid GPS coordinates');
    if (!isNum(accuracy) || accuracy < 0 || accuracy > 1e6) return fail(res, 400, 'GPS accuracy is missing — please retry the location capture');

    const recent = await db.query(
      `SELECT COUNT(*)::int AS c FROM attendance_attempts WHERE employee_id=$1 AND created_at > NOW() - INTERVAL '10 minutes'`, [empId]);
    if (recent.rows[0].c >= cfg.maxAttemptsPer10Min) return fail(res, 429, 'Too many attempts. Please wait a few minutes and try again.');

    const dev = cleanDevice(device);
    const flags = [];
    const o = (await db.query(`${OFFICE_SELECT} WHERE o.id = $1`, [oid])).rows[0];

    const base = { emp_lat: lat, emp_lng: lng, accuracy_m: Math.round(accuracy), device_info: JSON.stringify(dev),
      gps_captured_at: isNum(capturedAt) && capturedAt > 0 ? new Date(capturedAt) : null };
    const reject = async (status, reason, message, data) => {
      await db.query(
        `INSERT INTO attendance_attempts (id, employee_id, office_id, state, reject_reason, emp_lat, emp_lng, accuracy_m, gps_captured_at,
           office_lat, office_lng, distance_m, radius_m, device_info, risk_flags, expires_at)
         VALUES ($1,$2,$3,'location_rejected',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, NOW())`,
        [crypto.randomUUID(), empId, o ? o.id : null, reason, base.emp_lat, base.emp_lng, base.accuracy_m, base.gps_captured_at,
         o && reason === 'outside_geofence' ? o.latitude : null, o && reason === 'outside_geofence' ? o.longitude : null,
         data && data.distanceMeters !== undefined ? data.distanceMeters : null, o ? o.geofence_radius_m : null,
         base.device_info, JSON.stringify(flags)]);
      return fail(res, status, message, { reason, ...(data || {}) });
    };

    if (!o) return reject(404, 'office_not_found', 'The selected Panchayat Office was not found');
    if (!o.is_active) return reject(422, 'office_inactive', 'This Panchayat Office is inactive and cannot be used for attendance');
    if (o.coord_status !== 'verified' || o.latitude === null || o.longitude === null)
      return reject(422, 'coords_unverified', 'This Panchayat Office\'s location has not been verified yet, so attendance cannot be marked here. Please contact the administrator.');
    if (dev.mockLocation === true) return reject(422, 'mock_location', 'A mock/fake location was detected. Turn it off and try again.');

    // GPS fix freshness (position.timestamp from the device)
    if (isNum(capturedAt) && capturedAt > 0) {
      const ageSec = (Date.now() - capturedAt) / 1000;
      if (ageSec > cfg.maxLocationAgeSec) return reject(422, 'stale_location', 'Your location reading is too old. Please capture your location again.');
      if (ageSec < -60) flags.push('gps_time_in_future');
    } else flags.push('no_gps_timestamp');
    if (accuracy < 1) flags.push('accuracy_too_perfect');

    if (accuracy > cfg.maxAccuracyM)
      return reject(422, 'poor_accuracy', `GPS accuracy is too low (about ${Math.round(accuracy)} m). Move to an open area and try again.`,
        { accuracyMeters: Math.round(accuracy), maxAccuracyMeters: cfg.maxAccuracyM });

    const olat = Number(o.latitude), olng = Number(o.longitude), radius = o.geofence_radius_m;
    const dist = haversineM(lat, lng, olat, olng);
    // The decision uses the SAME 0.1 m-rounded distance that is shown to the employee and stored, so what
    // they see always agrees with the outcome (a displayed "500 m" at a 500 m radius is inside, never blocked).
    const distRounded = Math.round(dist * 10) / 10;
    const effective = cfg.accuracyMode === 'strict' ? distRounded + accuracy : distRounded;
    if (effective > radius)
      return reject(422, 'outside_geofence', `You are outside the permitted ${radius}-metre attendance location.`,
        { distanceMeters: distRounded, radiusMeters: radius });

    // Impossible-travel signal vs the employee's previous verified location (flag only — reviewed in reports)
    const prev = (await db.query(
      `SELECT emp_lat, emp_lng, created_at FROM attendance_attempts
        WHERE employee_id=$1 AND state IN ('location_verified','face_verified','face_rejected','submitted') AND created_at > NOW() - INTERVAL '6 hours'
        ORDER BY created_at DESC LIMIT 1`, [empId])).rows[0];
    if (prev) {
      const hours = (Date.now() - new Date(prev.created_at).getTime()) / 3.6e6;
      const km = haversineM(Number(prev.emp_lat), Number(prev.emp_lng), lat, lng) / 1000;
      if (hours > 0 && km > 5 && km / hours > 200) flags.push('impossible_travel');
    }

    const id = crypto.randomUUID();
    const challenge = cfg.livenessRequired ? 'blink' : null;
    await db.query(
      `INSERT INTO attendance_attempts (id, employee_id, office_id, state, emp_lat, emp_lng, accuracy_m, gps_captured_at,
         office_lat, office_lng, distance_m, radius_m, liveness_challenge, device_info, risk_flags, expires_at)
       VALUES ($1,$2,$3,'location_verified',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, NOW() + make_interval(mins => $15::int))`,
      [id, empId, o.id, lat, lng, base.accuracy_m, base.gps_captured_at, olat, olng, distRounded, radius, challenge,
       base.device_info, JSON.stringify(flags), cfg.verifyTtlMin]);

    res.json({ success: true, message: 'Location verified', data: {
      verificationId: id, distanceMeters: distRounded, radiusMeters: radius, accuracyMeters: Math.round(accuracy),
      livenessChallenge: challenge, expiresInSeconds: cfg.verifyTtlMin * 60,
      office: { id: o.id, name: o.name, gramPanchayat: o.gp_name, mandal: o.mandal_name, district: o.district_name, state: o.state_name },
    } });
  } catch (e) {
    console.error('POST /attendance/verify-location failed:', e);
    fail(res, 500, 'Could not verify your location. Please try again.');
  }
});

// ───────────────────────── verify-face ─────────────────────────
router.post('/verify-face', async (req, res) => {
  const cfg = geoConfig();
  if (cfg.mode === 'off') return fail(res, 403, 'Geofenced attendance is not enabled');
  const { verificationId, descriptor, liveness } = req.body || {};
  if (typeof verificationId !== 'string' || verificationId.length > 40) return fail(res, 400, 'verificationId is required');
  if (!Array.isArray(descriptor) || descriptor.length !== 128 || !descriptor.every((x) => isNum(x) && Math.abs(x) < 10))
    return fail(res, 400, 'A valid 128-value face descriptor is required');

  const client = await db.getPool().connect();
  try {
    await client.query('BEGIN');
    const a = (await client.query(
      `SELECT *, (expires_at <= NOW()) AS is_expired FROM attendance_attempts WHERE id=$1 FOR UPDATE`, [verificationId])).rows[0];
    if (!a || a.employee_id !== req.user.employeeId) { await client.query('ROLLBACK'); return fail(res, 404, 'Verification not found. Please verify your location again.'); }
    if (a.state === 'submitted') { await client.query('ROLLBACK'); return fail(res, 409, 'This verification has already been used'); }
    if (a.state === 'face_verified') { await client.query('ROLLBACK'); return fail(res, 409, 'Face already verified — please submit your attendance'); }
    if (a.state === 'location_rejected') { await client.query('ROLLBACK'); return fail(res, 409, 'Location was not verified'); }
    if (a.is_expired || a.state === 'expired') {
      await client.query(`UPDATE attendance_attempts SET state='expired', updated_at=NOW() WHERE id=$1 AND state<>'submitted'`, [a.id]);
      await client.query('COMMIT');
      return fail(res, 410, 'This verification has expired. Please verify your location again.', { reason: 'expired' });
    }
    if (a.face_tries >= cfg.faceMaxTries) { await client.query('ROLLBACK'); return fail(res, 429, 'Too many failed face attempts. Please verify your location again.', { reason: 'too_many_attempts' }); }

    const fd = (await client.query(`SELECT descriptor FROM face_descriptors WHERE employee_id=$1`, [req.user.employeeId])).rows[0];
    if (!fd) { await client.query('ROLLBACK'); return fail(res, 409, 'Your face is not enrolled. Please contact HR/Admin.', { reason: 'not_enrolled' }); }
    const parse = (d) => (typeof d === 'string' ? JSON.parse(d) : d);
    // Primary template + any extra samples (beard / haircut / glasses / lighting): the BEST match counts.
    const templates = [parse(fd.descriptor)];
    (await client.query(`SELECT descriptor FROM face_samples WHERE employee_id=$1 ORDER BY id DESC LIMIT 20`, [req.user.employeeId]))
      .rows.forEach((r) => templates.push(parse(r.descriptor)));

    const live = liveness && typeof liveness === 'object' ? liveness : {};
    const livenessOk = !cfg.livenessRequired || (live.passed === true && live.challenge === a.liveness_challenge);
    const pct = faceMatchPercent(Math.min(...templates.map((t) => euclidean(descriptor, t))));
    const score = Math.round(pct * 100) / 100;
    const faceOk = pct >= cfg.faceMinPercent;
    const tries = a.face_tries + 1;
    const left = Math.max(0, cfg.faceMaxTries - tries);

    if (faceOk && livenessOk) {
      await client.query(
        `UPDATE attendance_attempts SET state='face_verified', reject_reason=NULL, face_tries=$2, face_score=$3, liveness_passed=$4, updated_at=NOW() WHERE id=$1`,
        [a.id, tries, score, cfg.livenessRequired ? true : null]);
      await client.query('COMMIT');
      return res.json({ success: true, message: 'Face verified', data: { faceScore: Math.round(pct * 10) / 10, livenessPassed: cfg.livenessRequired ? true : null } });
    }

    if (faceOk && !livenessOk) {
      // The FACE matched but the liveness heuristic did not confirm. Browser blink/head-turn checks are fragile on some phones, so after a
      // few server-counted failures the employee may ask for a justified SUPERVISOR-REVIEW exception. It still needs the correct face, and the
      // attendance is permanently flagged 'liveness_exception' with the stated reason — never treated as normal verified attendance.
      if (live.exception === true) {
        const reason = String(live.reason || '').trim().slice(0, 300);
        if (a.liveness_failures < cfg.livenessExceptionAfter) { await client.query('ROLLBACK'); return fail(res, 409, 'Please try the liveness check first.', { reason: 'exception_not_available' }); }
        if (reason.length < 5) { await client.query('ROLLBACK'); return fail(res, 400, 'Please enter a short reason (at least 5 characters).', { reason: 'reason_required' }); }
        const flags = [...new Set([...(a.risk_flags || []), 'liveness_exception'])];
        await client.query(
          `UPDATE attendance_attempts SET state='face_verified', reject_reason=NULL, face_tries=$2, face_score=$3, liveness_passed=false,
             liveness_exception_reason=$4, risk_flags=$5::jsonb, updated_at=NOW() WHERE id=$1`,
          [a.id, tries, score, reason, JSON.stringify(flags)]);
        await client.query('COMMIT');
        return res.json({ success: true, message: 'Face verified — flagged for supervisor review', data: { faceScore: Math.round(pct * 10) / 10, livenessPassed: false, livenessException: true } });
      }
      await client.query(
        `UPDATE attendance_attempts SET state='face_rejected', reject_reason='liveness_failed', face_tries=$2, face_score=$3, liveness_passed=false,
           liveness_failures=liveness_failures+1, updated_at=NOW() WHERE id=$1`, [a.id, tries, score]);
      await client.query('COMMIT');
      const failures = a.liveness_failures + 1;
      return fail(res, 422, `Liveness was not confirmed (${left} attempt(s) left).`,
        { reason: 'liveness_failed', triesLeft: left, livenessFailures: failures, exceptionAvailable: failures >= cfg.livenessExceptionAfter && left > 0 });
    }

    await client.query(
      `UPDATE attendance_attempts SET state='face_rejected', reject_reason='face_mismatch', face_tries=$2, face_score=$3, liveness_passed=$4, updated_at=NOW() WHERE id=$1`,
      [a.id, tries, score, cfg.livenessRequired ? livenessOk : null]);
    await client.query('COMMIT');
    // The score is deliberately not returned on failure (it would tell an attacker how close they are).
    return fail(res, 422, `Face did not match. Please try again (${left} attempt(s) left).`, { reason: 'face_mismatch', triesLeft: left });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('POST /attendance/verify-face failed:', e);
    fail(res, 500, 'Could not verify your face. Please try again.');
  } finally {
    client.release();
  }
});

// ───────────────────────── submit ─────────────────────────
router.post('/submit', async (req, res) => {
  const cfg = geoConfig();
  if (cfg.mode === 'off') return fail(res, 403, 'Geofenced attendance is not enabled');
  const { verificationId, auditType, designation, notes } = req.body || {};
  if (typeof verificationId !== 'string' || verificationId.length > 40) return fail(res, 400, 'verificationId is required');
  if (!auditType || typeof auditType !== 'string' || auditType.length > 50) return fail(res, 400, 'Audit type is required');
  if (notes !== undefined && (typeof notes !== 'string' || notes.length > 2000)) return fail(res, 400, 'Notes are too long');

  const client = await db.getPool().connect();
  try {
    await client.query('BEGIN');
    // Row lock: two simultaneous submits of the same verification can't both succeed.
    const a = (await client.query(
      `SELECT *, (expires_at <= NOW()) AS is_expired FROM attendance_attempts WHERE id=$1 FOR UPDATE`, [verificationId])).rows[0];
    if (!a || a.employee_id !== req.user.employeeId) { await client.query('ROLLBACK'); return fail(res, 404, 'Verification not found. Please start again.'); }
    if (a.state === 'submitted') { await client.query('ROLLBACK'); return fail(res, 409, 'Attendance for this verification was already submitted'); }
    if (a.is_expired || a.state === 'expired') {
      await client.query(`UPDATE attendance_attempts SET state='expired', updated_at=NOW() WHERE id=$1`, [a.id]);
      await client.query('COMMIT');
      return fail(res, 410, 'This verification has expired. Please start again.', { reason: 'expired' });
    }
    if (a.state !== 'face_verified') { await client.query('ROLLBACK'); return fail(res, 409, 'Location and face must both be verified before submitting', { reason: 'not_verified' }); }

    // Office must STILL be active, verified and unchanged since the location check.
    const o = (await client.query(`${OFFICE_SELECT} WHERE o.id = $1`, [a.office_id])).rows[0];
    if (!o || !o.is_active || o.coord_status !== 'verified') { await client.query('ROLLBACK'); return fail(res, 422, 'This Panchayat Office is no longer available for attendance', { reason: 'office_unavailable' }); }
    if (Number(o.latitude) !== Number(a.office_lat) || Number(o.longitude) !== Number(a.office_lng) || o.geofence_radius_m !== a.radius_m) {
      await client.query('ROLLBACK'); return fail(res, 409, 'The office location was updated. Please verify your location again.', { reason: 'office_changed' });
    }

    const dup = await client.query(
      `SELECT id FROM attendance WHERE employee_id=$1 AND office_id=$2 AND attendance_source='geofence'
         AND created_at > NOW() - make_interval(mins => $3::int) LIMIT 1`, [req.user.employeeId, a.office_id, cfg.duplicateWindowMin]);
    if (dup.rows.length) { await client.query('ROLLBACK'); return fail(res, 409, 'You have already marked attendance at this office a moment ago.', { reason: 'duplicate' }); }

    const emp = (await client.query(`SELECT district, designation FROM employees WHERE employee_id=$1`, [req.user.employeeId])).rows[0] || {};
    const ins = await client.query(
      `INSERT INTO attendance
         (employee_id, employee_name, designation, district, village, mandal, audit_type, notes,
          gps_lat, gps_lng, gps_accuracy, face_verified, face_score, display_time,
          attendance_source, office_id, office_name, loc_state, loc_district, loc_mandal, loc_gram_panchayat,
          office_lat, office_lng, distance_m, radius_m, location_verified, liveness_passed, verification_id, device_info, risk_flags, liveness_exception_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,$12,$13,'geofence',$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,true,$24,$25,$26,$27,$28)
       RETURNING id`,
      [req.user.employeeId, req.user.name,
       (typeof designation === 'string' && designation.trim()) || emp.designation || '',
       emp.district || '',                       // employee's ASSIGNED district (unchanged meaning)
       o.gp_name, o.mandal_name,                 // legacy "village"/"mandal" columns now hold the real GP / mandal
       auditType.trim(), (notes || '').trim(),
       a.emp_lat, a.emp_lng, a.accuracy_m, a.face_score,
       new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),   // server time, not the client's
       o.id, o.name, o.state_name, o.district_name, o.mandal_name, o.gp_name,
       a.office_lat, a.office_lng, a.distance_m, a.radius_m, a.liveness_passed, a.id,
       a.device_info ? JSON.stringify(a.device_info) : null, JSON.stringify(a.risk_flags || []), a.liveness_exception_reason || null]);
    await client.query(`UPDATE attendance_attempts SET state='submitted', attendance_id=$2, updated_at=NOW() WHERE id=$1`, [a.id, ins.rows[0].id]);
    await client.query('COMMIT');

    logAction({ employeeId: req.user.employeeId, action: 'geo_attendance_marked', module: 'attendance', recordId: ins.rows[0].id,
      newValue: { officeId: o.id, distanceMeters: Number(a.distance_m), flags: a.risk_flags } });
    res.status(201).json({ success: true, message: 'Attendance marked successfully', data: {
      id: ins.rows[0].id, office: o.name, distanceMeters: Number(a.distance_m), riskFlags: a.risk_flags || [] } });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') return fail(res, 409, 'Attendance for this verification was already submitted');
    console.error('POST /attendance/submit failed:', e);
    fail(res, 500, 'Could not save attendance. Please try again.');
  } finally {
    client.release();
  }
});

// ───────────────────────── nearby offices ─────────────────────────
router.get('/nearby-offices', async (req, res) => {
  try {
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    if (!validLatLng(lat, lng)) return fail(res, 400, 'lat and lng are required');
    let km = Number(req.query.radiusKm); if (!Number.isFinite(km) || km <= 0) km = 2; if (km > 20) km = 20;
    const dLat = km / 111, dLng = km / (111 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
    const { rows } = await db.query(
      `${OFFICE_SELECT} WHERE o.is_active AND o.coord_status='verified' AND o.latitude BETWEEN $1 AND $2 AND o.longitude BETWEEN $3 AND $4 LIMIT 500`,
      [lat - dLat, lat + dLat, lng - dLng, lng + dLng]);
    const data = rows
      .map((r) => ({ id: r.id, name: r.name, gramPanchayat: r.gp_name, mandal: r.mandal_name, district: r.district_name,
        radiusMeters: r.geofence_radius_m, distanceMeters: Math.round(haversineM(lat, lng, Number(r.latitude), Number(r.longitude))) }))
      .filter((r) => r.distanceMeters <= km * 1000).sort((x, y) => x.distanceMeters - y.distanceMeters).slice(0, 20);
    res.json({ success: true, data });
  } catch (e) {
    console.error('GET /attendance/nearby-offices failed:', e);
    fail(res, 500, 'Could not search nearby offices');
  }
});

// ───────────────────────── my history ─────────────────────────
router.get('/history', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT id, office_name, loc_district, loc_mandal, loc_gram_panchayat, audit_type, notes, distance_m, radius_m,
              gps_accuracy, face_score, display_time, created_at
         FROM attendance WHERE employee_id=$1 AND attendance_source='geofence' ORDER BY created_at DESC LIMIT 30`, [req.user.employeeId]);
    res.json({ success: true, data: rows });
  } catch (e) {
    console.error('GET /attendance/history failed:', e);
    fail(res, 500, 'Could not load your attendance history');
  }
});

module.exports = router;
