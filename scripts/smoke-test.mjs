import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { signJwt } = require('../shared/lib.js');

const BASE_URL = process.env.KONG_PROXY_URL || 'http://127.0.0.1:8000';
const JWT_SECRET = process.env.JWT_SECRET || 'meditrack-poc-super-secret-jwt-key-2026';
const SEEDED_PATIENT_ID = '11111111-1111-4111-8111-111111111111';
const SEEDED_SLOT_ID = '22222222-2222-4222-8222-222222222222';

function psqlScalar(sql) {
  return execFileSync(
    'docker',
    ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'meditrack', '-d', 'meditrack', '-t', '-A', '-c', sql],
    { encoding: 'utf8' }
  ).trim();
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function run() {
  const results = [];
  let bookedAppointmentId = null;

  const staffToken = signJwt({ sub: 'reception-01', role: 'clinic_staff' }, JWT_SECRET, 300);
  const patientRoleToken = signJwt({ sub: 'patient-01', role: 'patient' }, JWT_SECRET, 300);
  const badSecretToken = signJwt({ sub: 'attacker-01', role: 'clinic_staff' }, 'wrong-secret-key', 300);

  // TC2 - Missing JWT -> 401 from Kong
  {
    const resp = await fetch(`${BASE_URL}/api/v1/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ patientId: SEEDED_PATIENT_ID, slotId: SEEDED_SLOT_ID }),
    });
    const pass = resp.status === 401;
    results.push({ id: 'TC2', name: 'Missing JWT', expected: 401, actual: resp.status, pass });
  }

  // TC3 - Invalid JWT -> 401 from Kong
  {
    const resp = await fetch(`${BASE_URL}/api/v1/appointments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${badSecretToken}`,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ patientId: SEEDED_PATIENT_ID, slotId: SEEDED_SLOT_ID }),
    });
    const pass = resp.status === 401;
    results.push({ id: 'TC3', name: 'Invalid JWT signature', expected: 401, actual: resp.status, pass });
  }

  // TC4 - RBAC (patient role) -> 403 Forbidden from Appointment Service
  {
    const resp = await fetch(`${BASE_URL}/api/v1/appointments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${patientRoleToken}`,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ patientId: SEEDED_PATIENT_ID, slotId: SEEDED_SLOT_ID }),
    });
    const pass = resp.status === 403;
    results.push({ id: 'TC4', name: 'RBAC blocks patient role', expected: 403, actual: resp.status, pass });
  }

  // TC5 - Valid Booking -> 201 Created
  const bookingIdempotencyKey = `idem-${crypto.randomUUID()}`;
  const bookingBody = {
    patientId: SEEDED_PATIENT_ID,
    slotId: SEEDED_SLOT_ID,
    reason: 'Routine follow-up consultation',
  };
  {
    const resp = await fetch(`${BASE_URL}/api/v1/appointments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${staffToken}`,
        'Idempotency-Key': bookingIdempotencyKey,
        'X-Correlation-ID': crypto.randomUUID(),
      },
      body: JSON.stringify(bookingBody),
    });
    const data = await resp.json();
    bookedAppointmentId = data.appointmentId || null;
    const pass = resp.status === 201 && Boolean(bookedAppointmentId) && data.status === 'BOOKED';
    results.push({
      id: 'TC5',
      name: 'Valid appointment booking',
      expected: 201,
      actual: resp.status,
      appointmentId: bookedAppointmentId,
      pass,
    });
  }

  // TC6 - Idempotency replay -> 200 OK with same appointmentId
  {
    const resp = await fetch(`${BASE_URL}/api/v1/appointments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${staffToken}`,
        'Idempotency-Key': bookingIdempotencyKey,
      },
      body: JSON.stringify(bookingBody),
    });
    const data = await resp.json();
    const pass = resp.status === 200 && data.appointmentId === bookedAppointmentId;
    results.push({
      id: 'TC6',
      name: 'Idempotency key replay',
      expected: 200,
      actual: resp.status,
      appointmentId: data.appointmentId,
      pass,
    });
  }

  // TC7 - Slot conflict -> 409 Conflict with new Idempotency-Key
  {
    const resp = await fetch(`${BASE_URL}/api/v1/appointments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${staffToken}`,
        'Idempotency-Key': `idem-${crypto.randomUUID()}`,
      },
      body: JSON.stringify(bookingBody),
    });
    const pass = resp.status === 409;
    results.push({ id: 'TC7', name: 'Slot conflict protection', expected: 409, actual: resp.status, pass });
  }

  // TC8 - Outbox event published (published_at IS NOT NULL)
  {
    let published = false;
    for (let i = 0; i < 15; i += 1) {
      const out = psqlScalar(
        `SELECT COUNT(*) FROM appointment.outbox_events WHERE payload->'data'->>'appointmentId' = '${bookedAppointmentId}' AND published_at IS NOT NULL;`
      );
      if (Number(out) === 1) {
        published = true;
        break;
      }
      await sleep(500);
    }
    results.push({
      id: 'TC8',
      name: 'Transactional outbox published to RabbitMQ',
      expected: 'published_at populated',
      actual: published ? 'published_at populated' : 'not published',
      pass: published,
    });
  }

  // TC9 - Notification consumer recorded SENT with simulation_only=true
  {
    let notifRow = '';
    for (let i = 0; i < 15; i += 1) {
      notifRow = psqlScalar(
        `SELECT status || '|' || simulation_only FROM notification.delivery_attempts WHERE source_ref = '${bookedAppointmentId}';`
      );
      if (notifRow === 'SENT|true') break;
      await sleep(500);
    }
    const pass = notifRow === 'SENT|true';
    results.push({
      id: 'TC9',
      name: 'Notification consumer simulated SMS',
      expected: 'SENT|true',
      actual: notifRow || 'missing',
      pass,
    });
  }

  const evidenceDir = path.resolve('evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const report = {
    executedAt: new Date().toISOString(),
    allPassed: results.every((r) => r.pass),
    results,
  };
  const outFile = path.join(evidenceDir, 'smoke-results.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

  console.log('\n=== MediTrack POC Smoke Test Results ===');
  for (const r of results) {
    console.log(`${r.id} (${r.name}): ${r.pass ? 'PASS' : 'FAIL'} [expected=${r.expected}, actual=${r.actual}]`);
  }
  console.log(`Evidence saved to: ${outFile}\n`);

  if (!report.allPassed) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('[smoke-test] Fatal error:', err.message);
  process.exit(1);
});
