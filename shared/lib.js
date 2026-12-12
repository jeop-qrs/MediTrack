'use strict';

const crypto = require('node:crypto');

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  return Buffer.from(b64, 'base64').toString('utf8');
}

function signJwt(payload, secret, expiresInSeconds = 300) {
  if (!secret) throw new Error('JWT secret is required');
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    iss: 'meditrack-poc-issuer',
    iat: now,
    exp: now + expiresInSeconds,
    ...payload,
  };
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest();
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') {
    throw new Error('Missing or malformed token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid JWT structure');
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(signingInput).digest()
  );

  const sigBuf = Buffer.from(encodedSignature);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error('Invalid JWT signature');
  }

  const header = JSON.parse(base64UrlDecode(encodedHeader));
  if (header.alg !== 'HS256') {
    throw new Error('Unsupported JWT algorithm');
  }

  const payload = JSON.parse(base64UrlDecode(encodedPayload));
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && payload.exp <= now) {
    throw new Error('JWT token expired');
  }
  return payload;
}

function deterministicPatientId(sourceSystem, externalId) {
  const normalized = `${String(sourceSystem).trim().toLowerCase()}:${String(externalId).trim()}`;
  const hash = crypto.createHash('sha256').update(normalized).digest('hex');
  // Format first 32 hex chars as RFC 4122 version-5-style UUID
  const part1 = hash.slice(0, 8);
  const part2 = hash.slice(8, 12);
  const part3 = '5' + hash.slice(13, 16);
  const variantNibble = ((parseInt(hash[16], 16) & 0x3) | 0x8).toString(16);
  const part4 = variantNibble + hash.slice(17, 20);
  const part5 = hash.slice(20, 32);
  return `${part1}-${part2}-${part3}-${part4}-${part5}`;
}

function normalizeName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function isValidIsoDate(dateStr) {
  if (typeof dateStr !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function parseCsv(csvText) {
  const lines = String(csvText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(',').map((c) => c.trim());
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] !== undefined ? cols[idx] : '';
    });
    rows.push(obj);
  }
  return rows;
}

function mapCsvRowToCanonical(row, options = {}) {
  const sourceSystem = options.sourceSystem || 'LEGACY_EHR_CSV';
  const mappingVersion = options.mappingVersion || 'v1.0.0';
  const batchId = options.batchId || 'local-batch';

  const legacyId = String(row.legacy_id || '').trim();
  const fullName = String(row.full_name || '').trim().replace(/\s+/g, ' ');
  const dob = String(row.date_of_birth || '').trim();
  const contact = String(row.contact || '').trim();

  if (!legacyId || !fullName || !dob) {
    return {
      status: 'REJECTED',
      reason: 'Missing required field (legacy_id, full_name, or date_of_birth)',
    };
  }

  if (!isValidIsoDate(dob)) {
    return {
      status: 'REJECTED',
      reason: `Invalid date_of_birth format or calendar date: ${dob}`,
    };
  }

  const patientId = deterministicPatientId(sourceSystem, legacyId);
  return {
    status: 'VALID',
    patient: {
      patientId,
      name: fullName,
      normalizedName: normalizeName(fullName),
      dateOfBirth: dob,
      contactInfo: contact ? { phone: contact } : {},
    },
    identifier: {
      value: legacyId,
      issuer: sourceSystem,
      mappingVersion,
      batchId,
    },
  };
}

module.exports = {
  signJwt,
  verifyJwt,
  deterministicPatientId,
  normalizeName,
  isValidIsoDate,
  parseCsv,
  mapCsvRowToCanonical,
};
