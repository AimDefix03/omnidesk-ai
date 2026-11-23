import pg from "pg";
import { setTimeout as delay } from "node:timers/promises";

const apiKey = process.env.RESEND_API_KEY;
const from = process.env.RESEND_FROM_EMAIL;
if (!apiKey || !from) {
  console.error("Email worker configuration missing: RESEND_API_KEY and RESEND_FROM_EMAIL are required");
  process.exit(78);
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const endpoint = process.env.RESEND_API_URL ?? "https://api.resend.com/emails";
const parsedEndpoint = new URL(endpoint);
if (parsedEndpoint.protocol !== "https:" && !(parsedEndpoint.protocol === "http:" && ["127.0.0.1", "localhost"].includes(parsedEndpoint.hostname))) {
  throw new Error("RESEND_API_URL must use HTTPS or localhost");
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3, application_name: "omnidesk-notifications" });
const loop = process.argv.includes("--loop");
const shutdown = new AbortController();
function requestShutdown() {
  if (shutdown.signal.aborted) return;
  shutdown.abort();
  console.info("Notification worker stopping");
}
process.on("SIGTERM", requestShutdown);
process.on("SIGINT", requestShutdown);

async function claim() {
  await pool.query(`UPDATE app.outbox_events SET status = 'failed', locked_at = NULL,
      last_error_code = 'delivery_window_expired', processed_at = CURRENT_TIMESTAMP
      WHERE created_at <= CURRENT_TIMESTAMP - INTERVAL '23 hours'
        AND (status = 'pending' OR (status = 'processing'
          AND locked_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes'))`);
  await pool.query(`UPDATE app.outbox_events SET status = 'failed', locked_at = NULL,
      last_error_code = 'attempts_exhausted', processed_at = CURRENT_TIMESTAMP
      WHERE status = 'processing' AND locked_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes' AND attempt_count >= 5`);
  const result = await pool.query(`
    WITH next AS (
      SELECT id FROM app.outbox_events
       WHERE ((status = 'pending' AND next_attempt_at <= CURRENT_TIMESTAMP)
          OR (status = 'processing' AND locked_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes'))
         AND attempt_count < 5
       ORDER BY next_attempt_at, created_at, id
       FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE app.outbox_events e SET status = 'processing', locked_at = CURRENT_TIMESTAMP,
      attempt_count = attempt_count + 1
      FROM next WHERE e.id = next.id
    RETURNING e.id, e.organization_id, e.appointment_id, e.event_type, e.appointment_version,
      e.attempt_count, e.created_at
  `);
  return result.rows[0];
}

async function finish(event, status, externalId = null, code = null, retrySeconds = 0) {
  await pool.query(`UPDATE app.outbox_events
     SET status = $2, external_id = $3, last_error_code = $4, locked_at = NULL,
         next_attempt_at = CURRENT_TIMESTAMP + ($5::integer * INTERVAL '1 second'),
         processed_at = CASE WHEN $2 = 'pending' THEN NULL ELSE CURRENT_TIMESTAMP END
     WHERE id = $1 AND organization_id = $6 AND status = 'processing' AND attempt_count = $7`,
  [event.id, status, externalId, code, retrySeconds, event.organization_id, event.attempt_count]);
}

async function processEvent(event) {
  if (Date.now() - event.created_at.getTime() >= 23 * 3_600_000) {
    await finish(event, "failed", null, "delivery_window_expired");
    return;
  }
  const result = await pool.query(`SELECT a.customer_contact, a.starts_at, a.status, a.version,
      o.name AS organization_name, o.time_zone, s.name AS service_name
      FROM app.appointments a
      JOIN app.organizations o ON o.id = a.organization_id
      JOIN app.services s ON s.id = a.service_id AND s.organization_id = a.organization_id
     WHERE a.organization_id = $1 AND a.id = $2`, [event.organization_id, event.appointment_id]);
  const appointment = result.rows[0];
  if (!appointment || appointment.version !== event.appointment_version) {
    await finish(event, "skipped", null, "superseded");
    return;
  }
  if (appointment.customer_contact === null) {
    await finish(event, "skipped", null, "contact_removed");
    return;
  }
  const contact = appointment.customer_contact.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) {
    await finish(event, "skipped", null, "contact_not_email");
    return;
  }
  const action = event.event_type === "appointment.cancelled" ? "Annullamento" :
    event.event_type === "appointment.rescheduled" ? "Spostamento" : "Conferma";
  const organizationName = appointment.organization_name.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").slice(0, 120);
  const serviceName = appointment.service_name.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").slice(0, 120);
  const date = new Intl.DateTimeFormat("it-IT", { timeZone: appointment.time_zone,
    dateStyle: "full", timeStyle: "short" }).format(appointment.starts_at);
  const body = {
    from,
    to: [contact],
    subject: `${action} appuntamento · ${organizationName}`,
    text: `${action} appuntamento per ${serviceName}. Data e ora: ${date} (${appointment.time_zone}). Riferimento: ${event.appointment_id}.`,
  };
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", "idempotency-key": event.id },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      const data = await response.json().catch(() => null);
      await finish(event, "succeeded", typeof data?.id === "string" ? data.id : null);
      return;
    }
    const retryable = response.status === 409 || response.status === 429 || response.status >= 500;
    const ageHours = (Date.now() - event.created_at.getTime()) / 3_600_000;
    if (retryable && event.attempt_count < 5 && ageHours < 23) {
      await finish(event, "pending", null, `http_${response.status}`, Math.min(3600, 2 ** event.attempt_count * 30));
    } else {
      await finish(event, "failed", null, `http_${response.status}`);
    }
  } catch {
    const ageHours = (Date.now() - event.created_at.getTime()) / 3_600_000;
    if (event.attempt_count < 5 && ageHours < 23) {
      await finish(event, "pending", null, "transport_error", Math.min(3600, 2 ** event.attempt_count * 30));
    } else {
      await finish(event, "failed", null, "transport_error");
    }
  }
}

try {
  do {
    let count = 0;
    while (count < 25 && !shutdown.signal.aborted) {
      const event = await claim();
      if (!event) break;
      await processEvent(event);
      count += 1;
    }
    if (!loop || shutdown.signal.aborted) break;
    try {
      await delay(15000, undefined, { signal: shutdown.signal });
    } catch (error) {
      if (error.name !== "AbortError") throw error;
    }
  } while (!shutdown.signal.aborted);
} finally {
  await pool.end();
}
if (shutdown.signal.aborted) console.info("Notification worker stopped");
