/* Doodle Weekend registration + UPI payment worker.
 *
 * Static pages are served from the assets folder. Only /api/* reaches this code.
 *
 *   POST /api/register  form details -> emails Rashmi (new registration) and the parent
 *                       (how to pay), returns the UPI pay details for the page.
 *   GET  /api/pay       ?t=<pay token> -> UPI pay details again (link in the parent's email).
 *   POST /api/paid      {t, utr} -> emails Rashmi the payment reference with a confirm button.
 *   GET  /api/confirm   ?t=<confirm token> -> page for Rashmi with a "Confirm seat" button.
 *   POST /api/confirm   -> emails the parent "seat confirmed".
 *   GET  /api/status    -> {ready} (true once the Resend key and UPI ID are set).
 *
 * Nothing is stored. Each registration travels inside signed tokens, so only links that
 * this worker made can confirm a seat. Tokens are signed with SIGNING_SECRET if it is set,
 * otherwise with a key derived from RESEND_API_KEY.
 *
 * Settings (wrangler.jsonc "vars"): UPI_ID, UPI_NAME, FEE, ADMIN_EMAIL, FROM_EMAIL,
 * REPLY_TO, SITE_URL, TEAMS_LINK. Secret (Cloudflare dashboard): RESEND_API_KEY.
 */
import qrcode from './qrcode.mjs';

const PAY_TTL = 45 * 86400e3;      // pay links in the parent's email work for 45 days
const CONFIRM_TTL = 90 * 86400e3;  // Rashmi's confirm links work for 90 days

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      const r = url.pathname.replace(/\/+$/, '');
      if (r === '/api/status' && request.method === 'GET') return json({ ready: isReady(env) });
      if (r === '/api/register' && request.method === 'POST') return await register(request, env);
      if (r === '/api/pay' && request.method === 'GET') return await payInfo(url, env);
      if (r === '/api/paid' && request.method === 'POST') return await paid(request, env);
      if (r === '/api/confirm' && request.method === 'GET') return await confirmPage(url, env);
      if (r === '/api/confirm' && request.method === 'POST') return await confirmSeat(request, env);
      return json({ ok: false, error: 'not_found' }, 404);
    } catch (err) {
      console.error('worker error', err && err.stack || err);
      return json({ ok: false, error: 'server_error' }, 500);
    }
  }
};

/* ---------- settings ---------- */
function cfg(env) {
  const site = (env.SITE_URL || 'https://doodleweekend.com').replace(/\/+$/, '');
  return {
    upiId: (env.UPI_ID || '').trim(),
    upiName: (env.UPI_NAME || 'Doodle Weekend').trim(),
    fee: String(env.FEE || '499').trim(),
    admin: (env.ADMIN_EMAIL || 'Doodleweekend@gmail.com').trim(),
    from: (env.FROM_EMAIL || 'Doodle Weekend <hello@doodleweekend.com>').trim(),
    replyTo: (env.REPLY_TO || env.ADMIN_EMAIL || 'Doodleweekend@gmail.com').trim(),
    teams: (env.TEAMS_LINK || '').trim(),
    site
  };
}
function isReady(env) {
  const c = cfg(env);
  return !!(env.RESEND_API_KEY && /^[\w.\-]{2,}@[a-zA-Z][\w\-]{1,}$/.test(c.upiId));
}

/* ---------- endpoints ---------- */
async function register(request, env) {
  if (!isReady(env)) return json({ ok: false, error: 'not_ready' }, 503);
  if (await limited(env, request, 'reg')) return json({ ok: false, error: 'too_many' }, 429);
  const b = await body(request);
  if (!b) return json({ ok: false, error: 'bad_request' }, 400);
  // spam trap: hidden field filled, or the form sent in under 3 seconds
  if (b.hp || (typeof b.ms === 'number' && b.ms < 3000)) return json({ ok: false, error: 'bad_request' }, 400);

  const r = {
    n: clean(b.parent, 80),
    e: clean(b.email, 120).toLowerCase(),
    a: clean(b.age, 3),
    w: clean(b.weekend, 80),
    m: clean(b.message, 500)
  };
  if (!r.n || !validEmail(r.e) || !/^(6|7|8|9|10)$/.test(r.a) || !r.w || b.consent !== true) {
    return json({ ok: false, error: 'invalid' }, 400);
  }
  r.id = newId();
  r.t = Date.now();

  const c = cfg(env);
  const payToken = await sign(env, { ...r, p: 'pay' });
  const confirmToken = await sign(env, { ...r, p: 'confirm' });
  const payUrl = c.site + '/#pay=' + payToken;
  const confirmUrl = c.site + '/api/confirm?t=' + confirmToken;

  // Rashmi must never miss a registration: if this email fails, the page falls back to FormSubmit.
  const adminSent = await sendEmail(env, {
    to: c.admin,
    replyTo: r.e,
    subject: `New registration ${r.id}: ${r.n} (age ${r.a}), ${r.w}`,
    html: adminNewHtml(r, c, confirmUrl),
    text: adminNewText(r, c, confirmUrl),
    key: 'reg-admin-' + r.id
  });
  if (!adminSent) return json({ ok: false, error: 'email_failed' }, 502);

  const unsure = isUnsure(r);
  const parentSent = await sendEmail(env, unsure ? {
    to: r.e,
    replyTo: c.replyTo,
    subject: `Doodle Weekend: registration ${r.id} received`,
    html: parentUnsureHtml(r, c),
    text: parentUnsureText(r, c),
    key: 'reg-parent-' + r.id
  } : {
    to: r.e,
    replyTo: c.replyTo,
    subject: `Doodle Weekend: registration ${r.id} received, pay ₹${c.fee} to hold your seat`,
    html: parentNewHtml(r, c, payUrl),
    text: parentNewText(r, c, payUrl),
    key: 'reg-parent-' + r.id
  });

  if (unsure) return json({ ok: true, id: r.id, unsure: true, parentEmail: parentSent });
  return json({ ok: true, id: r.id, token: payToken, parentEmail: parentSent, pay: payDetails(r, c) });
}

async function payInfo(url, env) {
  if (!isReady(env)) return json({ ok: false, error: 'not_ready' }, 503);
  const r = await verify(env, url.searchParams.get('t') || '', 'pay', PAY_TTL);
  if (!r) return json({ ok: false, error: 'bad_link' }, 400);
  const c = cfg(env);
  return json({ ok: true, id: r.id, name: firstName(r.n), weekend: r.w, pay: payDetails(r, c) });
}

async function paid(request, env) {
  if (!isReady(env)) return json({ ok: false, error: 'not_ready' }, 503);
  if (await limited(env, request, 'paid')) return json({ ok: false, error: 'too_many' }, 429);
  const b = await body(request);
  if (!b) return json({ ok: false, error: 'bad_request' }, 400);
  const r = await verify(env, String(b.t || ''), 'pay', PAY_TTL);
  if (!r) return json({ ok: false, error: 'bad_link' }, 400);
  const utr = String(b.utr || '').replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z0-9]{6,35}$/.test(utr)) return json({ ok: false, error: 'invalid_utr' }, 400);

  const c = cfg(env);
  const confirmToken = await sign(env, { ...r, u: utr, pt: Date.now(), p: 'confirm' });
  const confirmUrl = c.site + '/api/confirm?t=' + confirmToken;
  const ok = await sendEmail(env, {
    to: c.admin,
    replyTo: r.e,
    subject: `Payment reference for ${r.id}: ${r.n}, UPI ref ${utr}`,
    html: adminPaidHtml(r, c, utr, confirmUrl),
    text: adminPaidText(r, c, utr, confirmUrl),
    key: 'paid-admin-' + r.id + '-' + utr
  });
  if (!ok) return json({ ok: false, error: 'email_failed' }, 502);
  return json({ ok: true, id: r.id });
}

async function confirmPage(url, env) {
  const t = url.searchParams.get('t') || '';
  const r = await verify(env, t, 'confirm', CONFIRM_TTL);
  if (!r) return page('Link not valid', '<p>This confirm link is not valid or has expired. Please check the registration email again.</p>', 400);
  const done = await wasConfirmed(r);
  const c = cfg(env);
  const rows = detailRows(r, c, r.u);
  const btn = `<form method="post" action="/api/confirm"><input type="hidden" name="t" value="${esc(t)}">
<button class="btn" type="submit">${done ? 'Send the confirmation again' : 'Confirm seat and email the parent'}</button></form>`;
  const note = done
    ? `<p class="warn">This seat was already confirmed on ${esc(fmtIST(done))}. The parent has been emailed.</p>`
    : (r.u ? `<p>Check that ₹${esc(c.fee)} with UPI reference <b>${esc(r.u)}</b> has reached your UPI account, then press the button.</p>`
           : `<p>The parent hasn't sent a UPI reference yet. Press the button only once ₹${esc(c.fee)} from them has reached your UPI account (look for <b>${esc(r.id)}</b> in the payment note).</p>`);
  return page('Confirm seat ' + r.id, `${note}<table>${rows}</table>${btn}
<p class="small">Pressing the button sends ${esc(r.e)} a “seat confirmed” email from Doodle Weekend.</p>`);
}

async function confirmSeat(request, env) {
  if (!isReady(env)) return page('Not ready', '<p>Email sending is not set up yet.</p>', 503);
  const form = await request.formData().catch(() => null);
  const t = form ? String(form.get('t') || '') : '';
  const r = await verify(env, t, 'confirm', CONFIRM_TTL);
  if (!r) return page('Link not valid', '<p>This confirm link is not valid or has expired.</p>', 400);
  const c = cfg(env);
  const ok = await sendEmail(env, {
    to: r.e,
    replyTo: c.replyTo,
    subject: isUnsure(r) ? 'Seat confirmed for Doodle Weekend' : `Seat confirmed for Doodle Weekend, ${r.w}`,
    html: parentConfirmedHtml(r, c),
    text: parentConfirmedText(r, c),
    key: 'confirm-parent-' + r.id + '-' + Math.floor(Date.now() / 60000)
  });
  if (!ok) return page('Not sent', '<p>The confirmation email could not be sent just now. Please go back and try again in a minute.</p>', 502);
  await markConfirmed(r);
  return page('Seat confirmed', `<p class="okmsg">Done. The seat for ${esc(r.id)} (${esc(r.n)}, ${esc(r.w)}) is confirmed and ${esc(r.e)} has been emailed.</p><table>${detailRows(r, c, r.u)}</table>`);
}

/* ---------- payment details ---------- */
function payDetails(r, c) {
  const note = 'Doodle Weekend ' + r.id;
  const q = 'pa=' + encodeURIComponent(c.upiId) + '&pn=' + encodeURIComponent(c.upiName) +
    '&am=' + encodeURIComponent(Number(c.fee).toFixed(2)) + '&cu=INR&tn=' + encodeURIComponent(note);
  const link = 'upi://pay?' + q;
  return {
    upiId: c.upiId, name: c.upiName, amount: c.fee, note, link,
    apps: { gpay: 'gpay://upi/pay?' + q, phonepe: 'phonepe://pay?' + q, paytm: 'paytmmp://pay?' + q },
    qrSvg: qrSvg(link)
  };
}
function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 3, scalable: true, alt: 'UPI QR code to pay Doodle Weekend' });
}

/* ---------- emails ---------- */
async function sendEmail(env, { to, replyTo, subject, html, text, key }) {
  const c = cfg(env);
  const api = env.RESEND_API_URL || 'https://api.resend.com/emails';
  try {
    const res = await fetch(api, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + env.RESEND_API_KEY,
        'Content-Type': 'application/json',
        'Idempotency-Key': key
      },
      body: JSON.stringify({ from: c.from, to: [to], reply_to: replyTo, subject, html, text })
    });
    if (!res.ok) console.error('resend', res.status, (await res.text()).slice(0, 300));
    return res.ok;
  } catch (err) {
    console.error('resend fetch', err && err.message);
    return false;
  }
}

const CLASS_TIMES = 'Friday 6:00–7:30 pm, Saturday 11:00 am–12:30 pm and Sunday 11:00 am–12:30 pm (IST)';
const MATERIALS = 'plain paper, pencil, eraser, crayons or sketch pens, scrap paper, glue stick, and a clean small cardboard box with the top already cut open';

function shell(inner) {
  return `<div style="background:#fff9ed;padding:24px 12px;font-family:'Segoe UI',Arial,sans-serif;color:#202447">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border:2px solid #202447;border-radius:18px;padding:24px">
<p style="margin:0 0 14px;font-family:'Trebuchet MS',Arial,sans-serif;font-weight:900;font-size:20px">Doodle Weekend</p>
${inner}
<p style="margin:22px 0 0;font-size:13px;color:#555">Doodle Weekend · Live online art &amp; craft classes for kids 6–10 on Microsoft Teams · <a href="https://doodleweekend.com" style="color:#202447">doodleweekend.com</a></p>
</div></div>`;
}
const P = 'style="margin:0 0 12px;font-size:15.5px;line-height:1.55"';
function button(href, label) {
  return `<p style="margin:16px 0"><a href="${esc(href)}" style="display:inline-block;background:#252653;color:#ffffff;text-decoration:none;font-family:'Trebuchet MS',Arial,sans-serif;font-weight:900;padding:12px 20px;border-radius:30px">${esc(label)}</a></p>`;
}
function detailRows(r, c, utr) {
  const rows = [
    ['Registration', r.id],
    ['Parent', r.n],
    ['Email', r.e],
    ['Child’s age', r.a],
    ['Weekend', r.w],
    ['Message', r.m || '—'],
    ['Fee', '₹' + c.fee],
    ['Sent', fmtIST(r.t)]
  ];
  if (utr) rows.push(['UPI reference', utr]);
  return rows.map(([k, v]) => `<tr><td style="padding:5px 12px 5px 0;font-weight:700;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:5px 0">${esc(v)}</td></tr>`).join('');
}
function table(rows) { return `<table style="border-collapse:collapse;font-size:15px;margin:8px 0 14px">${rows}</table>`; }

function adminNewHtml(r, c, confirmUrl) {
  return shell(`<p ${P}><b>New registration ${esc(r.id)}.</b> ${isUnsure(r) ? "Payment is pending. The parent hasn't picked a weekend yet, so please reply to help them choose. They were sent the UPI details." : 'Payment is pending. The parent was shown the UPI QR code and asked to send the payment reference.'}</p>
${table(detailRows(r, c))}
<p ${P}>When ₹${esc(c.fee)} from this parent reaches your UPI account (the payment note should say <b>Doodle Weekend ${esc(r.id)}</b>), confirm the seat. You'll get a second email if they send their UPI reference number.</p>
${button(confirmUrl, 'Confirm seat ' + r.id)}
<p style="margin:0;font-size:13px">Reply to this email to write to the parent.</p>`);
}
function adminNewText(r, c, confirmUrl) {
  return `New registration ${r.id} (payment pending)

Parent: ${r.n}
Email: ${r.e}
Child's age: ${r.a}
Weekend: ${r.w}
Message: ${r.m || '-'}
Fee: Rs ${c.fee}

When Rs ${c.fee} from this parent reaches your UPI account (note: Doodle Weekend ${r.id}), confirm the seat here:
${confirmUrl}
`;
}
function adminPaidHtml(r, c, utr, confirmUrl) {
  return shell(`<p ${P}><b>${esc(r.n)} says they've paid for ${esc(r.id)}.</b> UPI reference: <b>${esc(utr)}</b></p>
${table(detailRows(r, c, utr))}
<p ${P}>Check that ₹${esc(c.fee)} with this reference has reached your UPI account, then confirm the seat. The parent gets a “seat confirmed” email.</p>
${button(confirmUrl, 'Confirm seat ' + r.id)}`);
}
function adminPaidText(r, c, utr, confirmUrl) {
  return `${r.n} says they've paid for ${r.id}. UPI reference: ${utr}

Weekend: ${r.w}
Email: ${r.e}
Child's age: ${r.a}

Check that Rs ${c.fee} with this reference reached your UPI account, then confirm the seat:
${confirmUrl}
`;
}
function parentNewHtml(r, c, payUrl) {
  return shell(`<p ${P}>Hi ${esc(firstName(r.n))},</p>
<p ${P}>Thank you for registering for Doodle Weekend. Your registration number is <b>${esc(r.id)}</b>.</p>
${table(detailRows(r, c).replace(/<tr><td[^>]*>Sent<\/td>.*?<\/tr>/, ''))}
<p ${P}><b>To hold your seat, pay ₹${esc(c.fee)} by UPI</b> to <b>${esc(c.upiId)}</b> (${esc(c.upiName)}), with “Doodle Weekend ${esc(r.id)}” in the payment note. Then send us the UPI reference number from your payment app. If you've already done this on the website, there's nothing more to do.</p>
${button(payUrl, 'Pay or send the UPI reference')}
<p ${P}>Your seat is confirmed once Rashmi sees your payment, and we'll email you when it is.</p>
<p ${P}><b>Class times:</b> ${CLASS_TIMES}. One weekend pack covers all three live sessions on Microsoft Teams.</p>
<p ${P}><b>Keep ready at home:</b> a device with Microsoft Teams, a clear table and ${MATERIALS}. Before Friday we'll email the Teams joining details, the exact projects for the weekend and the materials list.</p>
<p ${P}>Questions? Just reply to this email.</p>
<p ${P}>Rashmi<br>Doodle Weekend</p>`);
}
function parentNewText(r, c, payUrl) {
  return `Hi ${firstName(r.n)},

Thank you for registering for Doodle Weekend. Your registration number is ${r.id}.

Weekend: ${r.w}
Child's age: ${r.a}
Fee: Rs ${c.fee}

To hold your seat, pay Rs ${c.fee} by UPI to ${c.upiId} (${c.upiName}), with "Doodle Weekend ${r.id}" in the payment note. Then send us the UPI reference number from your payment app here:
${payUrl}
If you've already done this on the website, there's nothing more to do.

Your seat is confirmed once Rashmi sees your payment, and we'll email you when it is.

Class times: ${CLASS_TIMES}. One weekend pack covers all three live sessions on Microsoft Teams.

Keep ready at home: a device with Microsoft Teams, a clear table and ${MATERIALS}. Before Friday we'll email the Teams joining details, the exact projects for the weekend and the materials list.

Questions? Just reply to this email.

Rashmi
Doodle Weekend
`;
}
function isUnsure(r) { return /^not sure/i.test(r.w || ''); }
function parentUnsureHtml(r, c) {
  return shell(`<p ${P}>Hi ${esc(firstName(r.n))},</p>
<p ${P}>Thank you for registering for Doodle Weekend. Your registration number is <b>${esc(r.id)}</b>.</p>
<p ${P}>You haven't picked a weekend yet, so Rashmi will reply to help you choose one. Once you've chosen, the fee is ₹${esc(c.fee)} by UPI to <b>${esc(c.upiId)}</b> (${esc(c.upiName)}), with “Doodle Weekend ${esc(r.id)}” in the payment note. Your seat is confirmed once Rashmi sees your payment.</p>
<p ${P}><b>Class times:</b> ${CLASS_TIMES}. One weekend pack covers all three live sessions on Microsoft Teams.</p>
<p ${P}>Questions? Just reply to this email.</p>
<p ${P}>Rashmi<br>Doodle Weekend</p>`);
}
function parentUnsureText(r, c) {
  return `Hi ${firstName(r.n)},

Thank you for registering for Doodle Weekend. Your registration number is ${r.id}.

You haven't picked a weekend yet, so Rashmi will reply to help you choose one. Once you've chosen, the fee is Rs ${c.fee} by UPI to ${c.upiId} (${c.upiName}), with "Doodle Weekend ${r.id}" in the payment note. Your seat is confirmed once Rashmi sees your payment.

Class times: ${CLASS_TIMES}. One weekend pack covers all three live sessions on Microsoft Teams.

Questions? Just reply to this email.

Rashmi
Doodle Weekend
`;
}
function parentConfirmedHtml(r, c) {
  const teams = c.teams
    ? `<p ${P}><b>Microsoft Teams link:</b> <a href="${esc(c.teams)}" style="color:#202447">${esc(c.teams)}</a></p>`
    : `<p ${P}>Before Friday we'll email your Microsoft Teams joining details, the exact projects for the weekend and the materials list.</p>`;
  return shell(`<p ${P}>Hi ${esc(firstName(r.n))},</p>
<p ${P}><b>Your seat is confirmed</b> for Doodle Weekend${isUnsure(r) ? '' : ', ' + esc(r.w)}. We've received your payment of ₹${esc(c.fee)}${r.u ? ' (UPI reference ' + esc(r.u) + ')' : ''}. Registration number: <b>${esc(r.id)}</b>.</p>
<p ${P}><b>Class times:</b> ${CLASS_TIMES}.</p>
${teams}
<p ${P}><b>Keep ready at home:</b> a device with Microsoft Teams, a clear table and ${MATERIALS}. A grown-up should handle cutting and stay nearby.</p>
<p ${P}>See you on Friday!</p>
<p ${P}>Rashmi<br>Doodle Weekend</p>`);
}
function parentConfirmedText(r, c) {
  return `Hi ${firstName(r.n)},

Your seat is confirmed for Doodle Weekend${isUnsure(r) ? '' : ', ' + r.w}. We've received your payment of Rs ${c.fee}${r.u ? ' (UPI reference ' + r.u + ')' : ''}. Registration number: ${r.id}.

Class times: ${CLASS_TIMES}.
${c.teams ? 'Microsoft Teams link: ' + c.teams : "Before Friday we'll email your Microsoft Teams joining details, the exact projects for the weekend and the materials list."}

Keep ready at home: a device with Microsoft Teams, a clear table and ${MATERIALS}. A grown-up should handle cutting and stay nearby.

See you on Friday!

Rashmi
Doodle Weekend
`;
}

/* ---------- Rashmi's confirm page ---------- */
function page(title, inner, status = 200) {
  const html = `<!doctype html><html lang="en-IN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} | Doodle Weekend</title>
<style>body{margin:0;background:#fff9ed;color:#202447;font:16px/1.55 "Segoe UI",system-ui,sans-serif}
main{max-width:620px;margin:30px auto;padding:0 16px}.card{background:#fff;border:2px solid #202447;border-radius:20px;box-shadow:0 4px 0 #202447;padding:22px}
h1{font-family:"Trebuchet MS",sans-serif;font-weight:900;font-size:24px;margin:0 0 12px}
.btn{background:#252653;color:#fff;border:2px solid #202447;border-radius:30px;padding:12px 20px;font:900 16px "Trebuchet MS",sans-serif;cursor:pointer}
table{border-collapse:collapse;margin:10px 0 16px}.warn{background:#fff3d0;border:1.5px solid #202447;border-radius:12px;padding:10px 12px}
.okmsg{background:#d8eee4;border:1.5px solid #202447;border-radius:12px;padding:10px 12px;font-weight:700}.small{font-size:13.5px}</style></head>
<body><main><div class="card"><h1>${esc(title)}</h1>${inner}</div></main>
<script>document.querySelectorAll('form').forEach(f=>f.addEventListener('submit',()=>{const b=f.querySelector('button');b.disabled=true;b.textContent='Sending…'}))</script></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' } });
}

/* Soft "already confirmed" marker in Cloudflare's edge cache (per data centre, best effort). */
function markerKey(r) { return new Request('https://doodleweekend.com/__confirmed/' + r.id); }
async function wasConfirmed(r) {
  try {
    const hit = await caches.default.match(markerKey(r));
    return hit ? Number(await hit.text()) : 0;
  } catch { return 0; }
}
async function markConfirmed(r) {
  try {
    await caches.default.put(markerKey(r), new Response(String(Date.now()), { headers: { 'Cache-Control': 'max-age=7776000' } }));
  } catch { /* best effort */ }
}

/* ---------- signing ---------- */
const enc = new TextEncoder();
async function hmacKey(env) {
  const secret = env.SIGNING_SECRET || env.RESEND_API_KEY || '';
  if (!secret) throw new Error('no signing secret');
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', base, enc.encode('doodleweekend-token-v1'));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function sign(env, payload) {
  const data = b64u(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(data));
  return data + '.' + b64u(new Uint8Array(sig));
}
async function verify(env, token, purpose, ttl) {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token || '');
  if (!m) return null;
  let ok = false;
  try { ok = await crypto.subtle.verify('HMAC', await hmacKey(env), unb64u(m[2]), enc.encode(m[1])); } catch { return null; }
  if (!ok) return null;
  let p;
  try { p = JSON.parse(new TextDecoder().decode(unb64u(m[1]))); } catch { return null; }
  if (!p || p.p !== purpose || typeof p.t !== 'number' || Date.now() - p.t > ttl) return null;
  return p;
}
function b64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/* ---------- helpers ---------- */
async function limited(env, request, kind) {
  try {
    if (!env.FORM_LIMIT) return false;
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.FORM_LIMIT.limit({ key: kind + ':' + ip });
    return !success;
  } catch { return false; }
}
async function body(request) {
  if (!(request.headers.get('Content-Type') || '').includes('application/json')) return null;
  try { const b = await request.json(); return b && typeof b === 'object' ? b : null; } catch { return null; }
}
function clean(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max); }
function validEmail(e) { return e.length <= 120 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i.test(e); }
function newId() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const b = crypto.getRandomValues(new Uint8Array(6));
  let s = 'DW-';
  for (const x of b) s += abc[x % abc.length];
  return s;
}
function firstName(n) { return (n || '').split(/\s+/)[0] || 'there'; }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
function fmtIST(ms) {
  try {
    return new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' IST';
  } catch { return new Date(ms).toISOString(); }
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
