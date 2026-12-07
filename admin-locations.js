// admin-locations.js — location master + Panchayat Office GPS management (flat structure)
// Mount BEFORE the existing admin router:   app.use('/api/admin', require('./admin-locations'));
//
//   GET  /panchayat-offices                 list/filter (with coordinates)
//   POST /panchayat-offices                 add an office
//   PUT  /panchayat-offices/:id             edit coordinates / radius / verified / active
//   GET  /panchayat-offices/:id/history     coordinate + radius audit trail
//   GET  /panchayat-offices/template        16-column Excel template
//   POST /panchayat-offices/import          office GPS import (needs Latitude/Longitude + a source)
//   POST /location-master/import            district/mandal/GP (+ office names) import — coordinates ignored
//   GET  /location-master/summary           counts, verified/unverified, gaps
//   GET  /location-master/import-status     recent imports (source + date)
//   GET  /location-master/validation-errors ?importId=&format=json|xlsx
//
// Permissions come from role_permissions (module 'locations'): admin full, hr view.
// Imports are idempotent (upsert by official code) and validate every row; bad rows are reported, good
// rows are applied. Coordinates are NEVER invented: an office without verified coordinates can't be used.
const router = require('express').Router();
const db     = require('./db');
const { authenticate, requirePermission } = require('./authmw');
const { logAction } = require('./audit');
const { readTable, uploadSingle, checkFileType, ExcelJS } = require('./xlsx-util');
const { validLatLng, inIndia } = require('./geo-utils');
const { OFFICE_SELECT } = require('./locations');

router.use(authenticate);

const MAX_IMPORT_ROWS = 25000;
const CODE_RE = /^[A-Za-z0-9_-]{1,20}$/;
const OFFICE_CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/;

// ─────────────── the 16-column template (exact order from the spec) ───────────────
const COLUMNS = [
  { key: 'stateCode',  header: 'State Code',            req: true,  aliases: ['statecode'] },
  { key: 'stateName',  header: 'State Name',            req: true,  aliases: ['statename', 'state'] },
  { key: 'districtCode', header: 'District Code',       req: true,  aliases: ['districtcode'] },
  { key: 'districtName', header: 'District Name',       req: true,  aliases: ['districtname', 'district'] },
  { key: 'mandalCode', header: 'Mandal Code',           req: true,  aliases: ['mandalcode', 'subdistrictcode'] },
  { key: 'mandalName', header: 'Mandal Name',           req: true,  aliases: ['mandalname', 'mandal', 'subdistrictname'] },
  { key: 'gpCode',     header: 'Gram Panchayat Code',   req: true,  aliases: ['grampanchayatcode', 'gpcode'] },
  { key: 'gpName',     header: 'Gram Panchayat Name',   req: true,  aliases: ['grampanchayatname', 'gpname', 'grampanchayat'] },
  { key: 'officeCode', header: 'Panchayat Office Code', req: false, aliases: ['panchayatofficecode', 'officecode'] },
  { key: 'officeName', header: 'Panchayat Office Name', req: false, aliases: ['panchayatofficename', 'officename'] },
  { key: 'address',    header: 'Office Address',        req: false, aliases: ['officeaddress', 'address'] },
  { key: 'latitude',   header: 'Latitude',              req: false, aliases: ['latitude', 'lat'] },
  { key: 'longitude',  header: 'Longitude',             req: false, aliases: ['longitude', 'lng', 'lon', 'long'] },
  { key: 'gpsStatus',  header: 'GPS Verification Status', req: false, aliases: ['gpsverificationstatus', 'gpsstatus', 'verificationstatus'] },
  { key: 'radius',     header: 'Geofence Radius Metres', req: false, aliases: ['geofenceradiusmetres', 'geofenceradiusmeters', 'radiusmetres', 'radius'] },
  { key: 'active',     header: 'Active Status',         req: false, aliases: ['activestatus', 'active', 'status'] },
].map((c) => ({ ...c, required: false })); // header presence is checked per import mode below

const HIERARCHY_KEYS = ['stateCode', 'stateName', 'districtCode', 'districtName', 'mandalCode', 'mandalName', 'gpCode', 'gpName'];
const OFFICE_KEYS    = ['officeCode', 'officeName', 'latitude', 'longitude'];
const label = (k) => COLUMNS.find((c) => c.key === k).header;

const chunk = (arr, n = 1000) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const idParam = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const parseActive = (v) => {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return null;
  if (['active', 'yes', 'y', 'true', '1'].includes(s)) return true;
  if (['inactive', 'no', 'n', 'false', '0'].includes(s)) return false;
  return undefined; // invalid
};
const parseStatus = (v) => {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return '';
  if (['verified', 'yes', 'true', '1'].includes(s)) return 'verified';
  if (['unverified', 'not verified', 'no', 'false', '0', 'pending'].includes(s)) return 'unverified';
  return null; // invalid
};
const parseCoord = (v) => (/^-?\d{1,3}(\.\d+)?$/.test(String(v).trim()) ? Number(v) : NaN);

// ═════════════════════════ Offices: list / create / edit / history ═════════════════════════
router.get('/panchayat-offices', requirePermission('locations', 'view'), async (req, res, next) => {
  if (['template', 'import'].includes(req.path.split('/')[1])) return next();
  try {
    let page = parseInt(req.query.page, 10), limit = parseInt(req.query.limit, 10);
    if (!Number.isFinite(page) || page < 1) page = 1;
    if (!Number.isFinite(limit) || limit < 1) limit = 50;
    if (limit > 200) limit = 200;
    const conds = [], params = [];
    const add = (sql, v) => { params.push(v); conds.push(sql.replace('?', `$${params.length}`)); };
    if (idParam(req.query.districtId)) add('d.id = ?', idParam(req.query.districtId));
    if (idParam(req.query.mandalId)) add('m.id = ?', idParam(req.query.mandalId));
    if (idParam(req.query.gramPanchayatId)) add('g.id = ?', idParam(req.query.gramPanchayatId));
    if (['verified', 'unverified'].includes(req.query.coordStatus)) add('o.coord_status = ?', req.query.coordStatus);
    if (req.query.active === '1') conds.push('o.is_active = true'); else if (req.query.active === '0') conds.push('o.is_active = false');
    if (req.query.q) {
      params.push(`%${String(req.query.q).trim().replace(/[\\%_]/g, '\\$&')}%`);
      conds.push(`(o.name ILIKE $${params.length} OR o.code ILIKE $${params.length} OR g.name ILIKE $${params.length})`);
    }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const total = await db.query(`SELECT COUNT(*)::int AS c FROM panchayat_offices o JOIN gram_panchayats g ON g.id=o.gram_panchayat_id JOIN mandals m ON m.id=g.mandal_id JOIN districts d ON d.id=m.district_id ${where}`, params);
    const { rows } = await db.query(
      `${OFFICE_SELECT.replace('SELECT o.*,', 'SELECT o.*, vb.name AS verified_by_name,')} LEFT JOIN employees vb ON vb.employee_id = o.coord_verified_by
        ${where} ORDER BY d.name, m.name, g.name, o.name LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset(page, limit)]);
    res.json({ success: true, data: rows.map(shapeAdmin), total: total.rows[0].c, page, limit });
  } catch (e) {
    console.error('GET /admin/panchayat-offices failed:', e);
    res.status(500).json({ success: false, message: 'Could not load panchayat offices' });
  }
});
const offset = (page, limit) => (page - 1) * limit;

function shapeAdmin(r) {
  return {
    id: r.id, code: r.code, name: r.name, address: r.address,
    gramPanchayatId: r.gram_panchayat_id, gramPanchayat: r.gp_name, mandalId: r.mandal_id, mandal: r.mandal_name,
    districtId: r.district_id, district: r.district_name, state: r.state_name,
    latitude: r.latitude === null ? null : Number(r.latitude), longitude: r.longitude === null ? null : Number(r.longitude),
    coordStatus: r.coord_status, coordSource: r.coord_source, coordVerifiedAt: r.coord_verified_at, coordVerifiedBy: r.verified_by_name || r.coord_verified_by,
    radiusMeters: r.geofence_radius_m, isActive: r.is_active, updatedAt: r.updated_at,
  };
}

function validateOfficeBody(b, { partial }) {
  const out = {}; const errs = [];
  if (!partial || b.name !== undefined) { const n = String(b.name || '').trim(); if (!n || n.length > 200) errs.push('Office name is required (max 200)'); out.name = n; }
  if (b.address !== undefined) out.address = String(b.address || '').slice(0, 1000);
  if (b.latitude !== undefined || b.longitude !== undefined) {
    const lat = b.latitude === null || b.latitude === '' ? null : Number(b.latitude), lng = b.longitude === null || b.longitude === '' ? null : Number(b.longitude);
    if (b.latitude === undefined || b.longitude === undefined) errs.push('Send both latitude and longitude together');
    else if (lat === null && lng === null) { out.latitude = null; out.longitude = null; }
    else if (!validLatLng(lat, lng)) errs.push('Latitude/longitude are not valid numbers in range');
    else if (!inIndia(lat, lng)) errs.push('Coordinates are outside India — latitude and longitude may be swapped');
    else { out.latitude = lat; out.longitude = lng; }
  }
  if (b.radiusMeters !== undefined) {
    const r = Number(b.radiusMeters);
    if (!Number.isInteger(r) || r < 10 || r > 5000) errs.push('Geofence radius must be a whole number between 10 and 5000 metres'); else out.radius = r;
  }
  if (b.isActive !== undefined) out.isActive = b.isActive === true || b.isActive === 'true';
  if (b.verified !== undefined) out.verified = b.verified === true || b.verified === 'true';
  if (b.source !== undefined) out.source = String(b.source || '').trim().slice(0, 200);
  return { out, errs };
}

router.post('/panchayat-offices', requirePermission('locations', 'create'), async (req, res, next) => {
  if (req.path !== '/panchayat-offices') return next();
  try {
    const b = req.body || {};
    const gpId = idParam(b.gramPanchayatId);
    const code = String(b.code || '').trim();
    if (!gpId) return res.status(400).json({ success: false, message: 'gramPanchayatId is required' });
    if (!OFFICE_CODE_RE.test(code)) return res.status(400).json({ success: false, message: 'Office code is required (letters, numbers, . - _ ; max 40)' });
    const { out, errs } = validateOfficeBody(b, { partial: false });
    if (errs.length) return res.status(400).json({ success: false, message: errs.join('; ') });
    const hasCoords = out.latitude !== undefined && out.latitude !== null;
    if (out.verified && (!hasCoords || !out.source)) return res.status(400).json({ success: false, message: 'To mark coordinates verified, provide latitude, longitude and the coordinate source' });
    const gp = await db.query('SELECT id FROM gram_panchayats WHERE id=$1', [gpId]);
    if (!gp.rows.length) return res.status(404).json({ success: false, message: 'Gram Panchayat not found' });

    const status = out.verified ? 'verified' : 'unverified';
    const { rows } = await db.query(
      `INSERT INTO panchayat_offices (gram_panchayat_id, code, name, address, latitude, longitude, coord_status, coord_source,
         coord_verified_at, coord_verified_by, geofence_radius_m, is_active, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::varchar,$8, CASE WHEN $7::varchar='verified' THEN NOW() END, CASE WHEN $7::varchar='verified' THEN $9::varchar END, $10,$11,$9::varchar,$9::varchar) RETURNING id`,
      [gpId, code, out.name, out.address || '', hasCoords ? out.latitude : null, hasCoords ? out.longitude : null, status, out.source || null,
       req.user.employeeId, out.radius || 500, out.isActive !== false]);
    await db.query(`INSERT INTO panchayat_office_history (office_id, changed_by, change_type, new_value) VALUES ($1,$2,'created',$3)`,
      [rows[0].id, req.user.employeeId, JSON.stringify({ code, latitude: out.latitude ?? null, longitude: out.longitude ?? null, radius: out.radius || 500, status })]);
    logAction({ employeeId: req.user.employeeId, action: 'panchayat_office_created', module: 'locations', recordId: rows[0].id, newValue: { code, name: out.name } });
    res.status(201).json({ success: true, message: 'Panchayat office added', data: { id: rows[0].id } });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ success: false, message: 'An office with this code already exists' });
    console.error('POST /admin/panchayat-offices failed:', e);
    res.status(500).json({ success: false, message: 'Could not add the office' });
  }
});

router.put('/panchayat-offices/:id', requirePermission('locations', 'edit'), async (req, res) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: 'Invalid office id' });
  const { out, errs } = validateOfficeBody(req.body || {}, { partial: true });
  if (errs.length) return res.status(400).json({ success: false, message: errs.join('; ') });
  const client = await db.getPool().connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query('SELECT * FROM panchayat_offices WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Office not found' }); }

    const next = {
      name: out.name ?? cur.name, address: out.address ?? cur.address,
      latitude: out.latitude !== undefined ? out.latitude : (cur.latitude === null ? null : Number(cur.latitude)),
      longitude: out.longitude !== undefined ? out.longitude : (cur.longitude === null ? null : Number(cur.longitude)),
      radius: out.radius ?? cur.geofence_radius_m, isActive: out.isActive ?? cur.is_active,
      source: out.source !== undefined ? out.source : cur.coord_source,
    };
    const coordsChanged = Number(cur.latitude) !== Number(next.latitude) || Number(cur.longitude) !== Number(next.longitude)
      || (cur.latitude === null) !== (next.latitude === null);
    // Moving the pin invalidates the old verification unless the admin verifies it in the same request.
    let status = cur.coord_status;
    if (coordsChanged) status = 'unverified';
    if (out.verified === true) {
      if (next.latitude === null || !next.source) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'To verify, the office needs coordinates and a coordinate source' }); }
      status = 'verified';
    } else if (out.verified === false) status = 'unverified';
    if (status === 'verified' && (next.latitude === null)) status = 'unverified';

    const newlyVerified = status === 'verified' && (cur.coord_status !== 'verified' || coordsChanged);
    await client.query(
      `UPDATE panchayat_offices SET name=$2, address=$3, latitude=$4, longitude=$5, geofence_radius_m=$6, is_active=$7,
         coord_status=$8::varchar, coord_source=$9::varchar,
         coord_verified_at = CASE WHEN $10::boolean THEN NOW() WHEN $8::varchar='verified' THEN coord_verified_at ELSE NULL END,
         coord_verified_by = CASE WHEN $10::boolean THEN $11::varchar WHEN $8::varchar='verified' THEN coord_verified_by ELSE NULL END,
         updated_by=$11::varchar, updated_at=NOW() WHERE id=$1`,
      [id, next.name, next.address, next.latitude, next.longitude, next.radius, next.isActive, status, next.source, newlyVerified, req.user.employeeId]);

    const hist = [];
    const H = (type, o, n) => hist.push([type, JSON.stringify(o), JSON.stringify(n)]);
    if (coordsChanged) H('coordinates', { latitude: cur.latitude === null ? null : Number(cur.latitude), longitude: cur.longitude === null ? null : Number(cur.longitude) }, { latitude: next.latitude, longitude: next.longitude });
    if (next.radius !== cur.geofence_radius_m) H('radius', { radius: cur.geofence_radius_m }, { radius: next.radius });
    if (status !== cur.coord_status) H('verification', { status: cur.coord_status, source: cur.coord_source }, { status, source: next.source });
    if (next.isActive !== cur.is_active) H('active', { isActive: cur.is_active }, { isActive: next.isActive });
    for (const h of hist) await client.query(`INSERT INTO panchayat_office_history (office_id, changed_by, change_type, old_value, new_value) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)`, [id, req.user.employeeId, ...h]);
    await client.query('COMMIT');

    logAction({ employeeId: req.user.employeeId, action: 'panchayat_office_updated', module: 'locations', recordId: id,
      oldValue: { lat: cur.latitude, lng: cur.longitude, radius: cur.geofence_radius_m, status: cur.coord_status, active: cur.is_active },
      newValue: { lat: next.latitude, lng: next.longitude, radius: next.radius, status, active: next.isActive } });
    res.json({ success: true, message: 'Office updated', data: { coordStatus: status } });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('PUT /admin/panchayat-offices failed:', e);
    res.status(500).json({ success: false, message: 'Could not update the office' });
  } finally { client.release(); }
});

router.get('/panchayat-offices/:id/history', requirePermission('locations', 'view'), async (req, res) => {
  try {
    const id = idParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid office id' });
    const { rows } = await db.query(
      `SELECT h.id, h.change_type, h.old_value, h.new_value, h.created_at, h.changed_by, e.name AS changed_by_name
         FROM panchayat_office_history h LEFT JOIN employees e ON e.employee_id = h.changed_by
        WHERE h.office_id=$1 ORDER BY h.created_at DESC, h.id DESC LIMIT 200`, [id]);
    res.json({ success: true, data: rows });
  } catch (e) {
    console.error('GET office history failed:', e);
    res.status(500).json({ success: false, message: 'Could not load history' });
  }
});

// ═════════════════════════ Template ═════════════════════════
async function sendTemplate(req, res) {
  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Master', { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = COLUMNS.map((c) => ({ header: c.header, key: c.key, width: Math.max(16, c.header.length + 4), style: { numFmt: '@' } }));
    const head = ws.getRow(1); head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    COLUMNS.forEach((c, i) => { head.getCell(i + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HIERARCHY_KEYS.includes(c.key) ? 'FF1B5E20' : 'FF607D8B' } }; });
    const info = wb.addWorksheet('Instructions');
    info.columns = [{ width: 28 }, { width: 100 }];
    [
      ['How to fill', 'One row per Panchayat Office on the "Master" sheet. Green columns are required for the Location Master import; grey ones are for offices / GPS.'],
      ['Codes', 'Use the official LGD (Local Government Directory) codes for State, District, Mandal and Gram Panchayat. Each code must be unique and always sit under the same parent.'],
      ['Location Master import', 'Needs the 8 green columns. Office columns are optional; Latitude/Longitude are IGNORED in this import.'],
      ['Office GPS import', 'Needs Panchayat Office Code, Name, Latitude and Longitude plus the Gram Panchayat code that already exists. Use the ACTUAL office / GP Bhavan location — not the village centre.'],
      ['Latitude / Longitude', 'Decimal degrees, e.g. 16.3067 and 80.4365. Latitude comes first. Both must be inside India.'],
      ['GPS Verification Status', 'Verified or Unverified. Blank = unchanged for existing offices / Unverified for new ones. Only Verified offices can be used for attendance.'],
      ['Geofence Radius Metres', 'Whole number 10–5000. Blank = 500 (default).'],
      ['Active Status', 'Active or Inactive. Blank = Active for new offices.'],
      ['Re-importing', 'Safe: rows are matched by code and updated, never duplicated.'],
    ].forEach((r) => info.addRow(r));
    info.getColumn(1).font = { bold: true }; info.getColumn(2).alignment = { wrapText: true, vertical: 'top' };
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="RD-SSAAT-Location-Master-Template.xlsx"');
    await wb.xlsx.write(res); res.end();
  } catch (e) {
    console.error('template failed:', e);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Could not build the template' });
  }
}
router.get('/panchayat-offices/template', requirePermission('locations', 'view'), sendTemplate);
router.get('/location-master/template', requirePermission('locations', 'view'), sendTemplate);

// ═════════════════════════ Import ═════════════════════════
// Row validation shared by both import modes. Returns { valid, errors }.
function validateRows(rows, mode) {
  const errors = []; const valid = [];
  const seen = { state: new Map(), district: new Map(), mandal: new Map(), gp: new Map(), office: new Map() };
  for (const r of rows) {
    const errs = [];
    for (const k of HIERARCHY_KEYS) if (!r[k]) errs.push(`${label(k)} is required`);
    for (const [k, nm] of [['stateCode', 'State'], ['districtCode', 'District'], ['mandalCode', 'Mandal'], ['gpCode', 'Gram Panchayat']])
      if (r[k] && !CODE_RE.test(r[k])) errs.push(`${nm} code "${r[k]}" may only contain letters, numbers, - and _ (max 20)`);
    if (r.districtName.length > 100 || r.mandalName.length > 100 || r.stateName.length > 100 || r.gpName.length > 150) errs.push('A name is too long');

    // in-file parent/name consistency per official code
    const tie = (map, code, parent, name, what) => {
      if (!code) return; const prev = map.get(code);
      if (!prev) map.set(code, { parent, name, row: r.row });
      else if (prev.parent !== parent) errs.push(`${what} code ${code} is under a different parent than in row ${prev.row}`);
      else if (prev.name !== name) errs.push(`${what} code ${code} has a different name than in row ${prev.row} ("${prev.name}")`);
    };
    if (!errs.length) {
      tie(seen.state, r.stateCode, '', r.stateName, 'State'); tie(seen.district, r.districtCode, r.stateCode, r.districtName, 'District');
      tie(seen.mandal, r.mandalCode, r.districtCode, r.mandalName, 'Mandal'); tie(seen.gp, r.gpCode, r.mandalCode, r.gpName, 'Gram Panchayat');
    }

    const hasOffice = !!(r.officeCode || r.officeName);
    const o = { radius: null, active: null, status: '', lat: null, lng: null };
    if (mode === 'offices' || hasOffice) {
      if (!r.officeCode) errs.push('Panchayat Office Code is required');
      else if (!OFFICE_CODE_RE.test(r.officeCode)) errs.push(`Office code "${r.officeCode}" may only contain letters, numbers, . - and _ (max 40)`);
      if (!r.officeName) errs.push('Panchayat Office Name is required'); else if (r.officeName.length > 200) errs.push('Office name is too long (max 200)');
      if (r.officeCode) {
        const prev = seen.office.get(r.officeCode);
        if (prev) errs.push(`Office code ${r.officeCode} is repeated (same as row ${prev})`); else seen.office.set(r.officeCode, r.row);
      }
      if (r.radius) { const n = Number(r.radius); if (!Number.isInteger(n) || n < 10 || n > 5000) errs.push('Geofence radius must be a whole number between 10 and 5000'); else o.radius = n; }
      const act = parseActive(r.active); if (act === undefined) errs.push('Active Status must be Active or Inactive'); else o.active = act;
    }
    if (mode === 'offices') {
      const st = parseStatus(r.gpsStatus); if (st === null) errs.push('GPS Verification Status must be Verified or Unverified'); else o.status = st;
      if (!r.latitude || !r.longitude) errs.push('Latitude and Longitude are required');
      else {
        const lat = parseCoord(r.latitude), lng = parseCoord(r.longitude);
        if (!validLatLng(lat, lng)) errs.push(`Latitude/Longitude "${r.latitude}, ${r.longitude}" are not valid decimal degrees`);
        else if (!inIndia(lat, lng)) errs.push(`Coordinates ${lat}, ${lng} are outside India — latitude and longitude may be swapped`);
        else { o.lat = lat; o.lng = lng; }
      }
    }
    if (errs.length) errors.push({ row: r.row, message: errs.join('; ') });
    else valid.push({ ...r, hasOffice, o });
  }
  return { valid, errors };
}

async function logImport(kind, req, rows, created, updated, errors, source, sourceDate) {
  const { rows: r } = await db.query(
    `INSERT INTO location_import_log (kind, file_name, source, source_date, imported_by, total_rows, created_rows, updated_rows, rejected_rows, errors)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb) RETURNING id`,
    [kind, req.file.originalname, source || null, sourceDate || null, req.user.employeeId, rows, created, updated, errors.length, JSON.stringify(errors.slice(0, 5000))]);
  return r[0].id;
}

function importHandler(mode) {
  return async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Choose an .xlsx or .csv file' });
    if (!checkFileType(req.file)) return res.status(400).json({ success: false, message: 'Only .xlsx or .csv files are supported' });
    const source = String(req.body?.source || '').trim().slice(0, 255);
    const sourceDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.sourceDate || '')) ? req.body.sourceDate : null;
    if (mode === 'offices' && !source) return res.status(400).json({ success: false, message: 'Enter the coordinate source (e.g. "Field survey Dec 2026") — it is stored with every coordinate' });
    if (mode === 'hierarchy' && !source) return res.status(400).json({ success: false, message: 'Enter the data source (e.g. "LGD download, 01-Dec-2026")' });

    let parsed;
    try { parsed = await readTable(req.file, COLUMNS, { maxRows: MAX_IMPORT_ROWS }); }
    catch (e) { return res.status(400).json({ success: false, message: e.userFacing ? e.message : 'Could not read the file — is it a valid .xlsx/.csv?' }); }
    const needKeys = mode === 'offices' ? [...HIERARCHY_KEYS, ...OFFICE_KEYS] : HIERARCHY_KEYS;
    const missing = needKeys.filter((k) => !parsed.columnsPresent.includes(k)).map(label);
    if (missing.length) return res.status(400).json({ success: false, message: `Missing column(s): ${missing.join(', ')}. Please use the template.` });
    if (!parsed.rows.length) return res.status(400).json({ success: false, message: 'No data rows found in the file' });

    try {
      const { valid, errors } = validateRows(parsed.rows, mode);
      const result = mode === 'offices' ? await applyOffices(valid, errors, req, source) : await applyHierarchy(valid, errors, req);
      const importId = await logImport(mode, req, parsed.rows.length, result.created, result.updated, errors, source, sourceDate);
      logAction({ employeeId: req.user.employeeId, action: `location_${mode}_import`, module: 'locations', recordId: importId,
        newValue: { file: req.file.originalname, rows: parsed.rows.length, created: result.created, updated: result.updated, rejected: errors.length, source } });
      errors.sort((a, b) => a.row - b.row);
      res.json({ success: true, message: `Imported ${result.created + result.updated} of ${parsed.rows.length} rows`,
        summary: { total: parsed.rows.length, created: result.created, updated: result.updated, rejected: errors.length },
        warnings: parsed.ignored.length ? [`Ignored column(s) not recognised: ${parsed.ignored.join(', ')}`] : [],
        importId, errors: errors.slice(0, 200), moreErrors: Math.max(0, errors.length - 200) });
    } catch (e) {
      console.error(`${mode} import failed:`, e);
      res.status(500).json({ success: false, message: 'The import failed and nothing was changed. Please try again.' });
    }
  };
}

// Multi-row upsert helper: runs `sql` once per chunk with each column passed as an array.
async function upsertChunks(client, sql, rowsArr, cols) {
  const out = [];
  for (const part of chunk(rowsArr)) {
    const { rows } = await client.query(sql, cols.map((f) => part.map(f)));
    out.push(...rows);
  }
  return out;
}

async function applyHierarchy(valid, errors, req) {
  const empId = req.user.employeeId;
  // 1. Reject rows whose official code already exists in the DB under a DIFFERENT parent
  const codes = (k) => [...new Set(valid.map((r) => r[k]))];
  const dbParent = async (sql, arr) => new Map((await db.query(sql, [arr])).rows.map((x) => [x.code, x.parent]));
  const [dD, dM, dG, dO] = await Promise.all([
    dbParent('SELECT d.code, s.code AS parent FROM districts d JOIN states s ON s.id=d.state_id WHERE d.code = ANY($1)', codes('districtCode')),
    dbParent('SELECT m.code, d.code AS parent FROM mandals m JOIN districts d ON d.id=m.district_id WHERE m.code = ANY($1)', codes('mandalCode')),
    dbParent('SELECT g.code, m.code AS parent FROM gram_panchayats g JOIN mandals m ON m.id=g.mandal_id WHERE g.code = ANY($1)', codes('gpCode')),
    dbParent('SELECT o.code, g.code AS parent FROM panchayat_offices o JOIN gram_panchayats g ON g.id=o.gram_panchayat_id WHERE o.code = ANY($1)', valid.filter((r) => r.hasOffice).map((r) => r.officeCode)),
  ]);
  const good = [];
  for (const r of valid) {
    const bad = (m, code, parent, what, par) => (m.has(code) && m.get(code) !== parent ? `${what} code ${code} already exists under ${par} ${m.get(code)}` : null);
    const msg = bad(dD, r.districtCode, r.stateCode, 'District', 'state') || bad(dM, r.mandalCode, r.districtCode, 'Mandal', 'district')
      || bad(dG, r.gpCode, r.mandalCode, 'Gram Panchayat', 'mandal') || (r.hasOffice ? bad(dO, r.officeCode, r.gpCode, 'Office', 'gram panchayat') : null);
    if (msg) errors.push({ row: r.row, message: msg }); else good.push(r);
  }
  if (!good.length) return { created: 0, updated: 0 };

  const client = await db.getPool().connect();
  let created = 0, updated = 0;
  try {
    await client.query('BEGIN');
    const uniq = (rows, key, pick) => { const m = new Map(); rows.forEach((r) => { if (!m.has(r[key])) m.set(r[key], pick(r)); }); return [...m.values()]; };
    const count = (rows) => rows.forEach((x) => (x.inserted ? created++ : updated++));

    const states = uniq(good, 'stateCode', (r) => ({ code: r.stateCode, name: r.stateName }));
    const stIds = new Map((await upsertChunks(client,
      `INSERT INTO states (code, name) SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, updated_at=NOW()
       RETURNING id, code, (xmax = 0) AS inserted`, states, [(x) => x.code, (x) => x.name])).map((x) => [x.code, x.id]));

    const districts = uniq(good, 'districtCode', (r) => ({ code: r.districtCode, name: r.districtName, p: stIds.get(r.stateCode) }));
    const dIds = new Map((await upsertChunks(client,
      `INSERT INTO districts (code, name, state_id) SELECT * FROM unnest($1::text[], $2::text[], $3::int[]) ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, updated_at=NOW()
       RETURNING id, code, (xmax = 0) AS inserted`, districts, [(x) => x.code, (x) => x.name, (x) => x.p])).map((x) => [x.code, x.id]));

    const mandals = uniq(good, 'mandalCode', (r) => ({ code: r.mandalCode, name: r.mandalName, p: dIds.get(r.districtCode) }));
    const mIds = new Map((await upsertChunks(client,
      `INSERT INTO mandals (code, name, district_id) SELECT * FROM unnest($1::text[], $2::text[], $3::int[]) ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, updated_at=NOW()
       RETURNING id, code, (xmax = 0) AS inserted`, mandals, [(x) => x.code, (x) => x.name, (x) => x.p])).map((x) => [x.code, x.id]));

    const gps = uniq(good, 'gpCode', (r) => ({ code: r.gpCode, name: r.gpName, p: mIds.get(r.mandalCode) }));
    const gIdRows = await upsertChunks(client,
      `INSERT INTO gram_panchayats (code, name, mandal_id) SELECT * FROM unnest($1::text[], $2::text[], $3::int[]) ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, updated_at=NOW()
       RETURNING id, code, (xmax = 0) AS inserted`, gps, [(x) => x.code, (x) => x.name, (x) => x.p]);
    const gIds = new Map(gIdRows.map((x) => [x.code, x.id]));
    count(gIdRows);   // the Gram Panchayat is the unit reported in the created/updated counts

    // Offices: name/address/active/radius only — coordinates and verification are never touched here.
    const offices = good.filter((r) => r.hasOffice).map((r) => ({ ...r, gpId: gIds.get(r.gpCode) }));
    for (const part of chunk(offices)) {
      const { rows } = await client.query(
        `INSERT INTO panchayat_offices (code, name, address, gram_panchayat_id, geofence_radius_m, is_active, created_by, updated_by)
         SELECT t.code, t.name, t.address, t.gp, COALESCE(t.radius, 500), COALESCE(t.active, true), $7, $7
           FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::int[], $6::boolean[]) AS t(code, name, address, gp, radius, active)
         ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, address=EXCLUDED.address, updated_at=NOW(), updated_by=$7,
           geofence_radius_m = COALESCE((SELECT t2.radius FROM unnest($1::text[], $5::int[]) AS t2(code, radius) WHERE t2.code = panchayat_offices.code), panchayat_offices.geofence_radius_m),
           is_active = COALESCE((SELECT t3.active FROM unnest($1::text[], $6::boolean[]) AS t3(code, active) WHERE t3.code = panchayat_offices.code), panchayat_offices.is_active)
         RETURNING id, code, (xmax = 0) AS inserted`,
        [part.map((x) => x.officeCode), part.map((x) => x.officeName), part.map((x) => x.address || ''), part.map((x) => x.gpId),
         part.map((x) => x.o.radius), part.map((x) => x.o.active), empId]);
      count(rows);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  return { created, updated };
}

async function applyOffices(valid, errors, req, source) {
  const empId = req.user.employeeId;
  // GP must already exist AND its parent chain must match the row (validates parent-child relationships).
  const gpRows = (await db.query(
    `SELECT g.id, g.code, m.code AS mandal, d.code AS district, s.code AS state FROM gram_panchayats g
       JOIN mandals m ON m.id=g.mandal_id JOIN districts d ON d.id=m.district_id JOIN states s ON s.id=d.state_id WHERE g.code = ANY($1)`,
    [[...new Set(valid.map((r) => r.gpCode))]])).rows;
  const gpMap = new Map(gpRows.map((g) => [g.code, g]));
  const existing = new Map((await db.query(
    `SELECT o.*, g.code AS gp_code FROM panchayat_offices o JOIN gram_panchayats g ON g.id=o.gram_panchayat_id WHERE o.code = ANY($1)`,
    [valid.map((r) => r.officeCode)])).rows.map((o) => [o.code, o]));

  const plan = [];
  for (const r of valid) {
    const g = gpMap.get(r.gpCode);
    if (!g) { errors.push({ row: r.row, message: `Gram Panchayat code ${r.gpCode} not found — import the Location Master first` }); continue; }
    if (g.mandal !== r.mandalCode || g.district !== r.districtCode || g.state !== r.stateCode) {
      errors.push({ row: r.row, message: `Gram Panchayat ${r.gpCode} belongs to mandal ${g.mandal} / district ${g.district} / state ${g.state}, not the codes in this row` }); continue; }
    const ex = existing.get(r.officeCode);
    if (ex && ex.gp_code !== r.gpCode) { errors.push({ row: r.row, message: `Office code ${r.officeCode} already exists under Gram Panchayat ${ex.gp_code}` }); continue; }

    const coordsSame = ex && ex.latitude !== null && Number(ex.latitude) === r.o.lat && Number(ex.longitude) === r.o.lng;
    let status = ex ? ex.coord_status : 'unverified';
    if (!coordsSame) status = 'unverified';
    if (r.o.status === 'verified') status = 'verified'; else if (r.o.status === 'unverified') status = 'unverified';
    const reVerify = status === 'verified' && (!ex || ex.coord_status !== 'verified' || !coordsSame);
    plan.push({ r, ex, gpId: g.id, status, reVerify, coordsSame,
      radius: r.o.radius ?? (ex ? ex.geofence_radius_m : 500), active: r.o.active ?? (ex ? ex.is_active : true) });
  }
  if (!plan.length) return { created: 0, updated: 0 };

  const client = await db.getPool().connect();
  let created = 0, updated = 0;
  try {
    await client.query('BEGIN');
    const idByCode = new Map();
    for (const part of chunk(plan)) {
      const { rows } = await client.query(
        `INSERT INTO panchayat_offices (code, name, address, gram_panchayat_id, latitude, longitude, coord_status, coord_source,
            coord_verified_at, coord_verified_by, geofence_radius_m, is_active, created_by, updated_by)
         SELECT t.code, t.name, t.address, t.gp, t.lat, t.lng, t.status, $9,
                CASE WHEN t.rv THEN NOW() END, CASE WHEN t.rv THEN $10 END, t.radius, t.active, $10, $10
           FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::float8[], $6::float8[], $7::text[], $8::boolean[], $11::int[], $12::boolean[], $13::boolean[])
                AS t(code, name, address, gp, lat, lng, status, rv, radius, active, keep)
         ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, address=EXCLUDED.address, latitude=EXCLUDED.latitude, longitude=EXCLUDED.longitude,
            coord_status=EXCLUDED.coord_status, geofence_radius_m=EXCLUDED.geofence_radius_m, is_active=EXCLUDED.is_active, updated_by=$10, updated_at=NOW(),
            coord_source = CASE WHEN EXCLUDED.coord_status='verified' OR panchayat_offices.latitude IS DISTINCT FROM EXCLUDED.latitude THEN $9 ELSE panchayat_offices.coord_source END,
            coord_verified_at = CASE WHEN EXCLUDED.coord_status<>'verified' THEN NULL WHEN (SELECT rv FROM unnest($1::text[], $8::boolean[]) AS x(code, rv) WHERE x.code=EXCLUDED.code) THEN NOW() ELSE panchayat_offices.coord_verified_at END,
            coord_verified_by = CASE WHEN EXCLUDED.coord_status<>'verified' THEN NULL WHEN (SELECT rv FROM unnest($1::text[], $8::boolean[]) AS x(code, rv) WHERE x.code=EXCLUDED.code) THEN $10 ELSE panchayat_offices.coord_verified_by END
         RETURNING id, code, (xmax = 0) AS inserted`,
        [part.map((p) => p.r.officeCode), part.map((p) => p.r.officeName), part.map((p) => p.r.address || ''), part.map((p) => p.gpId),
         part.map((p) => p.r.o.lat), part.map((p) => p.r.o.lng), part.map((p) => p.status), part.map((p) => p.reVerify),
         source, empId, part.map((p) => p.radius), part.map((p) => p.active), part.map(() => true)]);
      rows.forEach((x) => { idByCode.set(x.code, x.id); x.inserted ? created++ : updated++; });
    }
    // Audit trail: one history row for every office whose coordinates / radius / verification changed
    const hist = [];
    for (const p of plan) {
      const id = idByCode.get(p.r.officeCode); const ex = p.ex;
      const oldV = ex ? { latitude: ex.latitude === null ? null : Number(ex.latitude), longitude: ex.longitude === null ? null : Number(ex.longitude), radius: ex.geofence_radius_m, status: ex.coord_status } : null;
      const newV = { latitude: p.r.o.lat, longitude: p.r.o.lng, radius: p.radius, status: p.status, source };
      if (!ex || !p.coordsSame || p.radius !== ex.geofence_radius_m || p.status !== ex.coord_status) hist.push([id, ex ? 'import' : 'created', oldV, newV]);
    }
    for (const part of chunk(hist)) {
      await client.query(
        `INSERT INTO panchayat_office_history (office_id, changed_by, change_type, old_value, new_value)
         SELECT t.id, $5, t.ct, t.ov::jsonb, t.nv::jsonb FROM unnest($1::int[], $2::text[], $3::text[], $4::text[]) AS t(id, ct, ov, nv)`,
        [part.map((h) => h[0]), part.map((h) => h[1]), part.map((h) => (h[2] ? JSON.stringify(h[2]) : null)), part.map((h) => JSON.stringify(h[3])), empId]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  return { created, updated };
}

router.post('/location-master/import', requirePermission('locations', 'create'), uploadSingle(15), importHandler('hierarchy'));
router.post('/panchayat-offices/import', requirePermission('locations', 'edit'), uploadSingle(15), importHandler('offices'));

// ═════════════════════════ Status / errors / summary ═════════════════════════
router.get('/location-master/import-status', requirePermission('locations', 'view'), async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT l.id, l.kind, l.file_name, l.source, l.source_date, l.total_rows, l.created_rows, l.updated_rows, l.rejected_rows, l.created_at, e.name AS imported_by_name
         FROM location_import_log l LEFT JOIN employees e ON e.employee_id=l.imported_by ORDER BY l.id DESC LIMIT 20`);
    res.json({ success: true, data: rows });
  } catch (e) { console.error('import-status failed:', e); res.status(500).json({ success: false, message: 'Could not load import history' }); }
});

router.get('/location-master/validation-errors', requirePermission('locations', 'view'), async (req, res) => {
  try {
    const id = idParam(req.query.importId);
    if (!id) return res.status(400).json({ success: false, message: 'importId is required' });
    const { rows } = await db.query('SELECT file_name, errors FROM location_import_log WHERE id=$1', [id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Import not found' });
    const errs = rows[0].errors || [];
    if (req.query.format === 'xlsx') {
      const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Rejected rows');
      ws.columns = [{ header: 'Row', key: 'row', width: 8 }, { header: 'Problem', key: 'message', width: 110 }];
      ws.getRow(1).font = { bold: true }; errs.forEach((x) => ws.addRow(x));
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="import-${id}-errors.xlsx"`);
      await wb.xlsx.write(res); return res.end();
    }
    res.json({ success: true, data: errs, fileName: rows[0].file_name });
  } catch (e) { console.error('validation-errors failed:', e); if (!res.headersSent) res.status(500).json({ success: false, message: 'Could not load the error report' }); }
});

router.get('/location-master/summary', requirePermission('locations', 'view'), async (req, res) => {
  try {
    const q = async (sql) => (await db.query(sql)).rows[0].c;
    const [states, districts, mandals, gps, offices, verified, active, eligible, gpNoOffice, lastImp] = await Promise.all([
      q('SELECT COUNT(*)::int c FROM states'), q('SELECT COUNT(*)::int c FROM districts'), q('SELECT COUNT(*)::int c FROM mandals'),
      q('SELECT COUNT(*)::int c FROM gram_panchayats'), q('SELECT COUNT(*)::int c FROM panchayat_offices'),
      q(`SELECT COUNT(*)::int c FROM panchayat_offices WHERE coord_status='verified'`), q('SELECT COUNT(*)::int c FROM panchayat_offices WHERE is_active'),
      q(`SELECT COUNT(*)::int c FROM panchayat_offices WHERE is_active AND coord_status='verified'`),
      q('SELECT COUNT(*)::int c FROM gram_panchayats g WHERE NOT EXISTS (SELECT 1 FROM panchayat_offices o WHERE o.gram_panchayat_id=g.id)'),
      db.query(`SELECT kind, source, source_date, created_at FROM location_import_log ORDER BY id DESC LIMIT 4`).then((r) => r.rows),
    ]);
    res.json({ success: true, data: { states, districts, mandals, gramPanchayats: gps, offices, verifiedOffices: verified, unverifiedOffices: offices - verified,
      activeOffices: active, attendanceReadyOffices: eligible, gramPanchayatsWithoutOffice: gpNoOffice, recentImports: lastImp } });
  } catch (e) { console.error('summary failed:', e); res.status(500).json({ success: false, message: 'Could not load the summary' }); }
});

module.exports = router;
