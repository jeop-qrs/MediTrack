# MediTrack — Minimal Vertical Slice POC (`INTE 301`)

## 1. What is MediTrack?

**MediTrack** is an **Integrated Healthcare Information System for Centralized Patient Records and Medication Management**, designed for outpatient clinic operations and aligned with the **Philippine Data Privacy Act of 2012 (RA 10173)**.

It addresses fragmented clinical and administrative operations—paper registration logbooks, unlinked spreadsheets, standalone EHR databases, double-booked appointments, handwritten prescriptions, and unverified patient follow-ups—by consolidating patient identity, scheduling, clinical documentation, e-prescriptions, pharmacy dispensing, and event-driven notifications behind a unified API gateway and Canonical Data Model (CDM).

- **Full Specification:** [Full Architectural Design Document (docs/MediTrack-Documentation.pdf)](docs/MediTrack-Documentation.pdf)

### Academic Project Metadata

| Field | Details |
| --- | --- |
| **Institution** | Polytechnic University of the Philippines – Quezon City |
| **Course** | `INTE 301 – Systems Integration and Architecture 1` |
| **Program & Section** | `BSIT 3-2` |
| **Course Instructor** | Prof. Rosicar E. Escober, PhD, DIT |
| **Date** | December 2026 |
| **Project Members** | Cabarrubias Jr., Panfilo A. · Deniega Jr., Felix A. · Escorel, John Mark B. · Hernandez, Jeoffrey Isaiah L. · Jabaan, Roe Mabli S. |

---

## 2. Summarized AS-IS vs. TO-BE Architecture

The full TO-BE architecture (Sections 2 and 3 of `docs/MediTrack-Documentation.pdf`) transitions the clinic from manual, disconnected workflows to a layered, event-driven microservice architecture:

| Architecture Layer | AS-IS (Current State) | TO-BE (Target Architecture) |
| --- | --- | --- |
| **Business** | Paper registration forms/logbooks, paper appointment calendars, manual phone/in-person booking, handwritten prescriptions, manual pharmacy logbooks, and ad-hoc SMS/phone follow-ups. | Standardized digital clinic workflows: search-first registration (`BR-01`), shared conflict-checked scheduling (`BR-04`, `BR-05`), structured clinical encounters (`BR-07`–`BR-09`), e-prescriptions with explicit dispensing outcomes (`FULL` / `PARTIAL` / `UNAVAILABLE` / `EXCEPTION`, `BR-10`, `BR-11`), and tracked follow-ups (`BR-13`, `BR-14`). |
| **Data** | Fragmented data silos across paper charts, spreadsheets, legacy EHR tables, and pharmacy logs with no shared patient identifier or unified source of truth. | Canonical Data Model (CDM) backed by PostgreSQL 16 with **schema-per-service isolation**, stable internal `patientId` (`BR-03`), external provenance tracking, integration staging/quarantine, encrypted document storage, and append-only audit trails. |
| **Application** | Single on-premise clinic monolith alongside a standalone legacy EHR with one shared UI and no patient self-service. | Domain-aligned microservices (Patient, Appointment, Encounter, Prescription & Pharmacy, Follow-up, Notification, Identity & Access, Audit, and Integration Adapter) serving role-specific Staff Web Workspaces and a conditional Patient Portal. |
| **Technology** | Single on-premise server and clinic workstations with manual software setup, no containerization, no centralized observability, and occasional manual local backups. | Containerized services (Node.js 20 LTS, PostgreSQL 16, RabbitMQ 3.13, Kong API Gateway, Docker Compose v2) with bounded memory limits, automated backups, centralized metrics/logs/traces, CI/CD, and Infrastructure as Code. |
| **Integration** | Point-to-point links with no gateway, message broker, or middleware; clinic staff act as the manual integration layer. | Kong API Gateway (`REST` / `OpenAPI 3.0.3`), scoped internal service lookups, **RabbitMQ 3.13** AMQP pub/sub (`AsyncAPI 3.0.0`) using Transactional Outbox + idempotent consumers + Dead-Letter Queues (DLQ), `Integration Adapter` anti-corruption layer (`BR-18`), `X-Correlation-ID`, and `Idempotency-Key`. |
| **Security** | Shared accounts, weak/unencrypted credentials, no centralized access control, and no audit logs (non-compliant with RA 10173). | Individual accounts, OAuth 2.0 / OIDC JWT authentication at the gateway (HS256 JWT in the POC) + server-side RBAC (`BR-15`, `BR-16`), TLS 1.3 externally, encryption at rest, secrets management (`BR-21`), audit logging (`BR-23`), and synthetic non-production test data (`BR-24`) aligned with RA 10173. |

### Key Architectural Rules Enforced

- **No Automatic Duplicate Merging (`BR-01`):** Incoming patient records are checked by normalized name and date of birth. Potential duplicates return `409 Conflict` (`POSSIBLE_DUPLICATE`) and are routed to the `MANUAL_REVIEW` reconciliation queue for human verification instead of silently merging records.
- **Optimistic Slot Locking (`BR-05`):** Appointment booking reserves slots using an atomic conditional update (`WHERE slot_id = $1 AND is_available = TRUE` incrementing `version`) paired with a `UNIQUE` constraint on `appointment.appointments(slot_id)`, rejecting double-booking with `409 Conflict` (`APPOINTMENT_SLOT_CONFLICT`).
- **Schema-per-Service Isolation:** One PostgreSQL 16 instance hosts four isolated schemas (`patient`, `appointment`, `notification`, `integration`), each accessed strictly through its own dedicated database role (`patient_svc`, `appointment_svc`, `notification_svc`, `integration_svc`).
- **Transactional Outbox Event Delivery:** Appointment creation, slot reservation, idempotency record storage, and `appointment.outbox_events` insertion execute in a single ACID database transaction. An asynchronous outbox relay publishes `appointment.booked` messages to RabbitMQ (`meditrack.events`), populates `published_at`, and feeds an idempotent consumer (`notification.processed_events`) backed by a Dead-Letter Queue (`notification.appointment.booked.dlq`).

---

## 3. POC Scope, Tech Stack & Architecture Map

Per **Section 9** of [docs/MediTrack-Documentation.pdf](docs/MediTrack-Documentation.pdf), this repository implements the **Minimal Vertical Slice Proof of Concept (POC)** using strictly synthetic test data (`legacy-patients.csv` plus seeded baseline records in `db/init.sql`) and simulated notifications (`channel = 'SMS_SIMULATED'`, `status = 'SENT'`, `simulation_only = true`—never falsely claiming `DELIVERED`).

### Hypotheses & Test Cases Covered

| Hypothesis | Scope Validated | Test Cases |
| --- | --- | --- |
| **H1** | Gateway-routed REST appointment booking, patient existence check, idempotency replay, optimistic slot locking, and PostgreSQL persistence. | `TC5` (`201 Created`), `TC6` (`200 OK` replay), `TC7` (`409 Conflict`) |
| **H2** | Reliable asynchronous delivery of `appointment.booked` from the Appointment outbox via RabbitMQ to an idempotent Notification consumer. | `TC8` (`published_at` populated), `TC9` (`SENT\|true` recorded) |
| **H3** | Perimeter JWT verification at Kong Gateway (`401`) and service-level role-based access control (`403` for `patient` role). | `TC2` (`401` missing JWT), `TC3` (`401` invalid signature), `TC4` (`403` RBAC) |
| **H4** | Legacy CSV extraction and CDM transformation with provenance (`mappingVersion`, `batchId`), duplicate review queueing (`BR-01`), and invalid-row rejection. | `TC1` (`ACCEPTED`, `MANUAL_REVIEW`, `REJECTED` in `evidence/import-summary.json`) |
| **H5** | Non-blocking simulated SMS dispatch persisted asynchronously without delaying the synchronous booking transaction. | `TC9` (`notification.delivery_attempts` row with `simulation_only = true`) |

### Container & Port Architecture Map

All runtime services are wired together on the `meditrack-net` Docker bridge network and tuned with explicit memory caps (`1,472 MB` total container limits) for an 8 GB host machine:

| Component | Image / Runtime | Ports | Memory Limit | Responsibility & Endpoints |
| --- | --- | --- | --- | --- |
| **Kong API Gateway** | `kong:3.6` (DB-less; spec references `3.7`) | `127.0.0.1:8000` (Host) → `8000` (Container) | `256m` | Declarative proxy (`kong/kong.yml`) verifying HS256 JWT tokens (`iss: meditrack-poc-issuer`) before routing `/api/v1/patients` and `/api/v1/appointments`, `/api/v1/slots`. |
| **Patient Service** | Node.js 20 Alpine (`services/patient-service`) | `3001` (Internal `expose`) | `128m` | Owns `patient` schema (`patient.patients`, `patient.patient_identifiers`). Serves `/health`, `/api/v1/patients/:id`, `/internal/patients/:id/exists`, and `/internal/patients/import`. |
| **Appointment Service** | Node.js 20 Alpine (`services/appointment-service`) | `3002` (Internal `expose`) | `192m` | Owns `appointment` schema (`slots`, `appointments`, `idempotency_keys`, `outbox_events`). Serves `/health`, `/api/v1/slots`, and `/api/v1/appointments` with RBAC, idempotency, optimistic locking, and outbox relay. |
| **Notification Service** | Node.js 20 Alpine (`services/notification-service`) | `3003` (Internal `expose`) | `128m` | Owns `notification` schema (`processed_events`, `delivery_attempts`). Serves `/health`, consumes `appointment.booked` from `notification.appointment.booked` (with `notification.appointment.booked.dlq` DLQ), and records simulated SMS attempts. |
| **Integration Adapter** | Node.js 20 Alpine (`services/integration-adapter`) | On-demand CLI (`profile: tools`) | `128m` | Owns `integration` schema (`import_batches`, `reconciliation_items`). Parses `legacy-patients.csv`, transforms rows to CDM, calls Patient Service `/internal/patients/import`, and writes `evidence/import-summary.json`. |
| **PostgreSQL 16** | `postgres:16-alpine` | `5432` (Internal `expose`) | `384m` | Single database instance (`meditrack`) partitioned into 4 isolated schemas (`patient`, `appointment`, `notification`, `integration`), initialized and seeded by `db/init.sql`. |
| **RabbitMQ 3.13** | `rabbitmq:3.13-alpine` | `5672` AMQP (Internal `expose`) | `256m` | Topic exchange `meditrack.events`, dead-letter exchange `meditrack.dlx`, and durable queue `notification.appointment.booked`. *(Note: Management UI port `15672` from the architecture doc is not enabled or published in `docker-compose.yml` by default.)* |

---

## 4. Required Tools & Prerequisites

Install the following tools locally before running the POC:

- **Windows PowerShell** (5.1 or newer) — Shell used for all repository setup, container orchestration, and verification commands.
- **Docker Desktop** (Docker Engine + **Docker Compose v2**) — Required to build and run containers, Compose `--wait` healthchecks, and `--profile tools`.
- **Node.js 20 LTS** — Required on the host to run the offline unit test suite (`node --test tests/unit.test.js`) and the smoke test runner (`node .\scripts\smoke-test.mjs`).
- **Git** — Used for cloning and managing the repository.
- **Web Browser** — Optional for viewing RabbitMQ Management UI at `http://localhost:15672` if you switch the `rabbitmq` image in `docker-compose.yml` from `rabbitmq:3.13-alpine` to `rabbitmq:3.13-management-alpine` and publish `15672:15672` (not bound in the default minimal Compose configuration).

---

## 5. Repository Structure (Root Files & Folders Explained)

| Path | Contents | Purpose |
| --- | --- | --- |
| `.env` / `.env.example` | Environment variables | `.env.example` provides template defaults for PostgreSQL schemas/roles, RabbitMQ credentials, `JWT_SECRET`, `JWT_ISSUER`, and `KONG_PROXY_URL`; copied to `.env` for local Compose execution. |
| `README.md` | Documentation | Project overview, architecture summary, POC scope, repository map, and PowerShell execution guide. |
| `docker-compose.yml` | Container orchestration | Defines `postgres`, `rabbitmq`, `patient-service`, `appointment-service`, `notification-service`, `kong`, and the `tools`-profiled `integration-adapter` with healthchecks and `mem_limit` caps on `meditrack-net`. |
| `legacy-patients.csv` | Synthetic CSV input | Contains 4 synthetic legacy records (`LEG-1001`–`LEG-1004`) designed to exercise `ACCEPTED`, `MANUAL_REVIEW` (`BR-01` duplicate match), and `REJECTED` (invalid date of birth) paths in `TC1`. |
| `db/` | `init.sql` | Creates the 4 least-privilege roles and isolated schemas, tables, unique constraints, and seeded baseline synthetic records (`Ana Reyes` and one open slot) on fresh volume initialization. |
| `docs/` | `MediTrack-Documentation.pdf` | Complete 211-page `INTE 301` Architectural Design Document (Sections 1–9 covering AS-IS/TO-BE, CDM, APIs, security, and POC design). |
| `evidence/` | `.gitkeep`, `import-summary.json`, `smoke-results.json` | Output folder for reproducible JSON test evidence generated by `integration-adapter` (`TC1`) and `scripts/smoke-test.mjs` (`TC2–TC9`). |
| `kong/` | `kong.yml` | DB-less declarative Kong configuration defining the HS256 JWT consumer (`meditrack-poc-consumer`), `jwt` plugin settings, and service routes (`/api/v1/patients`, `/api/v1/appointments`, `/api/v1/slots`). |
| `scripts/` | `smoke-test.mjs` | Automated Node.js test script executing `TC2–TC9` against Kong (`127.0.0.1:8000`) and PostgreSQL (`docker compose exec postgres psql`), writing `evidence/smoke-results.json`. |
| `services/` | `appointment-service/`, `integration-adapter/`, `notification-service/`, `patient-service/` | Containerized Node.js 20 microservices and batch adapter, each containing a `Dockerfile`, `package.json`, and `index.js`. |
| `shared/` | `lib.js`, `package.json` | Shared CommonJS helpers for HS256 JWT sign/verify, deterministic UUID generation, name normalization, ISO date validation, CSV parsing, and CDM mapping. |
| `tests/` | `unit.test.js` | Offline `node:test` suite with 7 unit tests validating JWT signing/expiry/signature rejection, deterministic UUIDs, CSV parsing, and CDM valid/invalid row mapping. |

---

## 6. Necessary Commands (Setup, Execution, Verification & Reset)

Run all commands from the repository root in **Windows PowerShell**:

1. **Run offline syntax and unit tests (7 tests):**
   ```powershell
   node --test tests/unit.test.js
   ```

2. **Configure `.env`, build images, and start all healthy core containers:**
   ```powershell
   Copy-Item .env.example .env
   docker compose up -d --build --wait
   docker compose ps
   ```

3. **Run `TC1` (Legacy CSV-to-CDM batch import) and inspect `evidence/import-summary.json`:**
   ```powershell
   docker compose --profile tools run --rm integration-adapter
   Get-Content .\evidence\import-summary.json
   ```

4. **Run `TC2–TC9` (JWT, RBAC, Booking, Idempotency, Slot Conflict, Outbox, Notification) and inspect `evidence/smoke-results.json`:**
   ```powershell
   node .\scripts\smoke-test.mjs
   Get-Content .\evidence\smoke-results.json
   ```

5. **Inspect notification logs and container memory footprint (8 GB hardware budget check):**
   ```powershell
   docker compose logs --no-color notification-service
   docker stats --no-stream
   ```

6. **Reset environment (re-seed database cleanly):**
   Stop all containers and remove the `pgdata` volume so `db/init.sql` re-initializes the schemas and baseline synthetic records on the next startup:
   ```powershell
   docker compose down --volumes
   ```
