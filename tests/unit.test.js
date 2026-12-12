'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  signJwt,
  verifyJwt,
  deterministicPatientId,
  parseCsv,
  mapCsvRowToCanonical,
} = require('../shared/lib.js');

const SECRET = 'unit-test-secret-key';

test('1. JWT signing and verification succeeds for valid token', () => {
  const token = signJwt({ sub: 'staff-01', role: 'clinic_staff' }, SECRET, 300);
  const claims = verifyJwt(token, SECRET);
  assert.equal(claims.sub, 'staff-01');
  assert.equal(claims.role, 'clinic_staff');
  assert.equal(claims.iss, 'meditrack-poc-issuer');
});

test('2. JWT verification rejects token signed with wrong secret', () => {
  const token = signJwt({ sub: 'staff-01', role: 'clinic_staff' }, SECRET, 300);
  assert.throws(() => verifyJwt(token, 'wrong-secret-key'), /Invalid JWT signature/);
});

test('3. JWT verification rejects expired token', () => {
  const token = signJwt({ sub: 'staff-01', role: 'clinic_staff' }, SECRET, -10);
  assert.throws(() => verifyJwt(token, SECRET), /JWT token expired/);
});

test('4. Deterministic patient ID generates stable UUID for same source and external ID', () => {
  const id1 = deterministicPatientId('LEGACY_EHR_CSV', 'LEG-1001');
  const id2 = deterministicPatientId('legacy_ehr_csv', ' LEG-1001 ');
  const id3 = deterministicPatientId('LEGACY_EHR_CSV', 'LEG-1002');
  assert.equal(id1, id2);
  assert.notEqual(id1, id3);
  assert.match(id1, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('5. CSV parsing parses header and rows cleanly', () => {
  const sample = 'legacy_id,full_name,date_of_birth,contact\nLEG-1,Ana Reyes,1990-05-15,+639171234567\n';
  const rows = parseCsv(sample);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].legacy_id, 'LEG-1');
  assert.equal(rows[0].full_name, 'Ana Reyes');
  assert.equal(rows[0].date_of_birth, '1990-05-15');
});

test('6. CDM mapping transforms valid legacy CSV row with provenance metadata', () => {
  const mapped = mapCsvRowToCanonical(
    {
      legacy_id: 'LEG-1001',
      full_name: 'Juan Dela Cruz',
      date_of_birth: '1985-04-12',
      contact: '+639171234567',
    },
    { mappingVersion: 'v1.0.0', batchId: 'batch-01' }
  );
  assert.equal(mapped.status, 'VALID');
  assert.equal(mapped.patient.name, 'Juan Dela Cruz');
  assert.equal(mapped.patient.dateOfBirth, '1985-04-12');
  assert.equal(mapped.identifier.value, 'LEG-1001');
  assert.equal(mapped.identifier.issuer, 'LEGACY_EHR_CSV');
  assert.equal(mapped.identifier.mappingVersion, 'v1.0.0');
  assert.equal(mapped.identifier.batchId, 'batch-01');
});

test('7. CDM mapping rejects row with invalid date of birth', () => {
  const mapped = mapCsvRowToCanonical({
    legacy_id: 'LEG-1004',
    full_name: 'Pedro Penduko',
    date_of_birth: 'not-a-valid-date',
    contact: '+639171112222',
  });
  assert.equal(mapped.status, 'REJECTED');
  assert.match(mapped.reason, /Invalid date_of_birth/);
});
