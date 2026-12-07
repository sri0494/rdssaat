// locations.js — read-only location master APIs for the cascading dropdowns (flat structure)
// Mount:  app.use('/api/locations', require('./locations'));
//   GET /states
//   GET /districts?stateId=&q=
//   GET /mandals?districtId=&q=                 (districtId required)
//   GET /gram-panchayats?mandalId=&q=           (mandalId required)
//   GET /panchayat-offices?gramPanchayatId=     (gramPanchayatId required)
//   GET /panchayat-offices/:id
// Every list is paginated (?page=&limit=, default 100, max 500) and searchable (?q=), so the browser
// never loads the whole master. Any logged-in user may read (employees can attend at ANY office).
// Office coordinates are only returned to admin/hr — employees get distance from the server instead,
// so the exact point isn't handed to every client.
const router = require('express').Router();
const db     = require('./db');
const { authenticate } = require('./authmw');

router.use(authenticate);

const SEE_COORDS = (req) => ['admin', 'hr'].includes(req.user.role);
const SEE_INACTIVE = (req) => ['admin', 'hr'].includes(req.user.role) && req.query.includeInactive === '1';

function paging(req) {
  let page = parseInt(req.query.page, 10), limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(page) || page < 1) page = 1;
  if (!Number.isFinite(limit) || limit < 1) limit = 100;
  if (limit > 500) limit = 500;
  return { page, limit, offset: (page - 1) * limit };
}
const like = (q) => `%${String(q).trim().replace(/[\\%_]/g, '\\$&')}%`;
const idParam = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

// Generic list helper for the four hierarchy levels.
async function listLevel(req, res, { table, parentCol, parentParam, parentRequired, label }) {
  try {
    const { page, limit, offset } = paging(req);
    const conds = [], params = [];
    if (!SEE_INACTIVE(req)) conds.push('t.is_active = true');
    if (parentParam) {
      const pid = idParam(req.query[parentParam]);
      if (req.query[parentParam] !== undefined && !pid)
        return res.status(400).json({ success: false, message: `${parentParam} must be a positive integer` });
      if (!pid && parentRequired)
        return res.status(400).json({ success: false, message: `${parentParam} is required` });
      if (pid) { params.push(pid); conds.push(`t.${parentCol} = $${params.length}`); }
    }
    if (req.query.q) { params.push(like(req.query.q)); conds.push(`(t.name ILIKE $${params.length} OR t.code ILIKE $${params.length})`); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const total = await db.query(`SELECT COUNT(*)::int AS c FROM ${table} t ${where}`, params);
    const { rows } = await db.query(
      `SELECT t.id, t.code, t.name${parentCol ? `, t.${parentCol} AS parent_id` : ''} FROM ${table} t ${where}
        ORDER BY t.name LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
    res.json({ success: true, data: rows, total: total.rows[0].c, page, limit });
  } catch (e) {
    console.error(`GET /locations/${label} failed:`, e);
    res.status(500).json({ success: false, message: `Could not load ${label}` });
  }
}

router.get('/states',         (req, res) => listLevel(req, res, { table: 'states', label: 'states' }));
router.get('/districts',      (req, res) => listLevel(req, res, { table: 'districts', parentCol: 'state_id', parentParam: 'stateId', label: 'districts' }));
router.get('/mandals',        (req, res) => listLevel(req, res, { table: 'mandals', parentCol: 'district_id', parentParam: 'districtId', parentRequired: true, label: 'mandals' }));
router.get('/gram-panchayats',(req, res) => listLevel(req, res, { table: 'gram_panchayats', parentCol: 'mandal_id', parentParam: 'mandalId', parentRequired: true, label: 'gram panchayats' }));

// An office is usable for attendance only when active AND its coordinates are verified.
function shapeOffice(r, coords) {
  const eligible = r.is_active && r.coord_status === 'verified' && r.latitude !== null && r.longitude !== null;
  const o = {
    id: r.id, code: r.code, name: r.name, address: r.address,
    gramPanchayatId: r.gram_panchayat_id, gramPanchayat: r.gp_name,
    mandalId: r.mandal_id, mandal: r.mandal_name, districtId: r.district_id, district: r.district_name,
    state: r.state_name, radiusMeters: r.geofence_radius_m,
    isActive: r.is_active, coordStatus: r.coord_status, eligible,
    ineligibleReason: eligible ? null : (!r.is_active ? 'Office is inactive' : 'Office location is not verified yet'),
  };
  if (coords) {
    Object.assign(o, { latitude: r.latitude === null ? null : Number(r.latitude), longitude: r.longitude === null ? null : Number(r.longitude),
      coordSource: r.coord_source, coordVerifiedAt: r.coord_verified_at });
  }
  return o;
}
const OFFICE_SELECT = `
  SELECT o.*, g.name AS gp_name, g.mandal_id, m.name AS mandal_name, m.district_id, d.name AS district_name, s.name AS state_name
  FROM panchayat_offices o
  JOIN gram_panchayats g ON g.id = o.gram_panchayat_id
  JOIN mandals m ON m.id = g.mandal_id
  JOIN districts d ON d.id = m.district_id
  JOIN states s ON s.id = d.state_id`;

router.get('/panchayat-offices', async (req, res) => {
  try {
    const gpId = idParam(req.query.gramPanchayatId);
    if (!gpId) return res.status(400).json({ success: false, message: 'gramPanchayatId is required' });
    const { page, limit, offset } = paging(req);
    const params = [gpId];
    let where = 'WHERE o.gram_panchayat_id = $1';
    if (!SEE_INACTIVE(req)) where += ' AND o.is_active = true';
    if (req.query.q) { params.push(like(req.query.q)); where += ` AND (o.name ILIKE $${params.length} OR o.code ILIKE $${params.length})`; }
    const total = await db.query(`SELECT COUNT(*)::int AS c FROM panchayat_offices o ${where}`, params);
    const { rows } = await db.query(`${OFFICE_SELECT} ${where} ORDER BY o.name LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
    res.json({ success: true, data: rows.map((r) => shapeOffice(r, SEE_COORDS(req))), total: total.rows[0].c, page, limit });
  } catch (e) {
    console.error('GET /locations/panchayat-offices failed:', e);
    res.status(500).json({ success: false, message: 'Could not load panchayat offices' });
  }
});

router.get('/panchayat-offices/:id', async (req, res) => {
  try {
    const id = idParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid office id' });
    const { rows } = await db.query(`${OFFICE_SELECT} WHERE o.id = $1`, [id]);
    if (!rows.length || (!rows[0].is_active && !SEE_INACTIVE(req)))
      return res.status(404).json({ success: false, message: 'Panchayat office not found' });
    res.json({ success: true, data: shapeOffice(rows[0], SEE_COORDS(req)) });
  } catch (e) {
    console.error('GET /locations/panchayat-offices/:id failed:', e);
    res.status(500).json({ success: false, message: 'Could not load the panchayat office' });
  }
});

module.exports = router;
module.exports.shapeOffice = shapeOffice;
module.exports.OFFICE_SELECT = OFFICE_SELECT;
