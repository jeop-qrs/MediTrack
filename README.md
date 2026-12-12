# MediTrack POC — Minimal Vertical Slice (INTE 301)

Runnable Proof of Concept matching **Section 9.0** of the MediTrack Systems Integration and Architecture documentation.

## Quick Start (PowerShell)

1. **Verify offline syntax and 7/7 unit tests:**
   ```powershell
   node --test tests/unit.test.js
   ```

2. **Configure environment and start containers:**
   ```powershell
   Copy-Item .env.example .env
   docker compose up -d --build --wait
   ```

3. **Run TC1 (Legacy CSV-to-CDM Import):**
   ```powershell
   docker compose --profile tools run --rm integration-adapter
   ```

4. **Run TC2–TC9 (JWT, RBAC, Booking, Idempotency, Slot Conflict, Outbox, Notification):**
   ```powershell
   node .\scripts\smoke-test.mjs
   ```

5. **Inspect logs & container memory footprint:**
   ```powershell
   docker compose logs --no-color notification-service
   docker stats --no-stream
   ```

## Reset Environment (Re-seed Database)

To stop all containers and wipe the PostgreSQL volume (`pgdata`) so `db/init.sql` re-seeds the initial patient and appointment slot for a clean test run:

```powershell
docker compose down --volumes
```
