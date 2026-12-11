// mailer.js — outbound email (flat structure)
//
// Providers (EMAIL_PROVIDER, or auto-detected):
//   smtp   — nodemailer over SMTP (SMTP_HOST/PORT/SECURE/USER/PASS).  NOTE: Render FREE web services block
//            outbound SMTP ports 25/465/587; SMTP needs a paid Render instance (465/587 allowed there).
//   brevo  — Brevo HTTP API (BREVO_API_KEY)   — HTTPS/443, works on ANY Render plan, no domain needed
//            (verify one sender address in Brevo).
//   resend — Resend HTTP API (RESEND_API_KEY) — HTTPS/443, needs a verified domain to mail other people.
//   none   — nothing configured: the email (with its link) is printed to the server log (dev mode).
//
// From address for every provider: SMTP_FROM, e.g.  RD-SSAAT <you@gmail.com>  (must be an address your
// provider lets you send as — for Gmail SMTP it must be the Gmail account itself).
//
// Every send logs one line:  [mail] <label> → a***@x.com delivered via brevo   /   FAILED via smtp: <code> — <hint>
const nodemailer = require('nodemailer');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const maskEmail = (e) => String(e || '').replace(/^(.).*(@.*)$/, '$1***$2');

// Read config on every call (cheap) so env changes / tests take effect without reloading the module.
function config() {
  const e = process.env;
  let provider = String(e.EMAIL_PROVIDER || '').toLowerCase();
  if (!['smtp', 'brevo', 'resend'].includes(provider)) {
    provider = e.SMTP_HOST ? 'smtp' : e.BREVO_API_KEY ? 'brevo' : e.RESEND_API_KEY ? 'resend' : 'none';
  }
  return {
    provider,
    smtp: { host: e.SMTP_HOST, port: Number(e.SMTP_PORT) || 587, secure: e.SMTP_SECURE === 'true', user: e.SMTP_USER, pass: e.SMTP_PASS },
    from: e.SMTP_FROM || 'RD-SSAAT <no-reply@rdssaat.local>',
    brevoKey: e.BREVO_API_KEY, resendKey: e.RESEND_API_KEY,
    brevoUrl: e.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email',
    resendUrl: e.RESEND_API_URL || 'https://api.resend.com/emails',
  };
}

let cached = { key: null, transporter: null };
function smtpTransport(c) {
  const key = JSON.stringify(c.smtp);
  if (cached.key !== key) {
    cached = { key, transporter: nodemailer.createTransport({
      host: c.smtp.host, port: c.smtp.port, secure: c.smtp.secure,
      auth: c.smtp.user ? { user: c.smtp.user, pass: c.smtp.pass } : undefined,
      // Fail fast instead of hanging a request when the SMTP host is unreachable / blocked
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
    }) };
  }
  return cached.transporter;
}

// "Name <a@b.com>" → { name, email }
function parseFrom(from) {
  const m = String(from).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].trim() || undefined, email: m[2].trim() } : { email: String(from).trim() };
}

// Turn a low-level failure into a human explanation (used in logs AND the admin "Email Test" screen).
function explainMailError(err, c = config()) {
  const code = err.code || (err.status ? 'HTTP_' + err.status : 'ERROR');
  const msg = String(err.message || err);
  const onRender = !!process.env.RENDER;
  const base = { code, message: msg };
  if (c.provider === 'brevo' || c.provider === 'resend') {
    const name = c.provider === 'brevo' ? 'Brevo' : 'Resend';
    if (err.status === 401 || err.status === 403) return { ...base, hint: `${name} rejected the API key (or the sender is not verified). Check the ${c.provider.toUpperCase()}_API_KEY value and that your sender address/domain is verified in ${name}.` };
    if (err.status === 400 || err.status === 422) return { ...base, hint: `${name} rejected the message: ${err.responseBody || msg}. Usually the SMTP_FROM sender is not verified in ${name}.` };
    if (/fetch failed|ENOTFOUND|ETIMEDOUT|aborted|timeout/i.test(msg + code)) return { ...base, hint: `Could not reach ${name}'s API over HTTPS. Check the server's internet access.` };
    return { ...base, hint: err.responseBody || undefined };
  }
  const port = c.smtp.port;
  if (/EAUTH/.test(code) || /Invalid login|authentication failed|535/i.test(msg))
    return { ...base, hint: 'SMTP login rejected. Check SMTP_USER (full email) and SMTP_PASS. For Gmail you must use a 16-character App Password (needs 2-step verification), typed without spaces.' };
  if (/wrong version number|ssl routines|packet length too long/i.test(msg) || (code === 'ESOCKET' && /SSL|TLS/i.test(msg)))
    return { ...base, hint: `TLS mode mismatch. Port 465 needs SMTP_SECURE=true; port 587 needs SMTP_SECURE=false (it upgrades with STARTTLS). You have port ${port} and SMTP_SECURE=${c.smtp.secure}.` };
  if (code === 'ENOTFOUND' || code === 'EDNS')
    return { ...base, hint: `The host "${c.smtp.host}" was not found. Check SMTP_HOST for typos.` };
  if (['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET'].includes(code) || /timeout|Greeting never received|network is unreachable/i.test(msg)) {
    const render = onRender && [25, 465, 587].includes(port)
      ? ` You are on Render: FREE web services block outbound SMTP on ports 25/465/587 (since 26 Sep 2025). Fix: upgrade the service to a paid instance (465/587 then work; 25 never does), OR switch to an HTTP email API that works on any plan — set EMAIL_PROVIDER=brevo with BREVO_API_KEY (see GEO-DEPLOY / EMAIL notes).`
      : ` Check SMTP_HOST/SMTP_PORT and that the server may connect out to that port.`;
    return { ...base, hint: `Could not connect to ${c.smtp.host}:${port}.${render}` };
  }
  if (code === 'EENVELOPE' || /sender|from address|not authori[sz]ed|550|553|554/i.test(msg))
    return { ...base, hint: 'The mail server refused the sender/recipient. Set SMTP_FROM to the same address you log in with (Gmail only sends as the authenticated account).' };
  return { ...base, hint: undefined };
}

async function httpJson(url, headers, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  if (!res.ok) { const e = new Error(`HTTP ${res.status} from email API`); e.status = res.status; e.responseBody = text.slice(0, 300); throw e; }
  try { return JSON.parse(text); } catch (_) { return {}; }
}

async function send(c, { to, subject, text, html }) {
  if (c.provider === 'smtp') {
    const info = await smtpTransport(c).sendMail({ from: c.from, to, subject, text, html });
    return { id: info.messageId };
  }
  const from = parseFrom(c.from);
  if (c.provider === 'brevo') {
    if (!c.brevoKey) throw Object.assign(new Error('BREVO_API_KEY is not set'), { status: 401 });
    const r = await httpJson(c.brevoUrl, { 'api-key': c.brevoKey },
      { sender: { name: from.name, email: from.email }, to: [{ email: to }], subject, textContent: text, htmlContent: html });
    return { id: r.messageId };
  }
  if (!c.resendKey) throw Object.assign(new Error('RESEND_API_KEY is not set'), { status: 401 });
  const r = await httpJson(c.resendUrl, { Authorization: `Bearer ${c.resendKey}` }, { from: c.from, to: [to], subject, text, html });
  return { id: r.id };
}

async function deliver({ to, subject, text, html, devLabel, devLink }) {
  const c = config();
  if (c.provider === 'none') {
    // Nothing configured: don't fail silently — print the email so the flow is still testable.
    console.log(`\n📧 [DEV MODE — no email provider configured] ${devLabel}:`);
    console.log('   To:', to);
    console.log('   Link:', devLink);
    console.log('   (Set SMTP_* or BREVO_API_KEY / RESEND_API_KEY to send real email)\n');
    return { delivered: false, devMode: true };
  }
  try {
    const r = await send(c, { to, subject, text, html });
    console.log(`[mail] ${devLabel} → ${maskEmail(to)} delivered via ${c.provider}${r.id ? ' (id ' + r.id + ')' : ''}`);
    return { delivered: true, devMode: false, provider: c.provider, id: r.id };
  } catch (e) {
    const d = explainMailError(e, c);
    console.error(`[mail] ${devLabel} → ${maskEmail(to)} FAILED via ${c.provider}: ${d.code} — ${d.message}${d.hint ? '\n       HINT: ' + d.hint : ''}`);
    throw e;
  }
}

// ── Diagnostics (used at startup and by the admin "Email Test" screen) ──
function configSummary() {
  const c = config();
  return {
    provider: c.provider,
    from: c.from,
    smtp: c.provider === 'smtp' ? { host: c.smtp.host, port: c.smtp.port, secure: c.smtp.secure, user: c.smtp.user ? maskEmail(c.smtp.user) : null, passwordSet: !!c.smtp.pass } : undefined,
    apiKeySet: c.provider === 'brevo' ? !!c.brevoKey : c.provider === 'resend' ? !!c.resendKey : undefined,
    onRender: !!process.env.RENDER,
    renderSmtpWarning: !!process.env.RENDER && c.provider === 'smtp' && [25, 465, 587].includes(c.smtp.port),
  };
}

// Checks that the provider is reachable/authenticated WITHOUT sending a message.
async function verifyMail() {
  const c = config();
  if (c.provider === 'none') return { ok: false, provider: 'none', message: 'No email provider configured — emails are only printed to the server log.' };
  try {
    if (c.provider === 'smtp') await smtpTransport(c).verify();
    else if (c.provider === 'brevo') {
      if (!c.brevoKey) throw Object.assign(new Error('BREVO_API_KEY is not set'), { status: 401 });
      const res = await fetch(c.brevoUrl.replace(/\/smtp\/email.*$/, '/account'), { headers: { 'api-key': c.brevoKey }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} from Brevo`), { status: res.status });
    } else if (!c.resendKey) throw Object.assign(new Error('RESEND_API_KEY is not set'), { status: 401 });
    return { ok: true, provider: c.provider, message: c.provider === 'smtp' ? 'Connected and authenticated with the SMTP server.' : 'Email API key accepted.' };
  } catch (e) {
    return { ok: false, provider: c.provider, ...explainMailError(e, c) };
  }
}

// Sends a real test message and returns the raw outcome (throws on failure — caller formats it).
async function sendTestEmail(to) {
  const c = config();
  const html = htmlWrap(`<p>This is a test email from the RD-SSAAT server.</p><p>If you can read this, password-reset emails will be delivered.</p><p style="font-size:12px;color:#777">Provider: ${esc(c.provider)}</p>`);
  return deliver({ to, subject: 'RD-SSAAT email test', text: 'This is a test email from the RD-SSAAT server. If you can read this, password-reset emails will be delivered.',
    html, devLabel: 'Test email', devLink: '(test — no link)' });
}

function htmlWrap(bodyHtml) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#222;line-height:1.5">
  <div style="background:#1B5E20;color:#fff;padding:14px 20px;border-radius:10px 10px 0 0;font-weight:700">RD-SSAAT</div>
  <div style="border:1px solid #e5e5e5;border-top:0;padding:20px;border-radius:0 0 10px 10px">${bodyHtml}</div>
</div>`;
}

function button(link, label) {
  return `<p style="margin:22px 0"><a href="${esc(link)}" style="background:#2E7D32;color:#fff;text-decoration:none;padding:12px 22px;border-radius:24px;font-weight:700;display:inline-block">${esc(label)}</a></p>
<p style="font-size:12px;color:#777">If the button doesn't work, copy this link into your browser:<br><span style="word-break:break-all">${esc(link)}</span></p>`;
}

async function sendPasswordResetEmail(toEmail, resetLink, expiresMinutes = 30) {
  const subject = 'Reset your RD-SSAAT password';
  const text = `Hello,

We received a request to reset your RD-SSAAT account password.

Open this link to create a new password:
${resetLink}

This link expires in ${expiresMinutes} minutes and can only be used once.

If you did not request this password reset, you can safely ignore this email.

Regards,
RD-SSAAT`;
  const html = htmlWrap(`<p>Hello,</p>
<p>We received a request to reset your RD-SSAAT account password.</p>
${button(resetLink, 'Create a new password')}
<p style="font-size:13px">This link expires in ${expiresMinutes} minutes and can only be used once. If you did not request this, you can safely ignore this email.</p>`);
  return deliver({ to: toEmail, subject, text, html, devLabel: 'Password reset email', devLink: resetLink });
}

// Sent to staff created through the Excel bulk upload (no password was supplied).
async function sendWelcomeEmail(toEmail, { name, employeeId, link, expiresHours = 72 }) {
  const subject = 'Your RD-SSAAT account is ready — set your password';
  const text = `Hello ${name},

An RD-SSAAT account has been created for you.

Employee ID: ${employeeId}

Open this link to set your password:
${link}

This link expires in ${expiresHours} hours and can only be used once. If it expires, use "Forgot Password" on the login page.

Regards,
RD-SSAAT`;
  const html = htmlWrap(`<p>Hello ${esc(name)},</p>
<p>An RD-SSAAT account has been created for you.</p>
<p><b>Employee ID:</b> ${esc(employeeId)}</p>
${button(link, 'Set your password')}
<p style="font-size:13px">This link expires in ${expiresHours} hours and can only be used once. If it expires, use “Forgot Password” on the login page.</p>`);
  return deliver({ to: toEmail, subject, text, html, devLabel: 'Welcome / set-password email', devLink: link });
}

module.exports = { sendPasswordResetEmail, sendWelcomeEmail, sendTestEmail, verifyMail, configSummary, explainMailError };
