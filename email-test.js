// email-test.js — admin-only email diagnostics (flat structure)
// Mount BEFORE the existing admin router:   app.use('/api/admin/email', require('./email-test'));
//   GET  /status[?verify=1]   current provider/config (no secrets) and, with verify=1, a live connection check
//   POST /test  { to }        sends a real test email and returns the real error + a plain-English hint
// To prevent misuse as a mail relay, `to` must be the email of a registered employee.
const router = require('express').Router();
const db = require('./db');
const { authenticate, adminOnly } = require('./authmw');
const { configSummary, verifyMail, sendTestEmail, explainMailError } = require('./mailer');
const { logAction } = require('./audit');

router.use(authenticate, adminOnly);

router.get('/status', async (req, res) => {
  try {
    const data = { config: configSummary() };
    if (req.query.verify === '1') data.verify = await verifyMail();
    res.json({ success: true, data });
  } catch (e) { console.error('GET /admin/email/status failed:', e); res.status(500).json({ success: false, message: 'Could not read email status' }); }
});

router.post('/test', async (req, res) => {
  const to = String(req.body?.to || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ success: false, message: 'Enter a valid email address' });
  try {
    const known = await db.query('SELECT 1 FROM employees WHERE LOWER(email)=$1', [to]);
    if (!known.rows.length) return res.status(400).json({ success: false, message: 'For safety the test can only be sent to the email address of a registered employee (for example your own admin account).' });
    const r = await sendTestEmail(to);
    logAction({ employeeId: req.user.employeeId, action: 'email_test_sent', module: 'auth', recordId: req.user.employeeId });
    if (r.devMode) return res.json({ success: true, devMode: true, message: 'No email provider is configured, so nothing was sent — the message was printed to the server log only.' });
    res.json({ success: true, message: `Test email accepted by ${r.provider}. Check the inbox (and spam folder) of ${to}.`, provider: r.provider });
  } catch (e) {
    const d = explainMailError(e);
    res.status(502).json({ success: false, message: 'The email could not be sent.', error: d });
  }
});

module.exports = router;
