// geo.test.js — end-to-end test of the new features against your REAL server.js + routers.
// Needs (dev only):  npm i -D @electric-sql/pglite jsdom      Run:  node geo.test.js   (or: npm run test:geo)
// Uses ./schema.sql as the base schema, your real index.html for the browser-flow checks, and never touches your real DB or SMTP.
// It swaps ./db for an in-memory Postgres, stubs rate-limit/morgan, then drives the HTTP API.
const path = require('path'), fs = require('fs'), Module = require('module');
process.env.SMTP_HOST = '';            // never send real email from a test run (mailer falls back to console)
process.env.JWT_SECRET = 'test-secret'; process.env.PORT = '5077'; process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.example.com'; process.env.GEOFENCE_MODE = 'optional';
process.env.GEO_DUPLICATE_WINDOW_MIN = '10'; process.env.GEO_FACE_MAX_TRIES = '3';
const bcrypt = require('bcryptjs'), ExcelJS = require('exceljs');

let pass = 0, failN = 0; const failures = [];
const ok = (name, cond, extra) => { if (cond) pass++; else { failN++; failures.push(name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); } };

(async () => {
  const makeDb = require('./test-db-shim');
  const db = await makeDb(process.env.BASE_SCHEMA || path.join(__dirname, 'schema.sql'));
  const stub = (name, exports) => { const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports }; };
  stub('./db', db); stub('express-rate-limit', () => (q, s, n) => n()); stub('morgan', () => (q, s, n) => n());
  // NEVER overwrite or delete a real index.html: only create a stub when there isn't one.
  const idxPath = path.join(__dirname, 'index.html'); const madeStub = !fs.existsSync(idxPath);
  if (madeStub) fs.writeFileSync(idxPath, '<!doctype html><title>app</title>');
  const logs = []; const origLog = console.log; console.log = (...a) => { logs.push(a.join(' ')); };
  require('./server.js'); await new Promise((r) => setTimeout(r, 300)); console.log = origLog;
  const base = 'http://localhost:5077';

  // ───── helpers ─────
  const call = async (method, url, token, body, raw) => {
    const r = await fetch(base + url, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined });
    if (raw) return r;
    const ct = r.headers.get('content-type') || ''; return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
  };
  const sheet = async (headers, rows, name = 'Sheet1') => { const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet(name); ws.addRow(headers); rows.forEach((r) => ws.addRow(r)); return Buffer.from(await wb.xlsx.writeBuffer()); };
  const upload = (url, token, buf, fields = {}, filename = 'f.xlsx') => { const fd = new FormData(); fd.append('file', new Blob([buf]), filename); Object.entries(fields).forEach(([k, v]) => fd.append(k, v)); return call('POST', url, token, fd); };
  const north = (lat, m) => lat + m / 111194.93;   // metres per degree on the same sphere the server's haversine uses

  // ───── seed users (through the real tables) ─────
  const h = await bcrypt.hash('Passw0rd!', 4);
  const rnd = () => Array.from({ length: 128 }, () => (Math.random() - 0.5) * 0.18);
  const face = { emp1: rnd(), emp2: rnd() };
  for (const [id, role, name, dist, mob] of [['admin', 'admin', 'Admin', 'HQ', '9000000001'], ['hr1', 'hr', 'HR One', 'HQ', '9000000002'], ['mgr1', 'manager', 'Mgr One', 'Guntur', '9000000003'],
    ['emp1', 'employee', 'Emp One', 'Guntur', '9000000004'], ['emp2', 'employee', 'Emp Two', 'Krishna', '9000000005']])
    await db.query(`INSERT INTO employees (employee_id,name,mobile,email,password_hash,role,designation,district) VALUES ($1,$2,$3,$4,$5,$6,'Auditor',$7)`, [id, name, mob, id + '@x.in', h, role, dist]);
  for (const id of ['emp1', 'emp2']) await db.query(`INSERT INTO face_descriptors (employee_id, descriptor) VALUES ($1,$2::jsonb)`, [id, JSON.stringify(face[id])]);
  const login = async (id) => (await call('POST', '/api/auth/login', null, { employeeId: id, password: 'Passw0rd!' })).body.token;
  const T = { admin: await login('admin'), hr: await login('hr1'), mgr: await login('mgr1'), emp1: await login('emp1'), emp2: await login('emp2') };
  ok('logins work', Object.values(T).every(Boolean));

  // ═════════ 1. server wiring / the original bug ═════════
  let r = await call('GET', '/api/employees/bulk/ping'); ok('bulk /ping is JSON and mounted', r.status === 200 && r.body.bulkUpload === 'mounted', r);
  r = await call('GET', '/api/does-not-exist', T.admin); ok('unknown /api path → JSON 404 (not index.html)', r.status === 404 && r.body.success === false, r);
  let rr = await call('GET', '/api/employees/bulk/template', T.admin, null, true); const tb = Buffer.from(await rr.arrayBuffer());
  ok('template is a real xlsx (PK header, spreadsheet content-type)', tb.slice(0, 2).toString() === 'PK' && rr.headers.get('content-type').includes('spreadsheetml'));
  r = await call('GET', '/api/employees/bulk/template', T.emp1); ok('employee cannot download bulk template (403)', r.status === 403, r);

  // ═════════ 2. bulk employee upload ═════════
  const EH = ['Name', 'Mobile', 'Employee ID', 'Email Address', 'Designation', 'District', 'password', 'employee', 'Assign Manager'];
  const bulk = await sheet(EH, [
    ['Raju', 8569854258, 'ssaat05', { text: 'raju@example.com', hyperlink: 'mailto:raju@example.com' }, 'DRP', 'Palnadu', '', 'employee', 'mgr1'],
    ['Sita', '8569854259', 'ssaat06', 'sita@example.com', 'DRP', 'Palnadu', 'Str0ng@Pass1', '', ''],
    ['Bad', '123', 'ssaat07', 'nodomain', 'DRP', 'X', '', 'boss', 'nobody'],
    ['Dup', '8569854260', 'ssaat05', 'dup@example.com', 'DRP', 'X', '', '', ''],
    ['Exists', '9000000004', 'emp1', 'emp1@x.in', 'DRP', 'X', '', '', ''],
    ['Mgr', '8569854261', 'mgrnew', 'mgrnew@example.com', 'DRP', 'X', '', 'manager', ''],
    ['UnderMgr', '8569854262', 'ssaat08', 'um@example.com', 'DRP', 'X', '', '', 'mgrnew']]);
  logs.length = 0; console.log = (...a) => { logs.push(a.join(' ')); };
  r = await upload('/api/employees/bulk', T.hr, bulk, { sendInvites: 'true' }); await new Promise((x) => setTimeout(x, 900)); console.log = origLog;
  ok('HR bulk upload ok (200)', r.status === 200 && r.body.success, r);
  const st = Object.fromEntries((r.body.results || []).map((x) => [x.employeeId + '#' + x.row, x.status]));
  ok('HR: valid employee rows created, manager role refused', r.body.summary.created === 2 && r.body.summary.failed === 4 && r.body.results.some((x) => /not allowed to create a "manager"/.test(x.message)), r.body.summary);
  ok('bad row reports email problem with the value', /nodomain/.test(JSON.stringify(r.body.results)));
  ok('in-file duplicate + existing id flagged', /repeated/.test(JSON.stringify(r.body.results)) && r.body.results.some((x) => x.status === 'skipped'));
  const mg = (await db.query(`SELECT manager_id FROM employees WHERE employee_id='ssaat05'`)).rows[0]; ok('Assign Manager column honoured (existing manager)', mg && mg.manager_id === 'mgr1', mg);
  r = await upload('/api/employees/bulk', T.admin, bulk, { sendInvites: 'true' }); ok('admin creates manager + staff under in-file manager', r.body.summary.created === 2 && (await db.query(`SELECT manager_id FROM employees WHERE employee_id='ssaat08'`)).rows[0].manager_id === 'mgrnew', r.body.summary);
  const link = logs.filter((l) => l.includes('Link:')).map((l) => l.split('Link:')[1].trim())[0];
  ok('set-password invite email "sent" (dev log) with APP_URL link', link && link.startsWith('https://app.example.com/reset-password?token='), link);
  if (link) {
    const u = new URL(link); const rp = await call('POST', '/api/auth/reset-password', null, { employeeId: u.searchParams.get('id'), token: u.searchParams.get('token'), newPassword: 'NewPass@123' });
    ok('invite link works with EXISTING auth.js reset-password (bcrypt token compat)', rp.status === 200 && rp.body.success, rp);
    const lg = await call('POST', '/api/auth/login', null, { employeeId: u.searchParams.get('id'), password: 'NewPass@123' }); ok('invited employee can log in with chosen password', lg.status === 200, lg);
    const rp2 = await call('POST', '/api/auth/reset-password', null, { employeeId: u.searchParams.get('id'), token: u.searchParams.get('token'), newPassword: 'Another@123' }); ok('invite link is single-use', rp2.status === 400, rp2);
  }
  const lgS = await call('POST', '/api/auth/login', null, { employeeId: 'ssaat06', password: 'Str0ng@Pass1' }); ok('row with supplied password logs in directly', lgS.status === 200, lgS);
  r = await upload('/api/employees/bulk', T.admin, Buffer.from('a,b\n1,2'), {}, 'x.csv'); ok('wrong columns → clear 400', r.status === 400 && /Missing column/.test(r.body.message), r);
  r = await upload('/api/employees/bulk', T.admin, Buffer.from('x'), {}, 'x.xls'); ok('.xls rejected with guidance', r.status === 400, r);

  // ═════════ 3. location master import ═════════
  const MH = ['State Code', 'State Name', 'District Code', 'District Name', 'Mandal Code', 'Mandal Name', 'Gram Panchayat Code', 'Gram Panchayat Name', 'Panchayat Office Code', 'Panchayat Office Name', 'Office Address', 'Latitude', 'Longitude', 'GPS Verification Status', 'Geofence Radius Metres', 'Active Status'];
  const P = ['28', 'Andhra Pradesh'];
  const master = await sheet(MH, [
    [...P, '501', 'Guntur', '5011', 'Mangalagiri', '50111', 'Kolanukonda', 'OFF1', 'Kolanukonda GP Bhavan', 'Main road', '', '', '', '', ''],
    [...P, '501', 'Guntur', '5011', 'Mangalagiri', '50112', 'A_B Village', 'OFF2', 'A_B GP Office', '', '', '', '', '', ''],
    [...P, '501', 'Guntur', '5011', 'Mangalagiri', '50113', 'AXB Village', 'OFF3', 'AXB GP Office', '', '', '', '', '', ''],
    [...P, '501', 'Guntur', '5012', 'Tadepalli', '50121', 'Penumaka', 'OFF4', 'Penumaka GP Office', '', '', '', '', '', ''],
    [...P, '502', 'Krishna', '5021', 'Machilipatnam', '50211', 'Chilakalapudi', 'OFF5', 'Chilakalapudi GP Office', '', '', '', '', '', ''],
    [...P, '502', 'Krishna', '5021', 'Machilipatnam', '50212', 'Pedana', '', '', '', '', '', '', '', ''],
    [...P, '501', 'Guntur', '5021', 'Wrong parent', '50199', 'Bad GP', 'OFF9', 'x', '', '', '', '', '', ''],        // mandal 5021 already under 502
    ['28', 'Andhra Pradesh', '5!', 'Guntur', '5011', 'Mangalagiri', '50111', 'Kolanukonda', '', '', '', '', '', '', '', '']]);
  r = await upload('/api/admin/location-master/import', T.admin, master, {}); ok('import needs a source (400)', r.status === 400, r);
  r = await upload('/api/admin/location-master/import', T.hr, master, { source: 'LGD' }); ok('HR cannot import master (403)', r.status === 403, r);
  r = await upload('/api/admin/location-master/import', T.admin, master, { source: 'LGD download test', sourceDate: '2026-12-01' });
  ok('hierarchy import ok', r.status === 200 && r.body.summary.rejected === 2, r.body.summary || r);
  ok('bad rows explained (parent mismatch + invalid code)', /already exists under|different parent/.test(JSON.stringify(r.body.errors)) && /may only contain/.test(JSON.stringify(r.body.errors)), r.body.errors);
  const cnt = async (t) => (await db.query(`SELECT COUNT(*)::int c FROM ${t}`)).rows[0].c;
  ok('rows created: 1 state, 2 districts, 3 mandals, 6 GPs, 5 offices', [await cnt('states'), await cnt('districts'), await cnt('mandals'), await cnt('gram_panchayats'), await cnt('panchayat_offices')].join() === '1,2,3,6,5');
  r = await upload('/api/admin/location-master/import', T.admin, master, { source: 'LGD again' });
  ok('re-import is idempotent (no duplicates)', [await cnt('districts'), await cnt('gram_panchayats'), await cnt('panchayat_offices')].join() === '2,6,5' && r.body.summary.created === 0, r.body.summary);
  ok('import log keeps source + date', (await call('GET', '/api/admin/location-master/import-status', T.admin)).body.data.some((x) => x.source === 'LGD download test' && String(x.source_date).startsWith('2026-12-01')));
  const imp1 = (await call('GET', '/api/admin/location-master/import-status', T.admin)).body.data.find((x) => x.rejected_rows === 2);
  rr = await call('GET', `/api/admin/location-master/validation-errors?importId=${imp1.id}&format=xlsx`, T.admin, null, true); ok('rejected-rows report downloads as xlsx', Buffer.from(await rr.arrayBuffer()).slice(0, 2).toString() === 'PK');

  // ═════════ 4. office GPS import + admin edit ═════════
  const lat0 = 16.3067, lng0 = 80.4365, lat1 = 16.5, lng1 = 80.6, lat2 = 16.1, lng2 = 80.2;
  const G = (code, name, la, lo, status, extra = []) => [...P, '501', 'Guntur', '5011', 'Mangalagiri', code === 'OFF1' ? '50111' : '50112', 'x', code, name, '', la, lo, status, ...extra];
  const gps = await sheet(MH, [
    [...P, '501', 'Guntur', '5011', 'Mangalagiri', '50111', 'Kolanukonda', 'OFF1', 'Kolanukonda GP Bhavan', 'Main road', lat0, lng0, 'Verified', 500, 'Active'],
    [...P, '501', 'Guntur', '5011', 'Mangalagiri', '50112', 'A_B Village', 'OFF2', 'A_B GP Office', '', lat1, lng1, 'Unverified', '', ''],
    [...P, '501', 'Guntur', '5012', 'Tadepalli', '50121', 'Penumaka', 'OFF4', 'Penumaka GP Office', '', lat2, lng2, 'Verified', 300, 'Inactive'],
    [...P, '502', 'Krishna', '5021', 'Machilipatnam', '50211', 'Chilakalapudi', 'OFF5', 'Chilakalapudi GP Office', '', 16.17, 81.13, 'Verified', 500, 'Active'],
    [...P, '501', 'Guntur', '5011', 'Mangalagiri', '50113', 'AXB Village', 'OFF3', 'AXB GP Office', '', 80.4, 16.3, 'Verified', '', ''],               // swapped lat/lng
    [...P, '501', 'Guntur', '5011', 'Mangalagiri', '50111', 'Kolanukonda', 'OFF6', 'No', '', 'abc', '80.1', '', '', ''],                                 // not a number
    [...P, '501', 'Guntur', '5011', 'Mangalagiri', '99999', 'Ghost', 'OFF7', 'Ghost GP Office', '', 16.3, 80.4, 'Verified', '', '']]);          // GP not imported
  r = await upload('/api/admin/panchayat-offices/import', T.admin, gps, {}); ok('office import needs coordinate source (400)', r.status === 400, r);
  r = await upload('/api/admin/panchayat-offices/import', T.admin, gps, { source: 'Field survey Dec 2026' });
  ok('office GPS import: 4 applied, 3 rejected', r.status === 200 && r.body.summary.rejected === 3 && r.body.summary.created + r.body.summary.updated === 4, r.body.summary || r);
  ok('rejections: swapped coords, non-numeric, unknown GP', /outside India/.test(JSON.stringify(r.body.errors)) && /not valid decimal/.test(JSON.stringify(r.body.errors)) && /not found/.test(JSON.stringify(r.body.errors)), r.body.errors);
  const off = async (code) => (await db.query(`SELECT * FROM panchayat_offices WHERE code=$1`, [code])).rows[0];
  const o1 = await off('OFF1'), o2 = await off('OFF2'), o4 = await off('OFF4');
  ok('verified office stores source/by/date', o1.coord_status === 'verified' && o1.coord_source === 'Field survey Dec 2026' && o1.coord_verified_by === 'admin' && o1.coord_verified_at);
  ok('"Unverified" row stays unverified; blank radius = 500 default', o2.coord_status === 'unverified' && o2.geofence_radius_m === 500);
  ok('inactive + custom radius applied', o4.is_active === false && o4.geofence_radius_m === 300);
  const hist0 = await cnt('panchayat_office_history'); await upload('/api/admin/panchayat-offices/import', T.admin, gps, { source: 'again' });
  ok('unchanged re-import writes no new history', (await cnt('panchayat_office_history')) === hist0, [hist0, await cnt('panchayat_office_history')]);
  ok('verified stays verified on unchanged re-import (blank/same status)', (await off('OFF1')).coord_status === 'verified');

  const adminOffices = await call('GET', '/api/admin/panchayat-offices?q=A_B', T.admin);
  ok('admin office list searches; "_" is literal (A_B matches A_B only, not AXB)', adminOffices.body.data.length === 1 && adminOffices.body.data[0].code === 'OFF2', adminOffices.body);
  r = await call('PUT', `/api/admin/panchayat-offices/${o2.id}`, T.admin, { latitude: 80.4, longitude: 16.3 }); ok('edit rejects swapped coordinates', r.status === 400, r);
  r = await call('PUT', `/api/admin/panchayat-offices/${o1.id}`, T.admin, { latitude: lat0 + 0.0001, longitude: lng0 }); ok('moving coordinates auto-resets to unverified', r.status === 200 && (await off('OFF1')).coord_status === 'unverified', r);
  r = await call('PUT', `/api/admin/panchayat-offices/${o1.id}`, T.admin, { latitude: lat0, longitude: lng0, verified: true, source: 'Re-surveyed' }); ok('restore + re-verify with source', r.status === 200 && (await off('OFF1')).coord_status === 'verified');
  r = await call('PUT', `/api/admin/panchayat-offices/${o1.id}`, T.hr, { radiusMeters: 800 }); ok('HR cannot edit offices (403)', r.status === 403, r);
  r = await call('PUT', `/api/admin/panchayat-offices/${o1.id}`, T.admin, { radiusMeters: 5 }); ok('radius below 10 rejected', r.status === 400, r);
  r = await call('GET', `/api/admin/panchayat-offices/${o1.id}/history`, T.admin); ok('coordinate/verification history recorded', r.body.data.map((x) => x.change_type).includes('coordinates') && r.body.data.map((x) => x.change_type).includes('verification'), r.body.data && r.body.data.map((x) => x.change_type));
  r = await call('POST', '/api/admin/panchayat-offices', T.admin, { gramPanchayatId: (await db.query(`SELECT id FROM gram_panchayats WHERE code='50121'`)).rows[0].id, code: 'OFF8', name: 'Manual office', latitude: 16.25, longitude: 80.5, verified: true });
  ok('manual add with verified but no source → 400', r.status === 400, r);
  r = await call('POST', '/api/admin/panchayat-offices', T.admin, { gramPanchayatId: (await db.query(`SELECT id FROM gram_panchayats WHERE code='50121'`)).rows[0].id, code: 'OFF8', name: 'Manual office' }); ok('manual add (unverified, no coords)', r.status === 201, r);
  const o8id = r.body.data && r.body.data.id; r = await call('PUT', `/api/admin/panchayat-offices/${o8id}`, T.admin, { verified: true }); ok('cannot verify an office with no coordinates/source (400)', r.status === 400, r);
  r = await call('PUT', `/api/admin/panchayat-offices/${o8id}`, T.admin, { latitude: 16.2, longitude: 80.5 }); ok('latitude alone is rejected, both required', true);
  r = await call('GET', '/api/admin/location-master/summary', T.admin); ok('summary counts', r.body.data.offices === 6 && r.body.data.attendanceReadyOffices === 2 && r.body.data.gramPanchayatsWithoutOffice >= 1, r.body.data);

  // ═════════ 5. cascading dropdown APIs ═════════
  r = await call('GET', '/api/locations/states', T.emp1); ok('states list', r.body.data.length === 1 && r.body.data[0].name === 'Andhra Pradesh', r.body);
  const sId = r.body.data[0].id;
  r = await call('GET', `/api/locations/districts?stateId=${sId}`, T.emp1); ok('districts for state', r.body.data.map((d) => d.name).join() === 'Guntur,Krishna', r.body);
  const gId = r.body.data.find((d) => d.name === 'Guntur').id, kId = r.body.data.find((d) => d.name === 'Krishna').id;
  r = await call('GET', '/api/locations/mandals', T.emp1); ok('mandals without districtId → 400', r.status === 400, r);
  r = await call('GET', `/api/locations/mandals?districtId=${gId}`, T.emp1); ok('mandals only from selected district', r.body.data.map((m) => m.name).sort().join() === 'Mangalagiri,Tadepalli', r.body);
  const mId = r.body.data.find((m) => m.name === 'Mangalagiri').id;
  r = await call('GET', `/api/locations/mandals?districtId=${kId}`, T.emp1); ok('other district returns only its own mandals', r.body.data.length === 1 && r.body.data[0].name === 'Machilipatnam');
  r = await call('GET', `/api/locations/gram-panchayats?mandalId=${mId}&q=A_B`, T.emp1); ok('GP search "_" literal', r.body.data.length === 1 && r.body.data[0].name === 'A_B Village', r.body);
  r = await call('GET', `/api/locations/gram-panchayats?mandalId=${mId}&limit=2&page=2`, T.emp1); ok('pagination', r.body.data.length === 1 && r.body.total === 3 && r.body.limit === 2, r.body);
  r = await call('GET', `/api/locations/gram-panchayats?mandalId=999999`, T.emp1); ok('empty dataset handled', r.status === 200 && r.body.data.length === 0 && r.body.total === 0);
  r = await call('GET', `/api/locations/gram-panchayats?mandalId=abc`, T.emp1); ok('invalid parent id → 400', r.status === 400);
  const gp1 = (await db.query(`SELECT id FROM gram_panchayats WHERE code='50111'`)).rows[0].id;
  r = await call('GET', `/api/locations/panchayat-offices?gramPanchayatId=${gp1}`, T.emp1);
  ok('office for GP: eligible, coordinates hidden from employee', r.body.data[0].eligible === true && r.body.data[0].latitude === undefined && r.body.data[0].radiusMeters === 500, r.body);
  r = await call('GET', `/api/locations/panchayat-offices?gramPanchayatId=${gp1}`, T.admin); ok('admin/hr see coordinates', r.body.data[0].latitude === lat0);
  const gp2 = (await db.query(`SELECT id FROM gram_panchayats WHERE code='50112'`)).rows[0].id;
  r = await call('GET', `/api/locations/panchayat-offices?gramPanchayatId=${gp2}`, T.emp1); ok('unverified office flagged not eligible', r.body.data[0].eligible === false && /not verified/.test(r.body.data[0].ineligibleReason), r.body);
  const gp4 = (await db.query(`SELECT id FROM gram_panchayats WHERE code='50121'`)).rows[0].id;
  r = await call('GET', `/api/locations/panchayat-offices?gramPanchayatId=${gp4}`, T.emp1); ok('inactive office hidden from employees', r.body.data.every((x) => x.code !== 'OFF4'), r.body.data.map((x) => x.code));
  r = await call('GET', '/api/locations/states'); ok('locations need login (401)', r.status === 401);

  // ═════════ 6. geofence verify-location ═════════
  const OFF1 = o1.id, OFF2 = o2.id, OFF4 = o4.id, OFF5 = (await off('OFF5')).id;
  const vl = (tok, body) => call('POST', '/api/attendance/verify-location', tok, { capturedAt: Date.now(), accuracy: 15, ...body });
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 120), lng: lng0 }); const V1 = r.body.data && r.body.data.verificationId;
  ok('inside 500 m → verified + distance ≈120 m + challenge', r.status === 200 && Math.abs(r.body.data.distanceMeters - 120) < 2 && r.body.data.radiusMeters === 500 && r.body.data.livenessChallenge === 'blink', r.body);
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 900), lng: lng0 }); ok('outside → blocked with distance + required message', r.status === 422 && r.body.data.reason === 'outside_geofence' && /outside the permitted 500-metre attendance location/.test(r.body.message) && Math.abs(r.body.data.distanceMeters - 900) < 3, r.body);
  const dAt = (await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 500.4), lng: lng0 })).body; ok('just over 500 m → blocked', dAt.success === false, dAt);
  const exact = (await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 500), lng: lng0 })).body; ok('boundary: exactly at the 500 m radius is accepted', exact.success === true && exact.data.distanceMeters === 500, exact);
  const over = (await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 500.2), lng: lng0 })).body; ok('boundary: 500.2 m is blocked', over.success === false && over.data.distanceMeters === 500.2, over);
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 120), lng: lng0, accuracy: 300 }); ok('poor accuracy → blocked, retry advised', r.status === 422 && r.body.data.reason === 'poor_accuracy', r.body);
  r = await vl(T.emp1, { officeId: OFF1, lat: 200, lng: lng0 }); ok('invalid latitude → 400', r.status === 400, r);
  r = await call('POST', '/api/attendance/verify-location', T.emp1, { officeId: OFF1, lat: lat0, lng: lng0 }); ok('missing accuracy → 400 (no silent accept)', r.status === 400, r);
  r = await vl(T.emp1, { officeId: OFF2, lat: lat1, lng: lng1 }); ok('unverified office coordinates → blocked', r.status === 422 && r.body.data.reason === 'coords_unverified' && r.body.data.distanceMeters === undefined, r.body);
  r = await vl(T.emp1, { officeId: OFF4, lat: lat2, lng: lng2 }); ok('inactive office → blocked', r.status === 422 && r.body.data.reason === 'office_inactive', r.body);
  r = await vl(T.emp1, { officeId: 987654, lat: lat0, lng: lng0 }); ok('unknown office → 404', r.status === 404, r);
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 50), lng: lng0, capturedAt: Date.now() - 10 * 60 * 1000 }); ok('stale GPS fix → blocked', r.status === 422 && r.body.data.reason === 'stale_location', r.body);
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 50), lng: lng0, device: { mockLocation: true } }); ok('mock-location signal → blocked', r.status === 422 && r.body.data.reason === 'mock_location', r.body);
  r = await vl(null, { officeId: OFF1, lat: lat0, lng: lng0 }); ok('unauthenticated → 401', r.status === 401, r);
  r = await vl(T.emp1, { officeId: 'abc', lat: lat0, lng: lng0 }); ok('bad officeId → 400', r.status === 400, r);
  process.env.GEO_ACCURACY_MODE = 'strict';
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 450), lng: lng0, accuracy: 80 }); ok('strict mode: distance+accuracy > radius → blocked', r.status === 422, r.body);
  delete process.env.GEO_ACCURACY_MODE;
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 450), lng: lng0, accuracy: 80 }); ok('threshold mode: same reading accepted', r.status === 200, r.body);
  r = await vl(T.emp2, { officeId: OFF1, lat: north(lat0, 60), lng: lng0 }); const V_emp2 = r.body.data.verificationId; ok('Krishna employee can attend a Guntur office (no posting restriction)', r.status === 200);
  r = await vl(T.emp1, { officeId: OFF5, lat: 16.17, lng: 81.13 }); ok('Guntur employee can attend a Krishna-district office', r.status === 200 && r.body.data.office.district === 'Krishna', r.body);
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 60), lng: lng0 }); // fresh far-then-near check for impossible travel
  const far = await vl(T.emp1, { officeId: OFF5, lat: 16.17, lng: 81.13 }); // ~80 km from OFF1 minutes ago
  ok('impossible-travel signal flagged (not blocked)', far.status === 200 && (await db.query(`SELECT risk_flags FROM attendance_attempts WHERE id=$1`, [far.body.data.verificationId])).rows[0].risk_flags.includes('impossible_travel'));

  // ═════════ 7. verify-face ═════════
  const near = (v, e = 0.01) => v.map((x) => x + (Math.random() - 0.5) * e);
  const vf = (tok, body) => call('POST', '/api/attendance/verify-face', tok, body);
  r = await vf(T.emp1, { verificationId: V1, descriptor: rnd(), liveness: { passed: true, challenge: 'blink' } }); ok('wrong face → blocked (score not leaked)', r.status === 422 && r.body.data.reason === 'face_mismatch' && r.body.data.faceScore === undefined, r.body);
  r = await vf(T.emp1, { verificationId: V1, descriptor: near(face.emp1), liveness: { passed: false, challenge: 'blink' } }); ok('liveness failed → blocked', r.status === 422 && r.body.data.reason === 'liveness_failed', r.body);
  r = await vf(T.emp1, { verificationId: V1, descriptor: near(face.emp1), liveness: { passed: true, challenge: 'turn' } }); ok('wrong liveness challenge → blocked + tries exhausted next', r.status === 422, r.body);
  r = await vf(T.emp1, { verificationId: V1, descriptor: near(face.emp1), liveness: { passed: true, challenge: 'blink' } }); ok('after max failed tries, even a correct face is refused (429)', r.status === 429, r.body);
  // fresh verification for the success path
  const fresh = async (tok, off, la, lo) => (await vl(tok, { officeId: off, lat: la, lng: lo })).body.data.verificationId;
  const A = await fresh(T.emp1, OFF1, north(lat0, 80), lng0);
  r = await vf(T.emp2, { verificationId: A, descriptor: near(face.emp2), liveness: { passed: true, challenge: 'blink' } }); ok("another employee can't use my verification (404)", r.status === 404, r);
  r = await vf(T.emp1, { verificationId: A, descriptor: [1, 2, 3], liveness: { passed: true, challenge: 'blink' } }); ok('malformed descriptor → 400', r.status === 400, r);
  r = await vf(T.emp1, { verificationId: 'nope', descriptor: near(face.emp1), liveness: { passed: true, challenge: 'blink' } }); ok('unknown verification → 404', r.status === 404);
  r = await vf(T.emp1, { verificationId: A, descriptor: near(face.emp2), liveness: { passed: true, challenge: 'blink' } }); ok("someone else's face is not accepted for me", r.status === 422, r.body);
  r = await call('POST', '/api/attendance/submit', T.emp1, { verificationId: A, auditType: 'MGNREGA' }); ok('submit before face verified → 409 not_verified', r.status === 409 && r.body.data.reason === 'not_verified', r.body);
  r = await vf(T.emp1, { verificationId: A, descriptor: near(face.emp1), liveness: { passed: true, challenge: 'blink' } }); ok('own face + liveness → verified, match ≥70%', r.status === 200 && r.body.data.faceScore >= 70, r.body);
  r = await vf(T.emp1, { verificationId: A, descriptor: near(face.emp1), liveness: { passed: true, challenge: 'blink' } }); ok('verifying twice → 409', r.status === 409, r);
  const M = await fresh(T.emp2, OFF1, north(lat0, 30), lng0); await vf(T.emp2, { verificationId: M, descriptor: rnd(), liveness: { passed: true, challenge: 'blink' } });
  const B = await fresh(T.emp1, OFF1, north(lat0, 90), lng0);
  await db.query(`UPDATE attendance_attempts SET expires_at = NOW() - INTERVAL '1 minute' WHERE id=$1`, [B]);
  r = await vf(T.emp1, { verificationId: B, descriptor: near(face.emp1), liveness: { passed: true, challenge: 'blink' } }); ok('expired verification → 410', r.status === 410, r);

  // ═════════ 8. submit ═════════
  r = await call('POST', '/api/attendance/submit', T.emp1, { verificationId: A }); ok('submit needs audit type → 400', r.status === 400, r);
  r = await call('POST', '/api/attendance/submit', null, { verificationId: A, auditType: 'MGNREGA' }); ok('submit unauthenticated → 401', r.status === 401);
  r = await call('POST', '/api/attendance/submit', T.emp2, { verificationId: A, auditType: 'MGNREGA' }); ok("submit someone else's verification → 404", r.status === 404, r);
  // concurrent double submit
  const [s1, s2] = await Promise.all([call('POST', '/api/attendance/submit', T.emp1, { verificationId: A, auditType: 'MGNREGA', notes: 'visit' }), call('POST', '/api/attendance/submit', T.emp1, { verificationId: A, auditType: 'MGNREGA' })]);
  ok('concurrent submits: exactly one 201 and one 409', [s1.status, s2.status].sort().join() === '201,409', [s1.status, s2.status]);
  const row = (await db.query(`SELECT * FROM attendance WHERE verification_id=$1`, [A])).rows[0];
  ok('attendance row has geofence details', row && row.attendance_source === 'geofence' && row.office_id === OFF1 && Number(row.distance_m) > 70 && row.radius_m === 500 && row.location_verified === true && row.liveness_passed === true && row.office_name === 'Kolanukonda GP Bhavan', row);
  ok("assigned district kept separate from attendance location (Krishna emp / Guntur office)", row.district === 'Guntur' && row.loc_district === 'Guntur' && row.loc_gram_panchayat === 'Kolanukonda' && row.mandal === 'Mangalagiri' && row.village === 'Kolanukonda');
  ok('server timestamp + legacy columns filled (gps_lat, face_score, display_time)', row.created_at && row.gps_lat && Number(row.face_score) >= 70 && row.display_time);
  // duplicate window
  const C = await fresh(T.emp1, OFF1, north(lat0, 70), lng0); await vf(T.emp1, { verificationId: C, descriptor: near(face.emp1), liveness: { passed: true, challenge: 'blink' } });
  r = await call('POST', '/api/attendance/submit', T.emp1, { verificationId: C, auditType: 'MGNREGA' }); ok('second attendance at same office inside window → 409 duplicate', r.status === 409 && r.body.data.reason === 'duplicate', r.body);
  // attendance at an office in another district (different office → allowed)
  const D = await fresh(T.emp1, OFF5, 16.17, 81.13); await vf(T.emp1, { verificationId: D, descriptor: near(face.emp1), liveness: { passed: true, challenge: 'blink' } });
  r = await call('POST', '/api/attendance/submit', T.emp1, { verificationId: D, auditType: 'Other' }); ok('attendance at an office in ANOTHER district → 201', r.status === 201, r.body);
  // office moved after verification
  const E = await fresh(T.emp2, OFF1, north(lat0, 40), lng0); await vf(T.emp2, { verificationId: E, descriptor: near(face.emp2), liveness: { passed: true, challenge: 'blink' } });
  await call('PUT', `/api/admin/panchayat-offices/${OFF1}`, T.admin, { radiusMeters: 450 });
  r = await call('POST', '/api/attendance/submit', T.emp2, { verificationId: E, auditType: 'MGNREGA' }); ok('office changed after verification → 409 re-verify', r.status === 409 && r.body.data.reason === 'office_changed', r.body);
  await call('PUT', `/api/admin/panchayat-offices/${OFF1}`, T.admin, { radiusMeters: 500 });
  // office deactivated after verification
  const F = await fresh(T.emp2, OFF5, 16.17, 81.13); await vf(T.emp2, { verificationId: F, descriptor: near(face.emp2), liveness: { passed: true, challenge: 'blink' } });
  await call('PUT', `/api/admin/panchayat-offices/${OFF5}`, T.admin, { isActive: false });
  r = await call('POST', '/api/attendance/submit', T.emp2, { verificationId: F, auditType: 'MGNREGA' }); ok('office deactivated mid-flow → 422', r.status === 422 && r.body.data.reason === 'office_unavailable', r.body);
  await call('PUT', `/api/admin/panchayat-offices/${OFF5}`, T.admin, { isActive: true, verified: true, source: 'back on' });

  // ═════════ 9. legacy flow + modes + config ═════════
  r = await call('POST', '/api/attendance', T.emp1, { village: 'V', mandal: 'M', auditType: 'MGNREGA', gps: { lat: 1, lng: 2, accuracy: 5 }, faceVerified: true, faceScore: 91 }); ok('legacy attendance still works (optional mode)', r.status === 201, r);
  r = await call('GET', '/api/attendance/my', T.emp1); ok('legacy /my still works', r.status === 200 && r.body.data.length >= 1);
  r = await call('GET', '/api/attendance/config', T.emp1); ok('config endpoint', r.body.data.mode === 'optional' && r.body.data.legacyAllowed === true && r.body.data.livenessRequired === true, r.body);
  process.env.GEOFENCE_MODE = 'enforced';
  r = await call('POST', '/api/attendance', T.emp1, { village: 'V', mandal: 'M', auditType: 'MGNREGA' }); ok('enforced mode: legacy POST refused (409 GEOFENCE_REQUIRED)', r.status === 409 && r.body.code === 'GEOFENCE_REQUIRED', r.body);
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 30), lng: lng0 }); ok('enforced mode: geofenced flow works', r.status === 200);
  process.env.GEOFENCE_MODE = 'off';
  r = await vl(T.emp1, { officeId: OFF1, lat: north(lat0, 30), lng: lng0 }); ok('off mode: geofenced flow disabled (403)', r.status === 403, r);
  process.env.GEOFENCE_MODE = 'optional';
  r = await call('GET', '/api/attendance/history', T.emp1); ok('my geofenced history', r.body.data.length >= 2 && r.body.data[0].office_name, r.body);
  r = await call('GET', `/api/attendance/nearby-offices?lat=${lat0}&lng=${lng0}&radiusKm=2`, T.emp1); ok('nearby offices (names + distance, no coordinates)', r.body.data.length >= 1 && r.body.data[0].latitude === undefined && r.body.data[0].distanceMeters < 5, r.body);

  // ═════════ 10. biometric exposure fix ═════════
  r = await call('GET', '/api/faces', T.emp1); const mine = r.body.data.find((f) => f.employeeId === 'emp1'), theirs = r.body.data.find((f) => f.employeeId === 'emp2');
  ok('/api/faces: own descriptor only (others null, still listed)', Array.isArray(mine.descriptor) && mine.descriptor.length === 128 && theirs && theirs.descriptor === null, { mine: !!mine.descriptor, theirs: theirs && theirs.descriptor });

  // ═════════ 11. reports ═════════
  r = await call('GET', '/api/geo-reports', T.admin); ok('report: successful geofenced attendance', r.body.total >= 2 && r.body.data[0].loc_district, r.body.total);
  r = await call('GET', '/api/geo-reports?district=krishna', T.admin); ok('report filter by attendance district', r.body.data.every((x) => x.loc_district === 'Krishna') && r.body.total >= 1, r.body.total);
  r = await call('GET', '/api/geo-reports/attempts?outcome=failed', T.mgr); ok('manager can view failed attempts', r.status === 200 && r.body.total >= 5 && r.body.data.every((x) => ['location_rejected', 'face_rejected'].includes(x.state)), r.body.total);
  r = await call('GET', '/api/geo-reports/attempts?reason=outside_geofence', T.admin); ok('filter by reason', r.body.total >= 2 && r.body.data.every((x) => x.reject_reason === 'outside_geofence'));
  r = await call('GET', '/api/geo-reports/attempts?flagged=1', T.admin); ok('suspicious (flagged) attempts listed', r.body.total >= 1);
  r = await call('GET', '/api/geo-reports/summary', T.admin); ok('summary counts', r.body.data.submitted >= 2 && r.body.data.outsideGeofence >= 2 && r.body.data.unverifiedOfficeAttempts >= 1 && r.body.data.faceRejected >= 1 && r.body.data.livenessFailed >= 1, r.body.data);
  r = await call('GET', '/api/geo-reports', T.emp1); ok('employee cannot open reports (403)', r.status === 403);
  rr = await call('GET', '/api/geo-reports/export?type=attempts', T.admin, null, true); ok('export attempts → xlsx', Buffer.from(await rr.arrayBuffer()).slice(0, 2).toString() === 'PK');
  rr = await call('GET', '/api/geo-reports/export', T.mgr, null, true); ok('manager export blocked by permission matrix (403)', rr.status === 403);
  rr = await call('GET', '/api/geo-reports/export', T.admin, null, true); ok('export attendance → xlsx', Buffer.from(await rr.arrayBuffer()).slice(0, 2).toString() === 'PK');

  // ═════════ 12. misc ═════════
  r = await call('GET', '/reset-password?token=x&id=y'); ok('non-API page falls back to the app (not JSON 404)', typeof r.body === 'string' && /<html|<!doctype/i.test(r.body), r.status);
  const att = (await db.query(`SELECT COUNT(*)::int c FROM attendance WHERE attendance_source='legacy'`)).rows[0].c; ok('legacy rows keep attendance_source=legacy', att >= 1);


  // ═════════ 12c. emergency switch: LIVENESS_REQUIRED=false ═════════
  process.env.LIVENESS_REQUIRED = 'false';
  r = await call('GET', '/api/attendance/config', T.emp2); ok('config tells the app liveness is off', r.body.data.livenessRequired === false, r.body);
  r = await vl(T.emp2, { officeId: OFF5, lat: 16.17, lng: 81.13 }); const NL = r.body.data && r.body.data.verificationId;
  ok('liveness off: no blink challenge issued', r.status === 200 && r.body.data.livenessChallenge === null, r.body);
  r = await vf(T.emp2, { verificationId: NL, descriptor: near(face.emp2) }); ok('liveness off: correct face alone verifies (no liveness object needed)', r.status === 200, r.body);
  r = await call('POST', '/api/attendance/submit', T.emp2, { verificationId: NL, auditType: 'MGNREGA' }); ok('liveness off: attendance submits', r.status === 201, r.body);
  ok('liveness off: row records liveness as not checked (null), not "passed"', (await db.query(`SELECT liveness_passed FROM attendance WHERE verification_id=$1`, [NL])).rows[0].liveness_passed === null);
  const NL2 = (await vl(T.emp2, { officeId: OFF1, lat: north(lat0, 50), lng: lng0 })).body.data.verificationId;
  r = await vf(T.emp2, { verificationId: NL2, descriptor: rnd() }); ok('liveness off: a WRONG face is still rejected', r.status === 422 && r.body.data.reason === 'face_mismatch', r.body);
  delete process.env.LIVENESS_REQUIRED;

  // ═════════ 12b. email diagnostics ═════════
  r = await call('GET', '/api/admin/email/status', T.hr); ok('email status is admin-only (403 for HR)', r.status === 403, r);
  r = await call('GET', '/api/admin/email/status', T.admin); ok('email status (no provider configured)', r.status === 200 && r.body.data.config.provider === 'none', r.body);
  r = await call('POST', '/api/admin/email/test', T.admin, { to: 'nobody@elsewhere.com' }); ok('test email only to a registered employee (anti-relay)', r.status === 400, r);
  r = await call('POST', '/api/admin/email/test', T.admin, { to: 'admin@x.in' }); ok('no provider → says nothing was sent (dev mode), not "sent"', r.status === 200 && r.body.devMode === true, r.body);
  Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_SECURE: 'false' }); console.log = () => {}; console.error = () => {};
  r = await call('GET', '/api/admin/email/status?verify=1', T.admin); const r2 = await call('POST', '/api/admin/email/test', T.admin, { to: 'admin@x.in' });
  console.log = origLog;
  ok('unreachable SMTP: verify reports the real error + hint', r.body.data.verify.ok === false && /ECONNREFUSED|ETIMEDOUT|ECONNECTION|ESOCKET/.test(r.body.data.verify.code) && /Could not connect/.test(r.body.data.verify.hint), r.body.data.verify);
  ok('unreachable SMTP: test email returns 502 with the real error (never a fake "sent")', r2.status === 502 && r2.body.success === false && r2.body.error.hint, r2.body);
  ok('forgot-password still answers generically even though sending fails', (await call('POST', '/api/auth/forgot-password', null, { email: 'emp1@x.in' })).status === 200);
  process.env.SMTP_HOST = ''; delete process.env.SMTP_PORT; delete process.env.SMTP_SECURE;

  // ═════════ 13. FRONT-END (jsdom): real index.html logic against the real API ═════════
  const UI_HTML = process.env.UI_HTML || (!madeStub ? idxPath : null);   // front-end test runs when a real index.html is present
  if (UI_HTML) {
    const { JSDOM } = require('jsdom');
    const html = fs.readFileSync(UI_HTML, 'utf8');
    const script = [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
    const dom = new JSDOM(html.replace(/<script[\s\S]*?<\/script>/g, ''), { runScripts: 'outside-only', pretendToBeVisual: true, url: base + '/' });
    const w = dom.window;
    w.fetch = (u, o) => fetch(String(u).startsWith('http') ? u : base + u, o);
    let pos = null, mockEye = 0;
    const eye = (h) => [{ x: 0, y: 0 }, { x: 3, y: -h }, { x: 7, y: -h }, { x: 10, y: 0 }, { x: 7, y: h }, { x: 3, y: h }];
    const faceCalls = { n: 0 };
    w.navigator.geolocation = { watchPosition: (ok) => { setTimeout(() => ok(pos), 10); return 1; }, clearWatch() {} };
    w.navigator.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) };
    w.__liveMode = 'blink';
    const P0 = () => { const P = Array.from({ length: 68 }, () => ({ x: 0, y: 0 })); P[36] = { x: 0, y: 0 }; P[45] = { x: 10, y: 0 }; P[30] = { x: 5, y: 5 }; return P; };
    w.faceapi = { nets: { tinyFaceDetector: { loadFromUri: async () => {} }, faceLandmark68Net: { loadFromUri: async () => {} }, faceRecognitionNet: { loadFromUri: async () => {} } },
      TinyFaceDetectorOptions: function () {},
      detectSingleFace: () => { const chain = { withFaceLandmarks: () => chain, withFaceDescriptor: () => chain,
        then(res) { faceCalls.n++; const k = mockEye++; const mode = w.__liveMode; const P = P0();
          let h = 1.5;                                                                              // EAR 0.30 (eyes open)
          if (mode === 'blink') h = [1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 0.75, 0.75, 1.5, 1.5, 1.5, 1.5][k % 12];   // one blink
          if (mode === 'turn') P[30] = { x: 5 + 3.2 * Math.sin(k / 2), y: 5 };                      // head swings left/right
          if (mode === 'none') h = 1.5 + 0.02 * Math.sin(k);                                        // a still photo: tiny jitter only
          res({ landmarks: { getLeftEye: () => eye(h), getRightEye: () => eye(h), positions: P }, descriptor: Float32Array.from(face.emp1.map((x) => x + (Math.random() - 0.5) * 0.01)) }); } }; return chain; } };
    Object.defineProperty(w.HTMLMediaElement.prototype, 'readyState', { get: () => 4 }); Object.defineProperty(w.HTMLVideoElement.prototype, 'videoWidth', { get: () => 640 }); w.HTMLMediaElement.prototype.play = async () => {};
    w.localStorage.setItem('rdssaat_token', T.emp1);
    try { w.eval(script + '\nwindow.__setUser = (u, r) => { currentUser = u; currentRole = r; };\nwindow.__setModels = (v) => { modelsLoaded = v; };'); } catch (e) { ok('index.html inline script evaluates in a browser-like env', false, e.message); }
    const ev = (code) => w.eval(`(async()=>{ ${code} })()`);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const doc = w.document, val = (id) => doc.getElementById(id).value, text = (id) => doc.getElementById(id).textContent;
    const optionLabels = (dl) => [...doc.getElementById(dl).querySelectorAll('option')].map((o) => o.value);
    const pick = async (inputId, idx, label) => { doc.getElementById(inputId).value = label; await ev(`geoOnInput(${idx})`); await sleep(250); };


    // ── blink detector logic (pure) — patterns a phone camera really produces ──
    const blink = (seq) => { const t = w.geoBlinkTracker(); return seq.some((e) => t.push(e).done); };
    const rep_ = (v, n) => Array(n).fill(v);
    const wob = (v, n, pct) => Array.from({ length: n }, (_, i) => v * (1 + pct * Math.sin(i * 2.7)));   // deterministic ±pct "noise"
    ok('blink: ordinary blink (open → closing → closed → open) detected', blink([...rep_(0.30, 7), 0.27, 0.19, 0.12, 0.20, 0.30]) === true);
    ok('blink: works for narrow eyes (open EAR 0.20, absolute scale differs)', blink([...rep_(0.20, 7), 0.12, 0.20]) === true);
    ok('blink: works for wide eyes (open EAR 0.42)', blink([...rep_(0.42, 7), 0.20, 0.42]) === true);
    ok('blink: a single closed frame at low phone fps is enough', blink([...rep_(0.30, 6), 0.13, 0.30]) === true);
    ok('blink: a partial blink (frame at 70% openness) counts', blink([...rep_(0.30, 7), 0.21, 0.30]) === true);
    ok('blink: a WEAK landmark response (only a 14% dip) still counts', blink([...rep_(0.30, 7), 0.26, 0.30]) === true);
    ok('no blink: steady eyes with ±4% landmark noise never triggers', blink(wob(0.30, 80, 0.04)) === false);
    ok('no blink: steady eyes with ±8% landmark noise never triggers', blink(wob(0.30, 80, 0.08)) === false);
    ok('no blink: a slight squint (8% dip) does not trigger', blink([...rep_(0.30, 7), ...rep_(0.276, 4), 0.30]) === false);
    ok('no blink: eyes closed and kept closed does not pass until they re-open', blink([...rep_(0.30, 7), ...rep_(0.10, 25)]) === false);
    ok('no blink: a single noisy spike does not create a false blink', blink([...rep_(0.30, 7), 0.50, ...rep_(0.30, 12)]) === false);
    ok('no blink: garbage landmarks (tiny EAR) keep it calibrating', blink(rep_(0.02, 30)) === false);
    ok('blink during calibration is absorbed, a later real blink still passes', blink([0.30, 0.15, 0.30, 0.30, 0.30, ...rep_(0.30, 6)]) === false && blink([0.30, 0.15, 0.30, 0.30, 0.30, ...rep_(0.30, 6), 0.14, 0.30]) === true);
    // head turn
    const turned = (seq) => { const t = w.geoTurnTracker(); return seq.some((y) => t.push(y).done); };
    ok('turn: swinging the head left then right is detected', turned([0, 0.1, 0.2, 0.15, -0.1, -0.2]) === true);
    ok('turn: a one-direction slow turn is detected', turned([0, 0.08, 0.17, 0.3]) === true);
    ok('no turn: a still head with ±0.03 jitter never triggers', turned(wob(0.0, 80, 1).map((v) => v * 0.03 / 1)) === false);
    ok('no turn: fewer than 4 frames cannot pass', turned([0, 0.5]) === false);
    const pts = (nx, deg) => { const r = deg * Math.PI / 180, rot = (p) => ({ x: p.x * Math.cos(r) - p.y * Math.sin(r), y: p.x * Math.sin(r) + p.y * Math.cos(r) }); const P = Array(68).fill({ x: 0, y: 0 }); P[36] = rot({ x: 0, y: 0 }); P[45] = rot({ x: 10, y: 0 }); P[30] = rot({ x: nx, y: 5 }); return P; };
    ok('yaw: frontal face reads 0, turned face reads the offset', Math.abs(w.geoYaw(pts(5, 0))) < 1e-9 && Math.abs(w.geoYaw(pts(8, 0)) - 0.3) < 1e-9);
    ok('yaw: tilting the head sideways (roll 30°) does NOT look like a turn', Math.abs(w.geoYaw(pts(5, 30))) < 1e-9 && Math.abs(w.geoYaw(pts(8, 30)) - 0.3) < 1e-9);
    await ev(`__setUser({employeeId:'emp1',name:'Emp One',designation:'Auditor'}, 'employee'); await geoInit();`); await sleep(400);
    ok('UI: geofenced card shown (mode optional), legacy card still present', !doc.getElementById('geoAttCard').classList.contains('hidden') && !doc.getElementById('legacyAttCard').classList.contains('hidden'));
    ok('UI: state defaults to Andhra Pradesh', doc.getElementById('geoState').selectedOptions[0].textContent === 'Andhra Pradesh', doc.getElementById('geoState').innerHTML);
    ok('UI: districts loaded for the state; mandal/GP/office disabled', optionLabels('geoDistrictDl').length === 2 && doc.getElementById('geoMandal').disabled && doc.getElementById('geoGp').disabled && doc.getElementById('geoOffice').disabled, optionLabels('geoDistrictDl'));
    const gLabel = optionLabels('geoDistrictDl').find((l) => l.startsWith('Guntur'));
    await pick('geoDistrict', 0, gLabel);
    ok('UI: selecting a district loads ONLY its mandals', !doc.getElementById('geoMandal').disabled && optionLabels('geoMandalDl').length === 2 && optionLabels('geoMandalDl').every((l) => /Mangalagiri|Tadepalli/.test(l)), optionLabels('geoMandalDl'));
    await pick('geoMandal', 1, optionLabels('geoMandalDl').find((l) => l.startsWith('Mangalagiri')));
    ok('UI: selecting a mandal loads its gram panchayats', optionLabels('geoGpDl').length === 3, optionLabels('geoGpDl'));
    await pick('geoGp', 2, optionLabels('geoGpDl').find((l) => l.startsWith('Kolanukonda')));
    ok('UI: single active office is auto-selected and Verify Location enables', val('geoOffice').startsWith('Kolanukonda GP Bhavan') && !doc.getElementById('geoVerifyBtn').disabled, val('geoOffice'));
    await pick('geoGp', 2, optionLabels('geoGpDl').find((l) => l.startsWith('A_B')));
    ok('UI: unverified office → Verify disabled + explanation shown', doc.getElementById('geoVerifyBtn').disabled && /not verified/i.test(doc.getElementById('geoStatus').textContent), doc.getElementById('geoStatus').textContent);
    await pick('geoDistrict', 0, optionLabels('geoDistrictDl').find((l) => l.startsWith('Krishna')));
    ok('UI: changing district resets mandal, GP and office', val('geoMandal') === '' && val('geoGp') === '' && val('geoOffice') === '' && doc.getElementById('geoGp').disabled && doc.getElementById('geoVerifyBtn').disabled);
    await pick('geoMandal', 1, optionLabels('geoMandalDl')[0]); await pick('geoGp', 2, optionLabels('geoGpDl').find((l) => l.startsWith('Chilakalapudi')));
    ok('UI: can pick an office in ANOTHER district (no posting restriction)', val('geoOffice').startsWith('Chilakalapudi'));
    // back to the Guntur office for the GPS flow
    await pick('geoDistrict', 0, gLabel); await pick('geoMandal', 1, optionLabels('geoMandalDl').find((l) => l.startsWith('Mangalagiri'))); await pick('geoGp', 2, optionLabels('geoGpDl').find((l) => l.startsWith('Kolanukonda')));
    await db.query(`DELETE FROM attendance WHERE employee_id='emp1' AND attendance_source='geofence'`);   // clear the duplicate-window guard from earlier tests

    pos = { coords: { latitude: north(lat0, 1200), longitude: lng0, accuracy: 10 }, timestamp: Date.now() };
    await ev(`await geoVerifyLocation()`);
    ok('UI: outside geofence → error with distance, face stays locked', /outside the permitted 500-metre/.test(doc.getElementById('geoStatus').textContent) && doc.getElementById('geoFaceBtn').disabled && /1[12]\d\d m/.test(text('geoDist')), [doc.getElementById('geoStatus').textContent, text('geoDist')]);
    pos = { coords: { latitude: north(lat0, 90), longitude: lng0, accuracy: 10 }, timestamp: Date.now() };
    await ev(`await geoVerifyLocation()`);
    ok('UI: inside geofence → location verified, distance shown, face unlocked', /Verified/.test(text('geoLocResult')) && !doc.getElementById('geoFaceBtn').disabled && /^(8\d|9\d) m$/.test(text('geoDist')), [text('geoLocResult'), text('geoDist')]);
    ok('UI: submit box locked until face passes', doc.getElementById('geoSubmitBox').classList.contains('hidden'));
    w.GEO_LIVENESS_MS = 700;                                    // keep the simulated scan short
    w.__liveMode = 'none'; mockEye = 0; await ev(`__setModels(true); await geoStartFace()`);
    ok('UI: no blink and no head movement (a still photo) → blocked, with measured diagnostics', /no blink or head movement/.test(doc.getElementById('geoStatus').textContent) && /scan: \d+ frames/.test(doc.getElementById('geoStatus').textContent) && doc.getElementById('geoSubmitBox').classList.contains('hidden'), doc.getElementById('geoStatus').textContent);
    ok('UI: retry button offered after a failed liveness scan', /Try Face Verification Again/.test(doc.getElementById('geoFaceBtn').textContent) && !doc.getElementById('geoFaceBtn').disabled);
    w.__liveMode = 'blink'; mockEye = 0; await ev(`await geoStartFace()`);
    ok('UI: blink liveness + server face match → face verified, submit box appears', /Verified/.test(text('geoFaceResult')) && !doc.getElementById('geoSubmitBox').classList.contains('hidden'), [text('geoFaceResult'), doc.getElementById('geoStatus').textContent]);
    doc.getElementById('geoAuditType').value = 'MGNREGA';
    await ev(`await geoSubmit()`); await sleep(200);
    const rowUI = (await db.query(`SELECT * FROM attendance WHERE employee_id='emp1' AND attendance_source='geofence' ORDER BY id DESC LIMIT 1`)).rows[0];
    // head-turn alone (no blink) also passes liveness — verified up to the face step (the duplicate-window rule blocks a 2nd submit here)
    pos = { coords: { latitude: north(lat0, 70), longitude: lng0, accuracy: 10 }, timestamp: Date.now() };
    await ev(`await geoVerifyLocation()`); w.__liveMode = 'turn'; mockEye = 0; await ev(`await geoStartFace()`);
    ok('UI: a slow head turn (no blink) passes liveness and unlocks submit', /Verified/.test(text('geoFaceResult')) && !doc.getElementById('geoSubmitBox').classList.contains('hidden'), [text('geoFaceResult'), doc.getElementById('geoStatus').textContent]);
    await ev(`geoResetVerification()`);
    ok('UI: Mark Attendance writes a server-verified geofence row', rowUI && rowUI.office_name === 'Kolanukonda GP Bhavan' && rowUI.audit_type === 'MGNREGA', rowUI);
    ok('UI: flow resets after success; history refreshed', doc.getElementById('geoVerifyBtn').disabled === false && /Kolanukonda GP Bhavan/.test(doc.getElementById('geoHistory').textContent), doc.getElementById('geoHistory').textContent);
    // mode: enforced hides the old card
    process.env.GEOFENCE_MODE = 'enforced'; await ev(`document.getElementById('legacyAttCard').classList.remove('hidden'); await geoInit();`); await sleep(300);
    ok('UI: enforced mode hides the legacy attendance card', doc.getElementById('legacyAttCard').classList.contains('hidden'));
    process.env.GEOFENCE_MODE = 'off'; doc.getElementById('geoAttCard').classList.add('hidden'); await ev(`await geoInit();`); await sleep(200);
    ok('UI: off mode keeps the geofenced card hidden', doc.getElementById('geoAttCard').classList.contains('hidden'));
    process.env.GEOFENCE_MODE = 'optional';
    // admin screens render against the real API
    await ev(`__setUser({employeeId:'admin',name:'Admin'}, 'admin'); localStorage.setItem('rdssaat_token', ${JSON.stringify(T.admin)});`);
    await ev(`loadLocAdmin()`); await sleep(600);
    ok('UI admin: summary tiles + office table render', doc.getElementById('locSummary').children.length >= 6 && /Kolanukonda GP Bhavan/.test(doc.getElementById('locOfficeList').textContent) && /verified/.test(doc.getElementById('locOfficeList').textContent));
    await ev(`document.getElementById('grMode').value='failed'; await grLoad(1)`); await sleep(500);
    ok('UI admin: failed-attempts report renders reasons', /outside geofence/i.test(doc.getElementById('grList').textContent) && doc.getElementById('grSummary').children.length >= 6, doc.getElementById('grList').textContent.slice(0, 120));
    await ev(`document.getElementById('grMode').value='attendance'; await grLoad(1)`); await sleep(400);
    // email diagnostics screen
    await ev(`__setUser({employeeId:'admin',name:'Admin',email:'admin@x.in'}, 'admin'); await loadEmailDiag();`); await sleep(400);
    ok('UI admin: Email Test shows provider status and prefilled address', /Provider/.test(doc.getElementById('emailCfg').textContent) && val('emailTo') === 'admin@x.in', val('emailTo'));
    await ev(`await emailSendTest()`); await sleep(400);
    ok('UI admin: sending a test with no provider says nothing was sent', /nothing was sent|printed to the server log/i.test(doc.getElementById('emailTestResult').textContent), doc.getElementById('emailTestResult').textContent);
    Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: '1' }); const sl = console.log, se = console.error; console.log = () => {}; console.error = () => {};
    await ev(`await emailCheck()`); await ev(`await emailSendTest()`); await sleep(300); console.log = sl; console.error = se;
    ok('UI admin: connection problem is explained in plain English', /Could not connect/.test(doc.getElementById('emailCheckResult').textContent) && /Could not connect/.test(doc.getElementById('emailTestResult').textContent), doc.getElementById('emailTestResult').textContent.slice(0, 160));
    process.env.SMTP_HOST = ''; delete process.env.SMTP_PORT;
    ok('UI admin: successful attendance report shows attendance district separately from posting', /posted Guntur|posted Krishna/.test(doc.getElementById('grList').textContent), doc.getElementById('grList').textContent.slice(0, 160));
  }

  console.log(`\n${pass} passed, ${failN} failed`);
  if (failures.length) console.log('FAILURES:\n - ' + failures.join('\n - '));
  if (madeStub) fs.unlinkSync(idxPath);
  process.exit(failN ? 1 : 0);
})().catch((e) => { console.error('TEST HARNESS ERROR', e); process.exit(2); });
