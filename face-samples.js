// face-samples.js — extra face templates per employee (flat structure)
// Mount BEFORE the existing faces router:   app.use('/api/faces/samples', require('./face-samples'));
//   GET    /:employeeId          how many samples exist (never returns the biometric data itself)
//   POST   /  { employeeId, descriptor, label? }   add a sample (admin / HR only — same people who enroll faces)
//   DELETE /:employeeId/:id      remove one sample
//
// Why: beard, haircut, glasses, weight or lighting changes move the face descriptor. Instead of loosening the match
// threshold for everyone, enroll the person again as an EXTRA sample (e.g. "with beard"); at verification the best match
// across the primary template + samples counts. Guards: the sample must still look like the enrolled person, and the
// number of samples is capped, so a sample can't be used to enrol someone else's face under this account.
const router = require('express').Router();
const db = require('./db');
const { authenticate, authorize } = require('./authmw');
const { logAction } = require('./audit');
const { euclidean, geoConfig, isNum } = require('./geo-utils');

router.use(authenticate, authorize('admin', 'hr'));
const parse = (d) => (typeof d === 'string' ? JSON.parse(d) : d);

router.get('/:employeeId', async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT id, label, created_at FROM face_samples WHERE employee_id=$1 ORDER BY id`, [req.params.employeeId]);
    res.json({ success: true, data: { count: rows.length, max: geoConfig().faceSamplesMax, samples: rows.map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at })) } });
  } catch (e) { console.error('GET /faces/samples failed:', e); res.status(500).json({ success: false, message: 'Could not load face samples' }); }
});

router.post('/', async (req, res) => {
  try {
    const cfg = geoConfig();
    const { employeeId, descriptor } = req.body || {};
    const label = String(req.body?.label || '').trim().slice(0, 60) || null;
    if (!employeeId || !Array.isArray(descriptor) || descriptor.length !== 128 || !descriptor.every((x) => isNum(x) && Math.abs(x) < 10))
      return res.status(400).json({ success: false, message: 'employeeId + a valid 128-value face descriptor are required' });

    const primary = (await db.query(`SELECT descriptor FROM face_descriptors WHERE employee_id=$1`, [employeeId])).rows[0];
    if (!primary) return res.status(409).json({ success: false, message: 'Enroll this employee\'s face first, then add extra samples.' });
    const existing = (await db.query(`SELECT descriptor FROM face_samples WHERE employee_id=$1`, [employeeId])).rows;
    if (existing.length >= cfg.faceSamplesMax)
      return res.status(409).json({ success: false, message: `This employee already has the maximum of ${cfg.faceSamplesMax} extra samples. Delete one first.` });

    const closest = Math.min(...[parse(primary.descriptor), ...existing.map((r) => parse(r.descriptor))].map((t) => euclidean(descriptor, t)));
    if (closest > cfg.faceSampleMaxDistance)
      return res.status(422).json({ success: false, message: 'This face does not look like the enrolled person, so it was not added. Check that the correct employee is selected.' });

    const { rows } = await db.query(
      `INSERT INTO face_samples (employee_id, descriptor, label, created_by) VALUES ($1, $2::jsonb, $3, $4) RETURNING id`,
      [employeeId, JSON.stringify(descriptor), label, req.user.employeeId]);
    logAction({ employeeId: req.user.employeeId, action: 'face_sample_added', module: 'faces', recordId: employeeId, newValue: { sampleId: rows[0].id, label } });
    res.status(201).json({ success: true, message: 'Extra face sample added', data: { id: rows[0].id, count: existing.length + 1, max: cfg.faceSamplesMax } });
  } catch (e) { console.error('POST /faces/samples failed:', e); res.status(500).json({ success: false, message: 'Could not save the face sample' }); }
});

router.delete('/:employeeId/:id', async (req, res) => {
  try {
    const { rowCount } = await db.query(`DELETE FROM face_samples WHERE id=$1 AND employee_id=$2`, [Number(req.params.id) || 0, req.params.employeeId]);
    if (!rowCount) return res.status(404).json({ success: false, message: 'Sample not found' });
    logAction({ employeeId: req.user.employeeId, action: 'face_sample_deleted', module: 'faces', recordId: req.params.employeeId, oldValue: { sampleId: Number(req.params.id) } });
    res.json({ success: true, message: 'Sample removed' });
  } catch (e) { console.error('DELETE /faces/samples failed:', e); res.status(500).json({ success: false, message: 'Could not remove the sample' }); }
});

module.exports = router;
