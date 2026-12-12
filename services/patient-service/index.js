'use strict';

const http = require('node:http');
const { Pool } = require('pg');
const { normalizeName, verifyJwt } = require('./shared/lib.js');

const PORT = Number(process.env.PORT || 3001);
const JWT_SECRET = process.env.JWT_SECRET || 'meditrack-poc-super-secret-jwt-key-2026';

const pool = new Pool({
  host: process.env.DB_HOST || 'postgres',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'meditrack',
  user: process.env.DB_USER || 'patient_svc',
  password: process.env.DB_PASSWORD || 'patient_svc_pass_2026',
  max: 5,
});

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/health') {
      await pool.query('SELECT 1');
      return sendJson(res, 200, { status: 'ok', service: 'patient-service' });
    }

    // Internal existence lookup for Appointment Service
    const existsMatch = /^\/internal\/patients\/([0-9a-f-]+)\/exists$/i.exec(pathname);
    if (req.method === 'GET' && existsMatch) {
      const patientId = existsMatch[1];
      const result = await pool.query(
        'SELECT patient_id, status FROM patient.patients WHERE patient_id = $1',
        [patientId]
      );
      if (result.rowCount === 0) {
        return sendJson(res, 404, { exists: false, active: false });
      }
      return sendJson(res, 200, {
        exists: true,
        active: result.rows[0].status === 'ACTIVE',
      });
    }

    // Internal canonical import endpoint for Integration Adapter (BR-01: never auto-merge duplicates)
    if (req.method === 'POST' && pathname === '/internal/patients/import') {
      const body = await readJsonBody(req);
      const { patient, identifier } = body;
      if (!patient || !identifier) {
        return sendJson(res, 422, { detail: 'Missing canonical patient or identifier payload' }, 'application/problem+json');
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // 1. Check if this exact external identifier was already imported
        const existingId = await client.query(
          'SELECT patient_id FROM patient.patient_identifiers WHERE issuer = $1 AND value = $2',
          [identifier.issuer, identifier.value]
        );
        if (existingId.rowCount > 0) {
          await client.query('COMMIT');
          return sendJson(res, 200, {
            status: 'ALREADY_IMPORTED',
            patientId: existingId.rows[0].patient_id,
          });
        }

        // 2. Duplicate detection: same normalized name + DOB -> flag for human review (BR-01)
        const dupCheck = await client.query(
          'SELECT patient_id, name FROM patient.patients WHERE normalized_name = $1 AND date_of_birth = $2',
          [normalizeName(patient.name), patient.dateOfBirth]
        );
        if (dupCheck.rowCount > 0) {
          await client.query('ROLLBACK');
          return sendJson(
            res,
            409,
            {
              status: 'POSSIBLE_DUPLICATE',
              candidatePatientId: dupCheck.rows[0].patient_id,
              reason: 'Matching normalized name and date_of_birth; human review required (BR-01)',
            },
            'application/problem+json'
          );
        }

        // 3. Insert new canonical Patient + PatientIdentifier
        await client.query(
          `INSERT INTO patient.patients (patient_id, name, normalized_name, date_of_birth, contact_info, status)
           VALUES ($1, $2, $3, $4, $5::jsonb, 'ACTIVE')`,
          [
            patient.patientId,
            patient.name,
            normalizeName(patient.name),
            patient.dateOfBirth,
            JSON.stringify(patient.contactInfo || {}),
          ]
        );

        await client.query(
          `INSERT INTO patient.patient_identifiers (patient_id, value, issuer, mapping_version, batch_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            patient.patientId,
            identifier.value,
            identifier.issuer,
            identifier.mappingVersion || 'v1.0.0',
            identifier.batchId || 'local-batch',
          ]
        );

        await client.query('COMMIT');
        return sendJson(res, 201, {
          status: 'ACCEPTED',
          patientId: patient.patientId,
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    // Public gateway-protected Patient GET endpoint
    const patientGetMatch = /^\/api\/v1\/patients\/([0-9a-f-]+)$/i.exec(pathname);
    if (req.method === 'GET' && patientGetMatch) {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      let claims;
      try {
        claims = verifyJwt(token, JWT_SECRET);
      } catch (e) {
        return sendJson(res, 401, { title: 'Unauthorized', status: 401, detail: e.message }, 'application/problem+json');
      }
      if (claims.role !== 'clinic_staff' && claims.role !== 'clinician') {
        return sendJson(res, 403, { title: 'Forbidden', status: 403, detail: 'Role not permitted' }, 'application/problem+json');
      }
      const resDb = await pool.query(
        'SELECT patient_id, name, date_of_birth, contact_info, status FROM patient.patients WHERE patient_id = $1',
        [patientGetMatch[1]]
      );
      if (resDb.rowCount === 0) {
        return sendJson(res, 404, { title: 'Not Found', status: 404 }, 'application/problem+json');
      }
      return sendJson(res, 200, resDb.rows[0]);
    }

    return sendJson(res, 404, { title: 'Not Found', status: 404 }, 'application/problem+json');
  } catch (err) {
    console.error('[patient-service] Error:', err.message);
    return sendJson(res, 500, { title: 'Internal Server Error', status: 500 }, 'application/problem+json');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[patient-service] Listening on port ${PORT}`);
});
