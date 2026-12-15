// server.js — RD-SSAAT Full Stack
require('dotenv').config();
const express     = require('express');
const cors        = require('cors');
const helmet      = require('helmet');
const compression = require('compression');
const morgan      = require('morgan');
const rateLimit   = require('express-rate-limit');
const path        = require('path');

// ── Fail fast on missing required config ──────────────
// Previously, a missing JWT_SECRET wasn't checked here — jwt.sign()/verify()
// would throw a raw, confusing error on the very first login attempt instead
// of a clear startup message. Check it up front.
if (!process.env.JWT_SECRET) {
  console.error('❌ JWT_SECRET is not set. Set it in your environment before starting the server.');
  process.exit(1);
}

const app = express();

// ── Security ──────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(compression());
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.set('trust proxy', 1);

// ── CORS ──────────────────────────────────────────────
const origins = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim());
if (origins.includes('*') && process.env.NODE_ENV === 'production') {
  // ALLOWED_ORIGINS=* combined with credentials:true means any site can send
  // cookies/Authorization headers cross-origin and get a CORS-allowed response.
  // This app uses Bearer tokens (not cookies) so the practical risk is lower,
  // but it's still worth flagging loudly rather than shipping silently open.
  console.warn('⚠️  ALLOWED_ORIGINS=* in production — set this to your actual frontend origin(s).');
}
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || origins.includes('*') || origins.includes(origin)) return cb(null, true);
    cb(new Error('CORS blocked'));
  },
  credentials: true,
}));

// ── Body parsing ──────────────────────────────────────
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Rate limiting ─────────────────────────────────────
app.use('/api/auth/login',
  rateLimit({ windowMs: 15*60*1000, max: 10,
    message: { success: false, message: 'Too many login attempts. Wait 15 minutes.' }
  })
);
// Password-recovery is now email-link based (OTP removed from this flow —
// see auth.js). Rate-limit the request step so it can't be used to spam
// someone's inbox or brute-force account enumeration timing.
app.use('/api/auth/forgot-password',
  rateLimit({ windowMs: 15*60*1000, max: 5,
    message: { success: false, message: 'Too many requests. Wait 15 minutes.' }
  })
);
app.use('/api/',
  rateLimit({ windowMs: 60*1000, max: 120,
    message: { success: false, message: 'Rate limit exceeded.' }
  })
);

// GEO: attendance verification is the most abused step — extra per-IP limit on top of the per-employee DB limit
app.use(['/api/attendance/verify-location', '/api/attendance/verify-face'],
  rateLimit({ windowMs: 60*1000, max: 30,
    message: { success: false, message: 'Too many verification attempts. Wait a minute.' }
  })
);

// ── API Routes (all flat — no subfolders) ─────────────
app.use('/api/auth',       require('./auth'));
// GEO: bulk Excel upload — MUST come before '/api/employees' (and before the catch-all below)
app.use('/api/employees/bulk', require('./bulkEmployees'));
app.use('/api/employees',  require('./employees'));
app.use('/api/faces/samples', require('./face-samples'));    // GEO: extra face templates (before '/api/faces')
app.use('/api/faces',      require('./faces'));
// GEO: geofenced attendance (verify-location / verify-face / submit / config ...) — before the legacy router
app.use('/api/attendance', require('./geo-attendance'));
app.use('/api/attendance', require('./attendance'));
app.use('/api/leaves',     require('./leaves'));
app.use('/api/locations',  require('./locations'));            // GEO: cascading dropdown data
app.use('/api/geo-reports', require('./geo-reports'));         // GEO: geofenced attendance reports
app.use('/api/admin/email', require('./email-test'));          // MAIL: admin-only email diagnostics
app.use('/api/admin',      require('./admin-locations'));      // GEO: office GPS + location master (before admin-routes)
app.use('/api/admin',      require('./admin-routes'));

// GEO: an unknown /api path must answer with JSON, never fall through to index.html. (A missing route used to
// return the web page with HTTP 200, which made downloads look "corrupted" and uploads fail mysteriously.)
app.use('/api', (req, res) => res.status(404).json({ success: false, message: `API route not found: ${req.method} ${req.originalUrl}` }));

// ── Health check ──────────────────────────────────────
app.get('/health', (req, res) => res.json({
  status: 'ok',
  env:    process.env.NODE_ENV,
  time:   new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
}));

// ── Serve Frontend ────────────────────────────────────
// GEO: HTML must never be served from a stale browser cache — phones were keeping an old index.html for up to a day after a
// deploy (maxAge '1d'), so fixes looked "not deployed". Everything else (images/fonts/js files) can still be cached.
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1d', etag: true,
  setHeaders: (res, filePath) => { if (/\.html?$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache'); } }));
app.get('*', (req, res) => {
  const indexPath = path.join(__dirname, 'public', 'index.html');
  const fs = require('fs');
  if (fs.existsSync(indexPath)) return res.sendFile(indexPath);
  // fallback: index.html at root
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res.status(404).json({ message: 'Frontend not found' });
});

// ── Global error handler ──────────────────────────────
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err.message);
  res.status(500).json({ success: false, message: 'Internal server error' });
});

// ── Start ─────────────────────────────────────────────
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log('');
  console.log('╔════════════════════════════════════════╗');
  console.log('║  RD-SSAAT  |  Govt of Andhra Pradesh  ║');
  console.log('╚════════════════════════════════════════╝');
  console.log('🚀  Port    :', PORT);
  console.log('🌍  Env     :', process.env.NODE_ENV || 'development');
  console.log('📡  API     : http://localhost:' + PORT + '/api');
  console.log('🌐  App     : http://localhost:' + PORT);
  // MAIL: state at startup whether email can really be sent (look for this in the Render logs)
  // GEO: make sure the geofence tables/columns exist (idempotent, additive). Disable with AUTO_MIGRATE_GEO=false.
  if (process.env.AUTO_MIGRATE_GEO !== 'false') require('./migrate-geo').ensureGeoSchema(require('./db').getPool()).then((r) => console.log(r.ok ? '🗺️  Geo schema : up to date' : '⚠️  Geo schema check FAILED: ' + r.error));
  const mail = require('./mailer');
  console.log('📧  Email   :', JSON.stringify(mail.configSummary()));
  mail.verifyMail().then((r) => console[r.ok ? 'log' : 'warn'](`📧  Email check: ${r.ok ? 'OK — ' + r.message : 'PROBLEM — ' + r.provider + ' ' + (r.code || '') + ' ' + (r.message || '') + (r.hint ? '\n    HINT: ' + r.hint : '')}`));
  console.log('');
});

module.exports = app;
