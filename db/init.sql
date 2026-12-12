-- MediTrack POC Database Initialization (Separate Schemas & Service Credentials)

CREATE ROLE patient_svc LOGIN PASSWORD 'patient_svc_pass_2026';
CREATE ROLE appointment_svc LOGIN PASSWORD 'appointment_svc_pass_2026';
CREATE ROLE notification_svc LOGIN PASSWORD 'notification_svc_pass_2026';
CREATE ROLE integration_svc LOGIN PASSWORD 'integration_svc_pass_2026';

CREATE SCHEMA patient AUTHORIZATION patient_svc;
CREATE SCHEMA appointment AUTHORIZATION appointment_svc;
CREATE SCHEMA notification AUTHORIZATION notification_svc;
CREATE SCHEMA integration AUTHORIZATION integration_svc;

-- 1. Patient Schema (Owned by Patient Service)
CREATE TABLE patient.patients (
    patient_id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    date_of_birth DATE NOT NULL,
    contact_info JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE patient.patient_identifiers (
    id SERIAL PRIMARY KEY,
    patient_id UUID NOT NULL REFERENCES patient.patients(patient_id),
    value TEXT NOT NULL,
    issuer TEXT NOT NULL,
    mapping_version TEXT,
    batch_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (issuer, value)
);

ALTER TABLE patient.patients OWNER TO patient_svc;
ALTER TABLE patient.patient_identifiers OWNER TO patient_svc;

-- Seed baseline synthetic patient for smoke test
INSERT INTO patient.patients (patient_id, name, normalized_name, date_of_birth, contact_info, status)
VALUES (
    '11111111-1111-4111-8111-111111111111',
    'Ana Reyes',
    'ana reyes',
    '1990-05-15',
    '{"phone":"+639175550101"}'::jsonb,
    'ACTIVE'
);

-- 2. Appointment Schema (Owned by Appointment Service)
CREATE TABLE appointment.slots (
    slot_id UUID PRIMARY KEY,
    clinician_id UUID NOT NULL,
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,
    is_available BOOLEAN NOT NULL DEFAULT TRUE,
    version INT NOT NULL DEFAULT 1
);

CREATE TABLE appointment.appointments (
    appointment_id UUID PRIMARY KEY,
    patient_id UUID NOT NULL,
    slot_id UUID NOT NULL UNIQUE REFERENCES appointment.slots(slot_id),
    status TEXT NOT NULL,
    reason TEXT,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    version INT NOT NULL DEFAULT 1
);

CREATE TABLE appointment.idempotency_keys (
    idempotency_key VARCHAR(64) PRIMARY KEY,
    request_hash TEXT NOT NULL,
    response_status INT NOT NULL,
    response_body JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE appointment.outbox_events (
    event_id UUID PRIMARY KEY,
    event_type TEXT NOT NULL,
    routing_key TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ NULL
);

ALTER TABLE appointment.slots OWNER TO appointment_svc;
ALTER TABLE appointment.appointments OWNER TO appointment_svc;
ALTER TABLE appointment.idempotency_keys OWNER TO appointment_svc;
ALTER TABLE appointment.outbox_events OWNER TO appointment_svc;

-- Seed available slot for booking tests (TC5 - TC7)
INSERT INTO appointment.slots (slot_id, clinician_id, start_time, end_time, is_available, version)
VALUES (
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
    '2026-12-15T09:00:00Z',
    '2026-12-15T09:30:00Z',
    TRUE,
    1
);

-- 3. Notification Schema (Owned by Notification Service)
CREATE TABLE notification.processed_events (
    event_id UUID PRIMARY KEY,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE notification.delivery_attempts (
    message_id UUID PRIMARY KEY,
    event_id UUID NOT NULL UNIQUE,
    correlation_id TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    channel TEXT NOT NULL,
    status TEXT NOT NULL,
    simulation_only BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE notification.processed_events OWNER TO notification_svc;
ALTER TABLE notification.delivery_attempts OWNER TO notification_svc;

-- 4. Integration Schema (Owned by Integration Adapter Service)
CREATE TABLE integration.import_batches (
    batch_id UUID PRIMARY KEY,
    source_file TEXT NOT NULL,
    mapping_version TEXT NOT NULL,
    total_rows INT NOT NULL,
    accepted_count INT NOT NULL,
    review_count INT NOT NULL,
    rejected_count INT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE integration.reconciliation_items (
    item_id UUID PRIMARY KEY,
    batch_id UUID NOT NULL REFERENCES integration.import_batches(batch_id),
    legacy_id TEXT,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL,
    raw_payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE integration.import_batches OWNER TO integration_svc;
ALTER TABLE integration.reconciliation_items OWNER TO integration_svc;
