'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const amqp = require('amqplib');
const { verifyJwt } = require('./shared/lib.js');

const PORT = Number(process.env.PORT || 3002);
const JWT_SECRET = process.env.JWT_SECRET || 'meditrack-poc-super-secret-jwt-key-2026';
const PATIENT_SERVICE_URL = process.env.PATIENT_SERVICE_URL || 'http://patient-service:3001';
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://meditrack_mq:meditrack_mq_pass_2026@rabbitmq:5672';
const EXCHANGE_NAME = 'meditrack.events';

const pool = new Pool({
  host: process.env.DB_HOST || 'postgres',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'meditrack',
  user: process.env.DB_USER || 'appointment_svc',
  password: process.env.DB_PASSWORD || 'appointment_svc_pass_2026',
  max: 5,
});

let amqpChannel = null;

async function ensureRabbitChannel() {
  if (amqpChannel) return amqpChannel;
  const conn = await amqp.connect(RABBITMQ_URL);
  conn.on('close', () => {
    amqpChannel = null;
  });
  conn.on('error', () => {
    amqpChannel = null;
  });
  const ch = await conn.createConfirmChannel();
  await ch.assertExchange(EXCHANGE_NAME, 'topic', { durable: true });
  amqpChannel = ch;
  return ch;
}

async function flushOutbox() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT event_id, routing_key, payload
       FROM appointment.outbox_events
       WHERE published_at IS NULL
       ORDER BY created_at ASC
       LIMIT 20
       FOR UPDATE SKIP LOCKED`
    );

    if (res.rowCount > 0) {
      const ch = await ensureRabbitChannel();
      for (const row of res.rows) {
        const body = Buffer.from(JSON.stringify(row.payload), 'utf8');
        await new Promise((resolve, reject) => {
          ch.publish(
            EXCHANGE_NAME,
            row.routing_key,
            body,
            {
              persistent: true,
              contentType: 'application/json',
              messageId: row.event_id,
            },
            (err) => (err ? reject(err) : resolve())
          );
        });
        await client.query(
          'UPDATE appointment.outbox_events SET published_at = NOW() WHERE event_id = $1',
          [row.event_id]
        );
        console.log(`[appointment-service] Published outbox event ${row.event_id} (${row.routing_key})`);
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[appointment-service] Outbox relay error:', err.message);
  } finally {
    client.release();
  }
}

function sendJson(res, statusCode, body, contentType = 'application/json') {
  const data = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function checkPatientExists(patientId) {
  const resp = await fetch(`${PATIENT_SERVICE_URL}/internal/patients/${encodeURIComponent(patientId)}/exists`);
  if (resp.status === 404) return { exists: false, active: false };
  if (!resp.ok) throw new Error(`Patient lookup failed with ${resp.status}`);
  return resp.json();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const correlationId = req.headers['x-correlation-id'] || crypto.randomUUID();

  try {
    if (req.method === 'GET' && pathname === '/health') {
      await pool.query('SELECT 1');
      return sendJson(res, 200, { status: 'ok', service: 'appointment-service' });
    }

    if (req.method === 'GET' && pathname === '/api/v1/slots') {
      const slots = await pool.query(
        'SELECT slot_id, clinician_id, start_time, end_time, is_available FROM appointment.slots ORDER BY start_time ASC'
      );
      return sendJson(res, 200, slots.rows);
    }

    if (req.method === 'POST' && pathname === '/api/v1/appointments') {
      // 1. Validate JWT & enforce RBAC (TC4: patient role -> 403 Forbidden)
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      let claims;
      try {
        claims = verifyJwt(token, JWT_SECRET);
      } catch (e) {
        return sendJson(
          res,
          401,
          { title: 'Unauthorized', status: 401, detail: e.message, correlationId },
          'application/problem+json'
        );
      }

      if (claims.role !== 'clinic_staff') {
        return sendJson(
          res,
          403,
          {
            type: 'https://meditrack.example/probs/forbidden',
            title: 'Forbidden',
            status: 403,
            detail: `Role '${claims.role || 'unknown'}' is not allowed to book clinic appointments`,
            correlationId,
          },
          'application/problem+json'
        );
      }

      // 2. Require Idempotency-Key header (TC6)
      const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();
      if (!idempotencyKey) {
        return sendJson(
          res,
          422,
          {
            title: 'Validation Error',
            status: 422,
            detail: 'Idempotency-Key header is required',
            correlationId,
          },
          'application/problem+json'
        );
      }

      const body = await readJsonBody(req);
      const { patientId, slotId, reason } = body;
      if (!patientId || !slotId) {
        return sendJson(
          res,
          422,
          {
            title: 'Validation Error',
            status: 422,
            detail: 'patientId and slotId are required',
            correlationId,
          },
          'application/problem+json'
        );
      }

      const requestHash = crypto
        .createHash('sha256')
        .update(JSON.stringify({ patientId, slotId, reason: reason || '' }))
        .digest('hex');

      // Check existing idempotency record before external lookup (TC6: returns 200 replay)
      const existingKey = await pool.query(
        'SELECT request_hash, response_body FROM appointment.idempotency_keys WHERE idempotency_key = $1',
        [idempotencyKey]
      );
      if (existingKey.rowCount > 0) {
        return sendJson(res, 200, existingKey.rows[0].response_body);
      }

      // 3. Synchronous internal lookup on Patient Service
      const patientCheck = await checkPatientExists(patientId);
      if (!patientCheck.exists || !patientCheck.active) {
        return sendJson(
          res,
          404,
          {
            title: 'Patient Not Found',
            status: 404,
            detail: `Patient ${patientId} does not exist or is inactive`,
            correlationId,
          },
          'application/problem+json'
        );
      }

      // 4. Single local database transaction: reserve slot + insert appointment + insert outbox event + idempotency key
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // Re-check idempotency key inside transaction
        const keyInTx = await client.query(
          'SELECT response_body FROM appointment.idempotency_keys WHERE idempotency_key = $1',
          [idempotencyKey]
        );
        if (keyInTx.rowCount > 0) {
          await client.query('COMMIT');
          return sendJson(res, 200, keyInTx.rows[0].response_body);
        }

        // Optimistic concurrency reservation (BR-05, TC7)
        const slotUpdate = await client.query(
          `UPDATE appointment.slots
           SET is_available = FALSE, version = version + 1
           WHERE slot_id = $1 AND is_available = TRUE
           RETURNING slot_id, start_time, end_time`,
          [slotId]
        );

        if (slotUpdate.rowCount === 0) {
          await client.query('ROLLBACK');
          return sendJson(
            res,
            409,
            {
              code: 'APPOINTMENT_SLOT_CONFLICT',
              title: 'Slot Conflict',
              status: 409,
              detail: 'The requested appointment slot is no longer available.',
              correlationId,
            },
            'application/problem+json'
          );
        }

        const slotRow = slotUpdate.rows[0];
        const appointmentId = crypto.randomUUID();
        const eventId = crypto.randomUUID();
        const occurredAt = new Date().toISOString();

        await client.query(
          `INSERT INTO appointment.appointments
           (appointment_id, patient_id, slot_id, status, reason, created_by, created_at, version)
           VALUES ($1, $2, $3, 'BOOKED', $4, $5, $6, 1)`,
          [appointmentId, patientId, slotId, reason || null, claims.sub || 'staff-user', occurredAt]
        );

        const eventEnvelope = {
          eventId,
          eventType: 'appointment.booked',
          occurredAt,
          correlationId,
          producer: 'appointment-service',
          schemaVersion: '1.0.0',
          data: {
            appointmentId,
            patientId,
            slotStart: slotRow.start_time,
            status: 'BOOKED',
          },
        };

        await client.query(
          `INSERT INTO appointment.outbox_events
           (event_id, event_type, routing_key, correlation_id, payload, created_at)
           VALUES ($1, 'appointment.booked', 'appointment.booked', $2, $3::jsonb, $4)`,
          [eventId, correlationId, JSON.stringify(eventEnvelope), occurredAt]
        );

        const responsePayload = {
          appointmentId,
          patientId,
          slotId,
          status: 'BOOKED',
          reason: reason || null,
          createdAt: occurredAt,
        };

        await client.query(
          `INSERT INTO appointment.idempotency_keys
           (idempotency_key, request_hash, response_status, response_body)
           VALUES ($1, $2, 201, $3::jsonb)`,
          [idempotencyKey, requestHash, JSON.stringify(responsePayload)]
        );

        await client.query('COMMIT');
        // Trigger immediate outbox flush without blocking response error handling
        flushOutbox().catch(() => {});
        return sendJson(res, 201, responsePayload);
      } catch (err) {
        await client.query('ROLLBACK');
        if (err.code === '23505') {
          return sendJson(
            res,
            409,
            {
              code: 'APPOINTMENT_SLOT_CONFLICT',
              title: 'Slot Conflict',
              status: 409,
              detail: 'The requested appointment slot is already booked.',
              correlationId,
            },
            'application/problem+json'
          );
        }
        throw err;
      } finally {
        client.release();
      }
    }

    return sendJson(res, 404, { title: 'Not Found', status: 404 }, 'application/problem+json');
  } catch (err) {
    console.error('[appointment-service] Error:', err.message);
    return sendJson(res, 500, { title: 'Internal Server Error', status: 500 }, 'application/problem+json');
  }
});

setInterval(() => {
  flushOutbox().catch(() => {});
}, 500);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[appointment-service] Listening on port ${PORT}`);
});
