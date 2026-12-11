// mail.test.js — proves the mailer really delivers over SMTP and HTTP APIs, and explains failures. Dev only.
// Needs: npm i -D smtp-server      Run: node mail.test.js
const http = require('http'); const { SMTPServer } = require('smtp-server');
let pass = 0, fail = 0; const bad = [];
const ok = (n, c, x) => { if (c) pass++; else { fail++; bad.push(n + (x !== undefined ? ' → ' + JSON.stringify(x) : '')); } };
const origLog = console.log, origErr = console.error; const quiet = () => { console.log = () => {}; console.error = () => {}; }; const loud = () => { console.log = origLog; console.error = origErr; };
const ENV = ['EMAIL_PROVIDER', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'BREVO_API_KEY', 'BREVO_API_URL', 'RESEND_API_KEY', 'RESEND_API_URL', 'RENDER'];
const reset = () => ENV.forEach((k) => delete process.env[k]);
(async () => {
  const mail = require('./mailer');
  const got = [];
  const smtp = new SMTPServer({ authOptional: false, allowInsecureAuth: true, disabledCommands: ['STARTTLS'],
    onAuth(a, s, cb) { a.username === 'me@x.in' && a.password === 'app-pass' ? cb(null, { user: 1 }) : cb(new Error('Invalid login')); },
    onData(stream, s, cb) { let b = ''; stream.on('data', (d) => (b += d)); stream.on('end', () => { got.push({ from: s.envelope.mailFrom.address, to: s.envelope.rcptTo.map((r) => r.address), body: b }); cb(); }); } });
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r)); const sp = smtp.server.address().port;
  const api = []; let apiStatus = 201;
  const http_ = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { api.push({ url: req.url, h: req.headers, body: b ? JSON.parse(b) : null });
    res.statusCode = req.url.includes('/account') ? (apiStatus === 401 ? 401 : 200) : apiStatus; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(apiStatus === 401 ? { message: 'Key not found' } : { messageId: '<abc@brevo>', id: 'res_1' })); }); });
  await new Promise((r) => http_.listen(0, '127.0.0.1', r)); const hp = http_.address().port;

  // none → dev mode, no throw
  reset(); quiet(); let r = await mail.sendPasswordResetEmail('a@b.in', 'https://x/reset?token=1'); loud();
  ok('no provider → dev mode (link printed), not a crash', r.devMode === true && r.delivered === false);
  ok('verify says not configured', (await mail.verifyMail()).ok === false);

  // SMTP success through a real SMTP conversation
  reset(); Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sp), SMTP_SECURE: 'false', SMTP_USER: 'me@x.in', SMTP_PASS: 'app-pass', SMTP_FROM: 'RD-SSAAT <me@x.in>' });
  ok('provider auto-detected as smtp', mail.configSummary().provider === 'smtp' && mail.configSummary().smtp.passwordSet === true && !JSON.stringify(mail.configSummary()).includes('app-pass'));
  ok('verify() authenticates', (await mail.verifyMail()).ok === true);
  quiet(); r = await mail.sendPasswordResetEmail('emp@gov.in', 'https://app/reset-password?token=abc&id=E1'); loud();
  ok('SMTP: delivered flag + message actually reached the server', r.delivered === true && got.length === 1 && got[0].to[0] === 'emp@gov.in' && got[0].from === 'me@x.in' && got[0].body.replace(/=\r\n/g, '').replace(/=3D/g, '=').includes('token=abc&id=E1'), got.length);
  // wrong password
  process.env.SMTP_PASS = 'nope'; quiet(); let e; try { await mail.sendPasswordResetEmail('emp@gov.in', 'x'); } catch (x) { e = x; } loud();
  const ex = mail.explainMailError(e); ok('bad password → EAUTH with App-Password hint', e && ex.code === 'EAUTH' && /App Password/.test(ex.hint), ex);
  ok('verify() reports the same problem', (await mail.verifyMail()).code === 'EAUTH');
  // TLS mismatch: secure=true against a plain server
  process.env.SMTP_PASS = 'app-pass'; process.env.SMTP_SECURE = 'true'; e = null; quiet(); try { await mail.sendPasswordResetEmail('emp@gov.in', 'x'); } catch (x) { e = x; } loud();
  ok('secure=true on a plain port → clear TLS-mismatch hint', e && /SMTP_SECURE/.test(mail.explainMailError(e).hint || ''), e && mail.explainMailError(e));
  // closed port, local → connect error; on Render the hint names the free-plan block
  process.env.SMTP_SECURE = 'false'; process.env.SMTP_PORT = '587'; process.env.SMTP_HOST = '127.0.0.1'; e = null; quiet(); try { await mail.sendPasswordResetEmail('emp@gov.in', 'x'); } catch (x) { e = x; } loud();
  ok('unreachable SMTP port → connection error explained', e && /Could not connect/.test(mail.explainMailError(e).hint || ''), e && mail.explainMailError(e));
  process.env.RENDER = 'true'; ok('on Render + port 587 → hint names the FREE-plan SMTP block and the Brevo fix', /FREE web services block outbound SMTP/.test(mail.explainMailError(e).hint) && /EMAIL_PROVIDER=brevo/.test(mail.explainMailError(e).hint));
  ok('configSummary warns about Render + SMTP', mail.configSummary().renderSmtpWarning === true); delete process.env.RENDER;

  // Brevo HTTP API (request shape + errors)
  reset(); Object.assign(process.env, { EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'k-123', BREVO_API_URL: `http://127.0.0.1:${hp}/v3/smtp/email`, SMTP_FROM: 'RD-SSAAT <sender@gmail.com>' });
  quiet(); r = await mail.sendWelcomeEmail('new@gov.in', { name: 'Ravi', employeeId: 'E9', link: 'https://app/reset-password?token=zz&id=E9' }); loud();
  const call = api[api.length - 1];
  ok('Brevo: delivered, api-key header, sender/to/subject/html in the payload', r.delivered && r.provider === 'brevo' && call.h['api-key'] === 'k-123' && call.body.sender.email === 'sender@gmail.com' && call.body.sender.name === 'RD-SSAAT'
    && call.body.to[0].email === 'new@gov.in' && /set your password/i.test(call.body.subject) && call.body.htmlContent.includes('token=zz') && call.body.textContent.includes('token=zz'), call);
  ok('Brevo verify() hits /account with the key', (await mail.verifyMail()).ok === true && api[api.length - 1].url.endsWith('/v3/account'));
  apiStatus = 401; e = null; quiet(); try { await mail.sendPasswordResetEmail('a@b.in', 'x'); } catch (x) { e = x; } loud();
  ok('Brevo 401 → API-key / verified-sender hint', e && e.status === 401 && /API key/.test(mail.explainMailError(e).hint), e && mail.explainMailError(e));
  apiStatus = 201;
  // Resend
  reset(); Object.assign(process.env, { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_1', RESEND_API_URL: `http://127.0.0.1:${hp}/emails`, SMTP_FROM: 'RD-SSAAT <noreply@mydomain.in>' });
  quiet(); r = await mail.sendPasswordResetEmail('a@b.in', 'https://l'); loud(); const rc = api[api.length - 1];
  ok('Resend: bearer auth and from/to/html payload', r.delivered && rc.h.authorization === 'Bearer re_1' && rc.body.from === 'RD-SSAAT <noreply@mydomain.in>' && rc.body.to[0] === 'a@b.in' && rc.body.html.includes('https://l'), rc);
  ok('API providers never leak the key in config summary', !JSON.stringify(mail.configSummary()).includes('re_1'));
  smtp.close(); http_.close();
  console.log(`\n${pass} passed, ${fail} failed`); if (bad.length) console.log('FAILURES:\n - ' + bad.join('\n - '));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
