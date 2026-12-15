// geo-reports.js — reports for geofenced attendance (flat structure)
// Mount:  app.use('/api/geo-reports', require('./geo-reports'));
//   GET /            successful geofenced attendance (filters: from,to,district,mandal,gramPanchayat,officeId,employeeId,flagged=1)
//   GET /attempts    EVERY attempt incl. rejected ones (outcome=success|failed, reason, ...)
//   GET /summary     counts by outcome / reason / district for the period
//   GET /export      .xlsx of either report (?type=attendance|attempts, same filters)
// Successful attendance and failed verification attempts are deliberately separate reports.
// Uses the existing role_permissions matrix for module 'attendance' (view / export).
const router = require('express').Router();
const db     = require('./db');
const { authenticate, authorize, requirePermission } = require('./authmw');
const { ExcelJS } = require('./xlsx-util');

router.use(authenticate, authorize('admin', 'manager', 'hr'));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const like = (q) => `%${String(q).trim().replace(/[\\%_]/g, '\\$&')}%`;

function paging(req, max = 200) {
  let page = parseInt(req.query.page, 10), limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(page) || page < 1) page = 1;
  if (!Number.isFinite(limit) || limit < 1) limit = 50;
  if (limit > max) limit = max;
  return { page, limit, offset: (page - 1) * limit };
}

// Builds WHERE for either table; `t` = alias, `cols` = column names for each filter in that table.
function buildWhere(req, t, cols) {
  const conds = [], params = [];
  const add = (sql, v) => { params.push(v); conds.push(sql.replace(/\$\$/g, `$${params.length}`)); };
  const { from, to, district, mandal, gramPanchayat, officeId, employeeId } = req.query;
  if (DATE_RE.test(from || '')) add(`(${t}.created_at AT TIME ZONE 'Asia/Kolkata')::date >= $$::date`, from);
  if (DATE_RE.test(to || ''))   add(`(${t}.created_at AT TIME ZONE 'Asia/Kolkata')::date <= $$::date`, to);
  if (district && cols.district)           add(`${cols.district} ILIKE $$`, like(district));
  if (mandal && cols.mandal)               add(`${cols.mandal} ILIKE $$`, like(mandal));
  if (gramPanchayat && cols.gramPanchayat) add(`${cols.gramPanchayat} ILIKE $$`, like(gramPanchayat));
  if (Number.isInteger(Number(officeId)) && Number(officeId) > 0) add(`${t}.office_id = $$`, Number(officeId));
  if (employeeId) add(`${t}.employee_id = $$`, String(employeeId));
  return { conds, params };
}

const ATT_COLS = { district: 'a.loc_district', mandal: 'a.loc_mandal', gramPanchayat: 'a.loc_gram_panchayat' };
const ATM_COLS = { district: 'd.name', mandal: 'm.name', gramPanchayat: 'g.name' };

const ATT_SELECT = `
  SELECT a.id, a.employee_id, a.employee_name, e.mobile, a.designation, a.district AS assigned_district,
         a.office_id, a.office_name, a.loc_state, a.loc_district, a.loc_mandal, a.loc_gram_panchayat, a.audit_type, a.notes,
         a.gps_lat, a.gps_lng, a.gps_accuracy, a.office_lat, a.office_lng, a.distance_m, a.radius_m,
         a.face_score, a.liveness_passed, a.liveness_exception_reason, a.risk_flags, a.verification_id, a.display_time, a.created_at
  FROM attendance a JOIN employees e ON e.employee_id = a.employee_id`;

const ATM_SELECT = `
  SELECT t.id, t.employee_id, e.name AS employee_name, t.office_id, o.name AS office_name, d.name AS loc_district, m.name AS loc_mandal, g.name AS loc_gram_panchayat,
         t.state, t.reject_reason, t.emp_lat, t.emp_lng, t.accuracy_m, t.distance_m, t.radius_m, t.face_score, t.face_tries,
         t.liveness_passed, t.liveness_failures, t.liveness_exception_reason, t.risk_flags, t.created_at
  FROM attendance_attempts t JOIN employees e ON e.employee_id = t.employee_id
  LEFT JOIN panchayat_offices o ON o.id = t.office_id LEFT JOIN gram_panchayats g ON g.id = o.gram_panchayat_id
  LEFT JOIN mandals m ON m.id = g.mandal_id LEFT JOIN districts d ON d.id = m.district_id`;

async function attendanceQuery(req, { limit, offset }) {
  const { conds, params } = buildWhere(req, 'a', ATT_COLS);
  conds.push(`a.attendance_source = 'geofence'`);
  if (req.query.flagged === '1') conds.push(`jsonb_array_length(COALESCE(a.risk_flags,'[]'::jsonb)) > 0`);
  const where = 'WHERE ' + conds.join(' AND ');
  const total = (await db.query(`SELECT COUNT(*)::int c FROM attendance a ${where}`, params)).rows[0].c;
  const lim = limit === null ? '' : ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  const { rows } = await db.query(`${ATT_SELECT} ${where} ORDER BY a.created_at DESC${lim}`, limit === null ? params : [...params, limit, offset]);
  return { rows, total };
}

async function attemptsQuery(req, { limit, offset }) {
  const { conds, params } = buildWhere(req, 't', ATM_COLS);
  const outcome = req.query.outcome;
  if (outcome === 'success') conds.push(`t.state = 'submitted'`);
  else if (outcome === 'failed') conds.push(`t.state IN ('location_rejected','face_rejected')`);
  else if (outcome === 'incomplete') conds.push(`t.state IN ('location_verified','face_verified','expired')`);
  if (req.query.reason) { params.push(String(req.query.reason).slice(0, 60)); conds.push(`t.reject_reason = $${params.length}`); }
  if (req.query.flagged === '1') conds.push(`jsonb_array_length(t.risk_flags) > 0`);
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const total = (await db.query(`SELECT COUNT(*)::int c FROM attendance_attempts t LEFT JOIN panchayat_offices o ON o.id=t.office_id LEFT JOIN gram_panchayats g ON g.id=o.gram_panchayat_id LEFT JOIN mandals m ON m.id=g.mandal_id LEFT JOIN districts d ON d.id=m.district_id ${where}`, params)).rows[0].c;
  const lim = limit === null ? '' : ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  const { rows } = await db.query(`${ATM_SELECT} ${where} ORDER BY t.created_at DESC${lim}`, limit === null ? params : [...params, limit, offset]);
  return { rows, total };
}

router.get('/', requirePermission('attendance', 'view'), async (req, res) => {
  try {
    const p = paging(req); const { rows, total } = await attendanceQuery(req, p);
    res.json({ success: true, data: rows, total, page: p.page, limit: p.limit });
  } catch (e) { console.error('GET /geo-reports failed:', e); res.status(500).json({ success: false, message: 'Could not load the report' }); }
});

router.get('/attempts', requirePermission('attendance', 'view'), async (req, res) => {
  try {
    const p = paging(req); const { rows, total } = await attemptsQuery(req, p);
    res.json({ success: true, data: rows, total, page: p.page, limit: p.limit });
  } catch (e) { console.error('GET /geo-reports/attempts failed:', e); res.status(500).json({ success: false, message: 'Could not load attempts' }); }
});

router.get('/summary', requirePermission('attendance', 'view'), async (req, res) => {
  try {
    const { conds, params } = buildWhere(req, 't', {});
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const byOutcome = (await db.query(
      `SELECT t.state, COALESCE(t.reject_reason,'') AS reason, COUNT(*)::int AS count FROM attendance_attempts t ${where} GROUP BY 1,2 ORDER BY 3 DESC`, params)).rows;
    const flagged = (await db.query(`SELECT COUNT(*)::int c FROM attendance_attempts t ${where ? where + ' AND' : 'WHERE'} jsonb_array_length(t.risk_flags) > 0`, params)).rows[0].c;
    const byDistrict = (await db.query(
      `SELECT COALESCE(a.loc_district,'(unknown)') AS district, COUNT(*)::int AS count FROM attendance a
        WHERE a.attendance_source='geofence' ${conds.length ? 'AND ' + conds.join(' AND ').replace(/\bt\./g, 'a.') : ''} GROUP BY 1 ORDER BY 2 DESC LIMIT 50`, params)).rows;
    const sum = (f) => byOutcome.filter(f).reduce((n, r) => n + r.count, 0);
    res.json({ success: true, data: {
      submitted: sum((r) => r.state === 'submitted'),
      locationRejected: sum((r) => r.state === 'location_rejected'),
      outsideGeofence: sum((r) => r.reason === 'outside_geofence'),
      poorAccuracy: sum((r) => r.reason === 'poor_accuracy'),
      unverifiedOfficeAttempts: sum((r) => r.reason === 'coords_unverified'),
      faceRejected: sum((r) => r.state === 'face_rejected' && r.reason === 'face_mismatch'),
      livenessFailed: sum((r) => r.reason === 'liveness_failed'),
      livenessExceptions: (await db.query(`SELECT COUNT(*)::int c FROM attendance_attempts t ${where ? where + ' AND' : 'WHERE'} t.state='submitted' AND t.liveness_exception_reason IS NOT NULL`, params)).rows[0].c,
      flaggedSuspicious: flagged, byOutcome, byDistrict } });
  } catch (e) { console.error('GET /geo-reports/summary failed:', e); res.status(500).json({ success: false, message: 'Could not load the summary' }); }
});

router.get('/export', requirePermission('attendance', 'export'), async (req, res) => {
  try {
    const type = req.query.type === 'attempts' ? 'attempts' : 'attendance';
    const { rows } = type === 'attempts' ? await attemptsQuery(req, { limit: 20000, offset: 0 }) : await attendanceQuery(req, { limit: 20000, offset: 0 });
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet(type === 'attempts' ? 'Attempts' : 'Attendance');
    const cols = type === 'attempts'
      ? [['Time', 'created_at', 22], ['Employee ID', 'employee_id', 14], ['Name', 'employee_name', 22], ['District', 'loc_district', 18], ['Mandal', 'loc_mandal', 18],
         ['Gram Panchayat', 'loc_gram_panchayat', 22], ['Office', 'office_name', 28], ['Outcome', 'state', 18], ['Reason', 'reject_reason', 20],
         ['Distance (m)', 'distance_m', 12], ['Radius (m)', 'radius_m', 11], ['GPS accuracy (m)', 'accuracy_m', 14], ['Face match %', 'face_score', 12], ['Liveness failures', 'liveness_failures', 12], ['Liveness exception reason', 'liveness_exception_reason', 30], ['Risk flags', 'risk_flags', 26]]
      : [['Time', 'created_at', 22], ['Employee ID', 'employee_id', 14], ['Name', 'employee_name', 22], ['Mobile', 'mobile', 13], ['Assigned district', 'assigned_district', 18],
         ['Attendance district', 'loc_district', 18], ['Mandal', 'loc_mandal', 18], ['Gram Panchayat', 'loc_gram_panchayat', 22], ['Office', 'office_name', 28],
         ['Audit type', 'audit_type', 14], ['Distance (m)', 'distance_m', 12], ['Radius (m)', 'radius_m', 11], ['GPS accuracy (m)', 'gps_accuracy', 14],
         ['Face match %', 'face_score', 12], ['Liveness', 'liveness_passed', 10], ['Liveness exception reason', 'liveness_exception_reason', 30], ['Risk flags', 'risk_flags', 26], ['Notes', 'notes', 30]];
    ws.columns = cols.map(([header, key, width]) => ({ header, key, width }));
    ws.getRow(1).font = { bold: true };
    rows.forEach((r) => ws.addRow(Object.fromEntries(cols.map(([, k]) => {
      let v = r[k];
      if (k === 'created_at' && v) v = new Date(v).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      if (k === 'risk_flags') v = Array.isArray(v) ? v.join(', ') : '';
      if (k === 'liveness_passed') v = v === null || v === undefined ? '' : (v ? 'Yes' : 'No');
      if (['distance_m', 'face_score'].includes(k) && v !== null && v !== undefined) v = Number(v);
      return [k, v];
    }))));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="geo-${type}-${Date.now()}.xlsx"`);
    await wb.xlsx.write(res); res.end();
  } catch (e) { console.error('GET /geo-reports/export failed:', e); if (!res.headersSent) res.status(500).json({ success: false, message: 'Could not export' }); }
});

module.exports = router;
