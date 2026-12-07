// migrate-geo.js — applies geo-schema.sql (additive, re-runnable). Does NOT touch migrate.js.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
});

(async () => {
  const sql = fs.readFileSync(path.join(__dirname, 'geo-schema.sql'), 'utf8');
  const client = await pool.connect();
  try {
    console.log('🔧 Applying geo-schema.sql ...');
    await client.query(sql);               // the file carries its own BEGIN/COMMIT
    console.log('✅ Geo migration complete');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ Geo migration failed:', e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
})();
