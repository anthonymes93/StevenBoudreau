import emailTemplate from './contact-email-template.js';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const safe = (value, max = 2000) => String(value ?? '').trim().slice(0, max);
const validEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const phoneDigits = (value) => String(value ?? '').replace(/\D/g, '');
const validPhone = (value) => {
  const digits = phoneDigits(value);
  return digits.length >= 7 && digits.length <= 15;
};
const phoneHref = (value) => {
  const digits = phoneDigits(value);
  if (String(value).trim().startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return `+${digits}`;
};
const formatSubmittedAt = () => new Intl.DateTimeFormat('en-CA', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Halifax',
}).format(new Date()) + ' (Atlantic Time)';

function buildActionButtons(email, phone) {
  const cells = [];
  if (email) {
    const subject = encodeURIComponent('Re: Website inquiry');
    cells.push(`<td class="action-cell" style="padding:0 10px 10px 0;"><a class="action-link" href="mailto:${escapeHtml(email)}?subject=${subject}" style="display:inline-block;padding:15px 23px;border-radius:8px;background:#3268e9;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;">Reply by email &rarr;</a></td>`);
  }
  if (phone) {
    cells.push(`<td class="action-cell" style="padding:0 0 10px;"><a class="action-link" href="tel:${escapeHtml(phoneHref(phone))}" style="display:inline-block;padding:15px 23px;border-radius:8px;background:#16845b;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;">Call customer &rarr;</a></td>`);
  }
  return `<table role="presentation" class="action-table" cellpadding="0" cellspacing="0" border="0"><tr class="action-row">${cells.join('')}</tr></table>`;
}

export async function onRequestPost({ request, env }) {
  if (!(request.headers.get('content-type') || '').includes('application/json')) {
    return Response.json({ error: 'Invalid request.' }, { status: 415 });
  }

  let data;
  try { data = await request.json(); }
  catch { return Response.json({ error: 'Invalid submission.' }, { status: 400 }); }

  const name = safe(data.name, 120);
  const email = safe(data.email, 180);
  const phone = safe(data.phone, 70);
  const message = safe(data.message, 4000);

  if (data.website) return Response.json({ success: true });

  if (!name || !message || (!email && !phone) ||
      (email && !validEmail(email)) || (phone && !validPhone(phone))) {
    return Response.json({
      error: 'Please enter your name, a valid email or phone number, and your project details.',
    }, { status: 400 });
  }

  if (!env.RESEND_API_KEY || !env.CONTACT_TO_EMAIL || !env.TURNSTILE_SECRET_KEY) {
    return Response.json({
      error: 'Contact form is not configured yet. Please call or email us directly.',
    }, { status: 503 });
  }

  const turnstileToken = safe(data.turnstileToken, 2048);
  if (!turnstileToken) {
    return Response.json({ error: 'Please complete the spam protection check.' }, { status: 400 });
  }

  try {
    const verificationResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        secret: env.TURNSTILE_SECRET_KEY,
        response: turnstileToken,
        ...(request.headers.get('CF-Connecting-IP')
          ? { remoteip: request.headers.get('CF-Connecting-IP') }
          : {}),
      }),
    });
    const verification = await verificationResponse.json();
    if (!verificationResponse.ok) {
      console.error('Turnstile verification service error', verificationResponse.status);
      return Response.json({ error: 'Spam protection could not be verified. Please try again.' }, { status: 502 });
    }
    if (!verification.success) {
      return Response.json({ error: 'Spam protection check failed. Please try again.' }, { status: 400 });
    }
  } catch (error) {
    console.error('Turnstile verification request failed', error);
    return Response.json({ error: 'Spam protection could not be verified. Please try again.' }, { status: 502 });
  }

  const projectType = safe(data.projectType, 180) || 'General inquiry';
  const details = [
    ['Property type', safe(data.propertyType, 80)],
    ['Project type', safe(data.projectType, 180)],
    ['Project location', safe(data.location, 180)],
    ['Ideal timeline', safe(data.timeline, 100)],
  ].filter(([, value]) => value);

  const fullMessage = [
    ...details.map(([label, value]) => `${label}: ${value}`),
    ...(details.length ? ['', 'Project details:'] : []),
    message,
  ].join('\n');

  const actionsHtml = buildActionButtons(email, phone);
  const replacements = {
    '{{BUSINESS_NAME}}': 'Boudreau Carpentry',
    '{{WEBSITE_NAME}}': 'Boudreau Carpentry website',
    '{{CUSTOMER_NAME}}': escapeHtml(name),
    '{{CUSTOMER_EMAIL}}': escapeHtml(email || 'Not provided'),
    '{{CUSTOMER_PHONE}}': escapeHtml(phone || 'Not provided'),
    '{{SUBJECT}}': escapeHtml(projectType),
    '{{MESSAGE_HTML}}': escapeHtml(fullMessage).replace(/\r?\n/g, '<br>'),
    '{{CONTACT_ACTIONS_HTML}}': actionsHtml,
    '{{SUBMITTED_AT}}': escapeHtml(formatSubmittedAt()),
  };
  const html = Object.entries(replacements).reduce(
    (output, [token, value]) => output.replaceAll(token, value),
    emailTemplate,
  );
  const text = [
    'New Boudreau Carpentry website enquiry',
    '',
    `Name: ${name}`,
    `Email: ${email || 'Not provided'}`,
    `Phone: ${phone || 'Not provided'}`,
    `Subject: ${projectType}`,
    ...details.map(([label, value]) => `${label}: ${value}`),
    '',
    'Message:',
    message,
    '',
    `Received: ${formatSubmittedAt()}`,
  ].join('\n');

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.CONTACT_FROM_EMAIL || 'Boudreau Carpentry <emails@rtuino.com>',
        to: [env.CONTACT_TO_EMAIL],
        subject: 'Website Enquiries',
        ...(email ? { reply_to: email } : {}),
        html,
        text,
      }),
    });

    if (!response.ok) {
      console.error('Resend failed', response.status, await response.text());
      return Response.json({
        error: 'We could not send your message right now. Please call or email us directly.',
      }, { status: 502 });
    }
    return Response.json({ success: true });
  } catch (error) {
    console.error('Contact submission error', error);
    return Response.json({
      error: 'We could not send your message right now. Please call or email us directly.',
    }, { status: 502 });
  }
}

export function onRequestGet() {
  return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
}
