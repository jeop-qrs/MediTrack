'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const amqp = require('amqplib');

const PORT = Number(process.env.PORT || 3003);
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://meditrack_mq:meditrack_mq_pass_2026@rabbitmq:5672';
const EXCHANGE_NAME = 'meditrack.events';
const DLX_NAME = 'meditrack.dlx';
const QUEUE_NAME = 'notification.appointment.booked';
const DLQ_NAME = 'notification.appointment.booked.dlq';

const pool = new Pool({
  host: process.env.DB_HOST || 'postgres',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'meditrack',
  user: process.env.DB_USER || 'notification_svc',
  password: process.env.DB_PASSWORD || 'notification_svc_pass_2026',
  max: 5,
});

let brokerReady = false;

async function handleEvent(envelope) {
  const { eventId, correlationId, data } = envelope;
  if (!eventId || !data || !data.appointmentId) {
    throw new Error('Malformed appointment.booked envelope');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Idempotent consumer check (BR-14 / Section 9.6.1)
    const dedup = await client.query(
      'INSERT INTO notification.processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [eventId]
    );
    if (dedup.rowCount === 0) {
      await client.query('COMMIT');
      console.log(`[notification-service] Duplicate event ignored: eventId=${eventId}`);
      return;
    }

    const messageId = crypto.randomUUID();
    // Record SENT with simulation_only=true; never falsely claim DELIVERED (BR-14, TC9)
    await client.query(
      `INSERT INTO notification.delivery_attempts
       (message_id, event_id, correlation_id, source_ref, channel, status, simulation_only)
       VALUES ($1, $2, $3, $4, 'SMS_SIMULATED', 'SENT', TRUE)`,
      [messageId, eventId, correlationId || 'none', data.appointmentId]
    );

    await client.query('COMMIT');
    console.log(
      `[notification-service] Simulated notification recorded: messageId=${messageId} eventId=${eventId} appointmentId=${data.appointmentId} status=SENT simulation_only=true`
    );
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function startConsumer() {
  while (true) {
    try {
      const conn = await amqp.connect(RABBITMQ_URL);
      conn.on('close', () => {
        brokerReady = false;
      });
      const ch = await conn.createChannel();
      await ch.assertExchange(DLX_NAME, 'fanout', { durable: true });
      await ch.assertQueue(DLQ_NAME, { durable: true });
      await ch.bindQueue(DLQ_NAME, DLX_NAME, '');

      await ch.assertExchange(EXCHANGE_NAME, 'topic', { durable: true });
      await ch.assertQueue(QUEUE_NAME, {
        durable: true,
        deadLetterExchange: DLX_NAME,
      });
      await ch.bindQueue(QUEUE_NAME, EXCHANGE_NAME, 'appointment.booked');
      await ch.prefetch(5);

      brokerReady = true;
      console.log(`[notification-service] Consuming from queue ${QUEUE_NAME}`);

      await ch.consume(QUEUE_NAME, async (msg) => {
        if (!msg) return;
        try {
          const envelope = JSON.parse(msg.content.toString('utf8'));
          await handleEvent(envelope);
          ch.ack(msg);
        } catch (err) {
          console.error('[notification-service] Failed to process message -> DLQ:', err.message);
          ch.nack(msg, false, false);
        }
      });

      await new Promise((resolve) => conn.once('close', resolve));
    } catch (err) {
      brokerReady = false;
      console.error('[notification-service] RabbitMQ connect retry in 2s:', err.message);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    try {
      await pool.query('SELECT 1');
      const code = brokerReady ? 200 : 503;
      const body = JSON.stringify({ status: brokerReady ? 'ok' : 'starting', service: 'notification-service' });
      res.writeHead(code, { 'Content-Type': 'application/json' });
      return res.end(body);
    } catch (e) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'error' }));
    }
  }
  res.writeHead(404);
  res.end();
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[notification-service] Listening on port ${PORT}`);
  startConsumer();
});
