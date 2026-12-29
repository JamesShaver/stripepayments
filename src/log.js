// Structured log line. Never pass secrets, client secrets or whole error objects.
export function logEvent(level, event, details = {}) {
  console[level](JSON.stringify({ event, ...details }));
}

// Something the merchant has to act on. Always logged, and also posted to
// ALERT_WEBHOOK_URL (a Slack-compatible incoming webhook) when that is set.
// Returns false if the message could not be delivered.
export async function sendAlert(env, event, message, details = {}) {
  logEvent('error', event, { alert: message, ...details });
  if (!env.ALERT_WEBHOOK_URL) return true;
  const facts = Object.entries(details).map(([name, value]) => `${name}: ${value}`).join(', ');
  let status;
  try {
    const response = await fetch(env.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `${message} (${facts})` }),
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) return true;
    status = response.status;
  } catch {
    // The error can contain the URL, which is a secret.
    status = 'unreachable';
  }
  logEvent('error', 'alert_delivery_failed', { about: event, status });
  return false;
}
