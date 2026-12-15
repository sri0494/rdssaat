// migrate-geo.js — applies geo-schema.sql (additive, idempotent).
//   npm run migrate:geo            run it by hand
//   server.js calls ensureGeoSchema() at startup (disable with AUTO_MIGRATE_GEO=false), so new code never meets an old schema.
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const SQL = () => fs.readFileSync(path.join(__dirname, 'geo-schema.sql'), 'utf8');

// `pool` = anything with .query / .connect (a pg Pool). The file carries its own BEGIN/COMMIT.
async function ensureGeoSchema(pool) {
  const client = await pool.connect();
  try { await client.query(SQL()); return { ok: true }; }
  catch (e) { await client.query('ROLLBACK').catch(() => {}); return { ok: false, error: e.message }; }
  finally { client.release(); }
}

module.exports = { ensureGeoSchema };

if (require.main === module) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false } });
  (async () => {
    console.log('🔧 Applying geo-schema.sql ...');
    const r = await ensureGeoSchema(pool);
    console.log(r.ok ? '✅ Geo migration complete' : '❌ Geo migration failed: ' + r.error);
    await pool.end(); process.exitCode = r.ok ? 0 : 1;
  })();
}
