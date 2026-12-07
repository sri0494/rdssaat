// test-db-shim.js — in-memory Postgres (PGlite) that stands in for ./db during tests. Test-only.
const { PGlite } = require('@electric-sql/pglite');
const fs = require('fs');
const path = require('path');

module.exports = async function makeDb(baseSchemaPath) {
  const pg = new PGlite();
  const strip = (s) => s.replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;/, '')
    .replace(/INSERT INTO employees \(employee_id, name, mobile, email, password_hash[\s\S]*?ON CONFLICT \(employee_id\) DO NOTHING;/, '');
  await pg.exec(strip(fs.readFileSync(baseSchemaPath, 'utf8')));
  await pg.exec(fs.readFileSync(path.join(__dirname, 'geo-schema.sql'), 'utf8'));

  // One connection → serialise "clients" so transactions never interleave (real pg uses a pool instead).
  let tail = Promise.resolve();
  const lock = () => { let release; const p = new Promise((r) => (release = r)); const prev = tail; tail = prev.then(() => p); return prev.then(() => release); };
  const run = async (sql, params) => { const r = await pg.query(sql, params); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
  const pool = {
    query: async (sql, params) => { const rel = await lock(); try { return await run(sql, params); } finally { rel(); } },
    connect: async () => { const rel = await lock(); return { query: (sql, params) => run(sql, params), release: rel }; },
  };
  return { query: (s, p) => pool.query(s, p), getPool: () => pool, _pg: pg };
};
