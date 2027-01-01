// Structured log line. Never pass secrets, client secrets or whole error objects.
export function logEvent(level, event, details = {}) {
  console[level](JSON.stringify({ event, ...details }));
}

// Something the merchant has to act on. Always logged, and also sent by email
// and to a Slack-compatible webhook, whichever are set up. Returns false if
// none of them could deliver it, so that the caller can try again later.
export async function sendAlert(env, event, title, message, details = {}) {
  logEvent('error', event, { alert: message, ...details });

  let settings;
  try {
    const [mode, to, from] = await Promise.all(
      ['STRIPE_MODE', 'ALERT_EMAIL_TO', 'ALERT_EMAIL_FROM'].map((key) => env.kv.get(key)),
    );
    settings = { mode, to, from };
  } catch {
    logEvent('error', 'alert_delivery_failed', { about: event, reason: 'settings unavailable' });
    return false;
  }

  const subject = `${settings.mode === 'live' ? '' : '[TEST] '}${title}`;
  const facts = Object.entries(details).map(([name, value]) => `${name}: ${value}`);
  const channels = [];
  if (settings.to) channels.push(['email', () => sendEmail(env, settings, subject, [message, '', ...facts].join('\n'))]);
  if (env.ALERT_WEBHOOK_URL) {
    channels.push(['webhook', () => postMessage(env.ALERT_WEBHOOK_URL, `${subject}: ${message} (${facts.join(', ')})`)]);
  }
  if (!channels.length) return true;

  const delivered = await Promise.all(channels.map(async ([channel, send]) => {
    // Each returns the reason it failed. Error messages can contain the webhook URL, which is a secret, or addresses.
    const reason = await send().catch((err) => err?.code ?? 'unreachable');
    if (reason) logEvent('error', 'alert_delivery_failed', { about: event, channel, reason });
    return !reason;
  }));
  return delivered.includes(true);
}

// One plain address, without a display name.
const EMAIL_ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

async function sendEmail(env, { to, from }, subject, text) {
  if (!env.ALERT_EMAIL) return 'send_email is not enabled in wrangler.toml';
  if (!from) return 'ALERT_EMAIL_FROM is not set';
  // Cloudflare only says that something is invalid, not which address.
  if (!EMAIL_ADDRESS.test(to.trim())) return 'ALERT_EMAIL_TO is not a valid address';
  if (!EMAIL_ADDRESS.test(from.trim())) return 'ALERT_EMAIL_FROM is not a valid address';
  await env.ALERT_EMAIL.send({ to: to.trim(), from: from.trim(), subject, text });
  return null;
}

async function postMessage(url, text) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(5000),
  });
  return response.ok ? null : `HTTP ${response.status}`;
}
