'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { parseCsv, mapCsvRowToCanonical } = require('./shared/lib.js');

const CSV_PATH = process.env.CSV_PATH || '/app/legacy-patients.csv';
const EVIDENCE_DIR = process.env.EVIDENCE_DIR || '/app/evidence';
const PATIENT_SERVICE_URL = process.env.PATIENT_SERVICE_URL || 'http://patient-service:3001';
const MAPPING_VERSION = 'v1.0.0';

const pool = new Pool({
  host: process.env.DB_HOST || 'postgres',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'meditrack',
  user: process.env.DB_USER || 'integration_svc',
  password: process.env.DB_PASSWORD || 'integration_svc_pass_2026',
  max: 3,
});

async function runImport() {
  const batchId = crypto.randomUUID();
  const csvContent = fs.readFileSync(CSV_PATH, 'utf8');
  const rows = parseCsv(csvContent);

  console.log(`[integration-adapter] Starting CDM import batch=${batchId} rows=${rows.length}`);

  let acceptedCount = 0;
  let reviewCount = 0;
  let rejectedCount = 0;
  const items = [];

  for (const row of rows) {
    const mapped = mapCsvRowToCanonical(row, {
      sourceSystem: 'LEGACY_EHR_CSV',
      mappingVersion: MAPPING_VERSION,
      batchId,
    });

    if (mapped.status === 'REJECTED') {
      rejectedCount += 1;
      items.push({
        itemId: crypto.randomUUID(),
        legacyId: row.legacy_id || null,
        outcome: 'REJECTED',
        reason: mapped.reason,
        rawPayload: row,
      });
      console.log(`[integration-adapter] Row ${row.legacy_id} -> REJECTED (${mapped.reason})`);
      continue;
    }

    const resp = await fetch(`${PATIENT_SERVICE_URL}/internal/patients/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patient: mapped.patient,
        identifier: mapped.identifier,
      }),
    });

    const result = await resp.json();
    if (resp.status === 201 || resp.status === 200) {
      acceptedCount += 1;
      items.push({
        itemId: crypto.randomUUID(),
        legacyId: row.legacy_id,
        patientId: result.patientId,
        outcome: 'ACCEPTED',
        reason: 'Mapped and loaded into canonical Patient schema with provenance',
        rawPayload: row,
      });
      console.log(`[integration-adapter] Row ${row.legacy_id} -> ACCEPTED (patientId=${result.patientId})`);
    } else if (resp.status === 409) {
      reviewCount += 1;
      items.push({
        itemId: crypto.randomUUID(),
        legacyId: row.legacy_id,
        candidatePatientId: result.candidatePatientId,
        outcome: 'MANUAL_REVIEW',
        reason: result.reason,
        rawPayload: row,
      });
      console.log(`[integration-adapter] Row ${row.legacy_id} -> MANUAL_REVIEW (${result.reason})`);
    } else {
      rejectedCount += 1;
      items.push({
        itemId: crypto.randomUUID(),
        legacyId: row.legacy_id,
        outcome: 'REJECTED',
        reason: result.detail || `Unexpected status ${resp.status}`,
        rawPayload: row,
      });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO integration.import_batches
       (batch_id, source_file, mapping_version, total_rows, accepted_count, review_count, rejected_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [batchId, path.basename(CSV_PATH), MAPPING_VERSION, rows.length, acceptedCount, reviewCount, rejectedCount]
    );

    for (const item of items) {
      await client.query(
        `INSERT INTO integration.reconciliation_items
         (item_id, batch_id, legacy_id, outcome, reason, raw_payload)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [item.itemId, batchId, item.legacyId, item.outcome, item.reason, JSON.stringify(item.rawPayload)]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const summary = {
    batchId,
    sourceFile: path.basename(CSV_PATH),
    mappingVersion: MAPPING_VERSION,
    executedAt: new Date().toISOString(),
    counts: {
      total: rows.length,
      accepted: acceptedCount,
      manualReview: reviewCount,
      rejected: rejectedCount,
    },
    reconciliationItems: items,
  };
  const outPath = path.join(EVIDENCE_DIR, 'import-summary.json');
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(`[integration-adapter] Summary written to ${outPath}`);
  await pool.end();
}

runImport().catch((err) => {
  console.error('[integration-adapter] Fatal error:', err.message);
  process.exit(1);
});
