# Real Estate CRM — Backend

A multi-tenant Real Estate CRM backend built with **NestJS 10** as a modular monolith. It provides authentication & role-based access control, lead capture & allocation from multiple real-estate portals, employee/attendance/leave/target management, task reminders, in-app notifications, and a WhatsApp Business (Meta Cloud API) integration for lead conversations — all scoped per organization (tenant).

## Table of contents

- [What this system does](#what-this-system-does)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [Data model](#data-model)
- [Authentication & authorization](#authentication--authorization)
- [Modules & features](#modules--features)
- [API reference (by module)](#api-reference-by-module)
- [Background jobs](#background-jobs)
- [Environment variables](#environment-variables)
- [Local development](#local-development)
- [Seeded / default accounts](#seeded--default-accounts)
- [Known limitations](#known-limitations)
- [Project docs](#project-docs)
- [Deployment](#deployment)

## What this system does

This backend is the API for a real-estate sales CRM used by multiple independent organizations (tenants) on the same deployment. For each organization it:

1. **Authenticates staff** and enforces a strict role hierarchy (`SUPER_ADMIN → ADMIN → MANAGER → PRESALES / POSTSALES / AGENT`), with JWT access tokens + rotating opaque refresh tokens.
2. **Ingests leads** from 30+ real-estate portals (99acres, MagicBricks, Housing.com, NoBroker, Meta/Google ads, WhatsApp, walk-ins, referrals, etc.) via per-organization webhook URLs, and also supports manual lead entry by staff.
3. **Auto-allocates leads** to presales staff using a fair, concurrency-safe round-robin algorithm, either organization-wide or per-project, with automatic fallback so nothing is ever left unassigned by mistake.
4. **Tracks the full lead lifecycle**: status (NEW → ASSIGNED → IN_PROGRESS → CONVERTED/LOST), temperature, follow-ups, site visits, booking probability/value, and a complete activity timeline per lead.
5. **Manages real-estate projects/properties** and which managers/presales staff are assigned to each.
6. **Runs employee operations**: daily check-in/attendance (with a nightly auto-absent job), leave applications with manager approval, monthly sales targets vs. actuals, and a manager "team rollup" dashboard.
7. **Assigns and tracks tasks** (to-dos, optionally linked to a lead) with priority levels and scheduled reminders.
8. **Delivers in-app notifications** (task reminders, task assignments, new-lead capture, lead allocation) via a polling-friendly REST API.
9. **Connects WhatsApp Business accounts (Meta Cloud API)** per organization so inbound/outbound WhatsApp messages can be sent and received against a lead's chat thread, including Meta's webhook verification handshake.
10. **Exposes interactive Swagger API docs** at `/api/docs` for every endpoint above.

## Tech stack

| Concern | Technology |
|---|---|
| Framework | NestJS 10 (Express platform), TypeScript 5 |
| Database | PostgreSQL 16 |
| ORM / migrations | Prisma 5 (`@prisma/client`) |
| Auth | `@nestjs/jwt` + `passport-jwt` (access tokens), custom opaque refresh tokens, `bcrypt` for password hashing |
| Validation | `class-validator` / `class-transformer` via a global `ValidationPipe` |
| Scheduling | `@nestjs/schedule` (in-process cron) |
| API docs | `@nestjs/swagger` (OpenAPI, served at `/api/docs`) |
| WhatsApp | Meta Graph API (WhatsApp Cloud API) via a custom HTTP client — no third-party SDK |
| Encryption at rest | AES-256-GCM (Node `crypto`) for stored secrets such as WhatsApp access tokens |
| Containerization | Docker (multi-stage `node:20-alpine` build), Docker Compose |

There are **no queues (BullMQ/Redis), no WebSockets/Socket.IO, no file-upload/S3 handling, no outbound email/SMS, and no third-party logging library** in the current codebase — see [Known limitations](#known-limitations).

## Architecture

Single NestJS application ("modular monolith") — one Node process serves the entire API. There is no API gateway prefix (`/api`); all routes are mounted at the root (e.g. `/auth`, `/leads`, `/employees`). Swagger UI itself is the one exception, served at `/api/docs`.

```
src/
├── main.ts                     # bootstrap: CORS, ValidationPipe, exception filter, Swagger, PORT
├── app.module.ts                # wires every feature module + ConfigModule + ScheduleModule
├── common/
│   ├── crypto/                 # AES-256-GCM EncryptionService (secrets at rest)
│   ├── decorators/              # @Roles(), @CurrentUser()
│   ├── filters/                 # global HttpExceptionFilter
│   ├── guards/                  # JwtAuthGuard, RolesGuard
│   └── utils/
├── prisma/                      # global PrismaModule / PrismaService
└── modules/
    ├── user-integration/         # auth, organizations, users, managers, projects
    ├── lead-ingestion/           # leads CRUD, webhook intake, allocation engine
    ├── lead-allocation-admin/    # admin config for the allocation engine
    ├── platform_IntegrationModule/  # per-org lead-source webhook registration
    ├── employee-management/      # attendance, leave, targets, employee profile
    ├── tasks/                     # to-dos with reminders
    ├── notifications/             # in-app notifications + reminder cron
    └── whatsapp-integration/      # WABA connection, webhook, messaging
```

## Data model

Defined in [`prisma/schema.prisma`](prisma/schema.prisma) (PostgreSQL). Key models:

| Model | Purpose |
|---|---|
| `Organization` | Tenant record — plan, status, lead-allocation mode/settings |
| `OrganizationAuditLog` | Audit trail of org lifecycle actions |
| `User` | Staff account — role, credentials, manager hierarchy, soft-delete |
| `UserAuditLog` | Audit trail of admin actions on user accounts |
| `RefreshToken` | Hashed opaque refresh tokens for session rotation |
| `PlatformIntegration` | Per-org webhook config for a lead-source platform |
| `Lead` | Core CRM lead record — contact info, source, status, assignment, follow-up/site-visit/booking |
| `LeadActivityLog` | Timeline of actions on a lead (created/status-changed/assigned/reassigned/note) |
| `Project` | A real-estate project/property |
| `ProjectManager` / `ProjectPresales` | Join tables — which managers/presales staff are tied to a project |
| `LeadAllocationState` | Round-robin cursor ("who was assigned last") per organization/project scope |
| `LeaveRequest` | Employee leave application + approval workflow |
| `Attendance` | One row per user per calendar day (check-in/out, status) |
| `Target` | Monthly target (calls or conversions) per employee |
| `WhatsAppIntegration` | One connected WhatsApp Business number per org (encrypted access token) |
| `WhatsAppMessage` | Inbound/outbound WhatsApp message log, tied to a `Lead` |
| `EmployeeActivity` | Free-form "what I did today" log entry |
| `Task` / `TaskReminder` | Assigned to-do items and their scheduled reminders |
| `Notification` | In-app notification for a user |

Every tenant-owned table carries an `organizationId` for multi-tenant isolation, enforced in the service layer.

## Authentication & authorization

- **Login**: `POST /auth/login` (staff) and `POST /auth/super-admin/login` (platform super-admins only) verify email + bcrypt password hash and issue:
  - a short-lived **JWT access token** (default `15m`), claims: `sub`, `email`, `role`, `organizationId`;
  - an opaque **refresh token** (random bytes, SHA-256 hashed and stored in `RefreshToken`, default `365d`, sliding; rotated on every refresh, and the old token keeps working until its replacement is first used, so a lost refresh reply never logs the user out).
- **Every protected request** sends `Authorization: Bearer <access-token>`; `JwtAuthGuard` verifies it and `RolesGuard` checks the route's `@Roles(...)` metadata against `request.user.role`.
- **Role hierarchy & account provisioning** (`UsersService.CREATION_MATRIX`):

  ```
  SUPER_ADMIN → ADMIN → MANAGER → PRESALES / POSTSALES / AGENT
  ```

  A role can only create the role directly below it (e.g. an `ADMIN` can create `MANAGER`s but not other `ADMIN`s or `AGENT`s directly).
- **Multi-tenant isolation**: every new record inherits the acting user's `organizationId`; cross-tenant lookups return `404 Not Found` rather than `403`, so tenant existence is never leaked.
- **Manager scoping**: managers can only see/manage their own direct reports (`User.managerId`).
- **Webhook auth (no JWT)**: inbound lead and WhatsApp webhooks can't send a bearer token, so they're protected instead by an unguessable per-integration URL segment:
  - `POST /webhooks/leads/:token` (+ optional `x-webhook-secret` header, checked when supplied)
  - `GET|POST /webhooks/whatsapp/:slug` (+ Meta's `hub.verify_token` handshake on the `GET` subscription check)
- **Secrets at rest**: WhatsApp access tokens are encrypted with AES-256-GCM (`CREDENTIALS_ENCRYPTION_KEY`) before being stored.

Full design notes: [`docs/user-integration.md`](docs/user-integration.md).

## Modules & features

### 1. User Integration — auth, organizations, users, managers, projects
Login/refresh/logout, super-admin tenant management (`Organization` CRUD, suspend/reactivate), user CRUD scoped by the creation matrix, manager self-service team management, and admin management of Managers and Projects. Every role in an organization can view projects; only Admins change them. A project can carry one **brochure** (PDF/JPG/PNG/WEBP, up to 25 MB, type checked from the file's bytes), stored on disk under `UPLOADS_DIR` and served without login from an unguessable link (`GET /public/brochures/:token`) so staff can send it to customers on WhatsApp. See [`docs/user-integration.md`](docs/user-integration.md).

### 2. Lead Ingestion — capture and lifecycle
- Manual entry (`POST /leads/manual`), portal ingestion (`POST /leads/portal-ingest`, `POST /webhooks/leads/:token`), and Admin **Excel/CSV upload** (`POST /leads/import`).
- Dedupes inbound leads on `[source, sourceLeadId]`; always persists the raw payload even if it can't be structured.
- Full lifecycle: assignment, status transitions, follow-ups, bulk "lost lead" reshuffling, team performance reporting.
- Every lead records how it came in (`Lead.intakeChannel`), which decides who handles it:
  - `PLATFORM` (portal/ad webhooks) — a **hot lead**: marked `HOT` and allocated straight to a **Manager**, rotating across every active Manager. It can only be reassigned to a Manager, and if lost it moves to another Manager.
  - `BULK_UPLOAD` (Admin Excel upload) — shared **equally across the Managers' presales teams** whatever their size, rotating within each team; the lead records which Admin provided it (`LeadImportBatch`).
  - `MANUAL` / `WHATSAPP` — the presales allocation engine below.
  - Leads from before this field existed have no channel and keep the presales rules.
- **Lead allocation engine**: true round-robin with a persisted cursor (`LeadAllocationState`, one per pool: `PRESALES` or `MANAGER`), safe under concurrent webhook traffic via a Postgres row lock inside a transaction. Presales allocation supports two modes:
  - `ORG_WIDE` — rotates every active `PRESALES` user in the org.
  - `PROJECT_WISE` — rotates only the `PRESALES` users assigned to the lead's project (`ProjectPresales`); automatically falls back to the org-wide pool if the project has no one assigned, so leads are never silently left unassigned.

  Full algorithm write-up: [`LEAD_ALLOCATION_SUMMARY.txt`](LEAD_ALLOCATION_SUMMARY.txt).
- **Excel upload**: the file (`.xlsx` or `.csv`, up to 10 MB / 5,000 rows) is checked straight away, then its rows import in the background while the Admin's screen polls `GET /leads/imports/:id` for progress. Columns match the Lead Sheet (only Customer Name and Mobile No. are required; `GET /leads/import/template` downloads a blank sheet). Numbers already in the CRM are skipped, an unusable optional value is left blank with a warning, and the per-row outcome is reported back. Imports run in-process, so one cut off by a restart is marked failed at startup.

### 3. Lead Allocation Admin
Per-organization configuration surface for the allocation engine above: switch `ORG_WIDE`/`PROJECT_WISE`, toggle autopilot and lost-lead auto-reallocation, and manage which presales staff are tied to which project.

### 4. Platform Integrations
Lets an org admin register a webhook integration per lead-source platform (99acres, MagicBricks, etc.), generating a unique `webhookToken`/`webhookSecret` and the full webhook URL (built from `WEBHOOK_BASE_URL`) to paste into that portal's lead-notification settings. Optional per-integration field mapping for portals with non-standard payload shapes.

### 5. Employee Management
Attendance (self check-in/out + nightly auto-absent job), leave requests with manager approval (which back-fills attendance as `ON_LEAVE`), monthly targets (calls or conversions) vs. live actuals, employee profile (phone/photo/employee code), and a manager "team rollup" combining attendance + lead snapshot + target progress per direct report. Full design notes, including explicit call-tracking scope decisions: [`docs/employee-management.md`](docs/employee-management.md).

### 6. Tasks
Personal or assigned to-dos, optionally linked to a `Lead`, with priority levels (`NORMAL`/`URGENT`/`VERY_URGENT`/`TOP_PRIORITY`), due dates, and offset-based reminders (e.g. "1 day + 6 hours before due").

### 7. Notifications
In-app notifications (`TASK_REMINDER`, `TASK_ASSIGNED`, `LEAD_CAPTURED`, `LEAD_ASSIGNED`, `GENERIC`). Task reminders come from a background job that scans due `TaskReminder`s every 5 minutes. Every new lead (portal webhook, WhatsApp, manual entry) sends `LEAD_CAPTURED` to the org's active Admins and Managers, and whoever the lead is allocated to — auto-allocation, manual (re)assignment, or a lost-lead reshuffle — gets `LEAD_ASSIGNED`; both link to the lead (`leadId`). Separately, `GET /leads/unseen-count` counts leads that arrived since the user last opened the Leads list (`User.leadsSeenAt`, reset by `PATCH /leads/seen`) to drive the "new leads" dot on the Leads nav item. REST-only — no push/email/SMS delivery.

### 8. WhatsApp Integration
Connects an organization's WhatsApp Business Account (Meta Cloud API) — stores an encrypted access token, exposes Meta's webhook verification handshake, receives inbound messages/status callbacks, and lets staff send/read WhatsApp messages against a lead's chat thread (`WhatsAppMessage`, tracked through `QUEUED → SENT → DELIVERED → READ / FAILED`).

## API reference (by module)

All endpoints are namespaced at the application root (no `/api` prefix). Full interactive reference: `GET /api/docs` (Swagger UI) once the app is running.

<details>
<summary><strong>Auth &amp; users</strong> (<code>user-integration</code>)</summary>

| Method | Path | Notes |
|---|---|---|
| POST | `/auth/login` | Staff login (blocks `SUPER_ADMIN`) |
| POST | `/auth/super-admin/login` | Super-admin-only login |
| POST | `/auth/refresh` | Rotate refresh token |
| POST | `/auth/logout` | Revoke refresh token |
| POST | `/organizations` | Create tenant (`SUPER_ADMIN`) |
| GET/PUT/PATCH/DELETE | `/organizations[/:id]` | Tenant CRUD, suspend/reactivate (`SUPER_ADMIN`) |
| POST | `/organizations/:id/admin` | Create an org's first `ADMIN` |
| POST/GET | `/users` | Create/list users (creation-matrix enforced) |
| GET | `/users/:id` | Get a user (scoped) |
| PATCH | `/users/:id/deactivate` | Soft-deactivate |
| POST/GET/PATCH/DELETE | `/managers[/:id]` | Admin manages Manager accounts |
| PATCH | `/managers/:id/deactivate` / `/reactivate` | |
| POST/GET | `/manager/team-members` | Manager self-service team CRUD |
| GET/PATCH | `/manager/team-members/:id` | |
| POST | `/manager/team-members/:id/projects` | Assign a project to a direct report |
| PATCH | `/manager/leads/:leadId/assign` | Manager reassigns a lead |
| POST/GET/PATCH/DELETE | `/projects[/:id]` | Admin manages Projects; `GET` open to every role in the org |
| POST/DELETE | `/projects/:id/brochure` | Upload/replace or remove the brochure (Admin, multipart `file`) |
| GET | `/public/brochures/:token` | **Public** — the brochure behind a shareable link (`?download=1` to download) |
| POST/GET/DELETE | `/projects/:id/managers[/:managerId]` | Assign/remove managers on a project |

</details>

<details>
<summary><strong>Leads</strong> (<code>lead-ingestion</code>, <code>lead-allocation-admin</code>, <code>platform_IntegrationModule</code>)</summary>

| Method | Path | Notes |
|---|---|---|
| POST | `/leads/manual` | Manual lead entry |
| POST | `/leads/portal-ingest` | Legacy/secondary portal ingest (hot lead → Manager) |
| POST | `/webhooks/leads/:token` | **Public** — real portal webhook intake (hot lead → Manager) |
| POST | `/leads/import` | Admin Excel/CSV upload (multipart `file`); rows import in the background |
| GET | `/leads/imports/:id` | Upload progress and per-row outcome |
| GET | `/leads/import/template` | Blank upload sheet (`.xlsx`) |
| PATCH | `/leads/:id/assign` | Manual assignment (hot leads: Managers only) |
| PATCH | `/leads/:id/status` | Status transition |
| PATCH | `/leads/:id/follow-up` | Schedule/update follow-up |
| POST | `/leads/lost/shuffle` | Bulk reshuffle lost leads |
| GET | `/leads/team-performance` | Team performance report |
| GET | `/leads/unseen-count` | Leads new since the caller last opened the list (nav dot) |
| PATCH | `/leads/seen` | Mark the Leads list as seen (clears the nav dot) |
| GET | `/leads[/:id]` | List/filter, get one |
| GET/PATCH | `/lead-allocation/settings` | Allocation mode/settings |
| PATCH | `/lead-allocation/autopilot` | Toggle auto-allocation |
| PATCH | `/lead-allocation/lost-lead-reallocation` | Toggle auto-reallocation of lost leads |
| POST/GET/DELETE | `/lead-allocation/projects/:projectId/presales[/:presalesId]` | Manage project presales pool |
| POST/GET/PATCH/DELETE | `/platform-integrations[/:id]` | Register/manage a portal webhook integration |
| POST | `/platform-integrations/:id/reveal-secret` | Reveal webhook secret |

</details>

<details>
<summary><strong>Employee management</strong></summary>

| Method | Path | Notes |
|---|---|---|
| POST | `/attendance/check-in` / `/check-out` | Self check-in/out |
| GET | `/attendance/today` / `/me` / `/team` / `/org` / `/:employeeId` | Attendance views |
| POST | `/activities` | Log a daily activity |
| GET | `/activities/me` / `/team` / `/org` / `/report` / `/:employeeId` | Activity views |
| POST | `/leave/apply` | Apply for leave |
| GET | `/leave/me` / `/team/pending` / `/org` | Leave views |
| PATCH | `/leave/:id/approve` / `/reject` | Manager/admin decision |
| PUT | `/targets` | Set a monthly target |
| GET | `/targets/me` / `/team` | Target progress |
| GET | `/employees/team-summary` / `/team-rollup` | Manager dashboards |
| PATCH | `/employees/me/profile` | Self profile update |
| GET | `/employees/:id/summary` / `/profile` | Scoped views |
| PATCH | `/employees/:id/employee-code` | Assign employee code |

</details>

<details>
<summary><strong>Tasks &amp; notifications</strong></summary>

| Method | Path | Notes |
|---|---|---|
| POST | `/tasks` | Create task |
| GET | `/tasks/me` / `/assigned-by-me` / `/:id` | Views |
| PATCH | `/tasks/:id` / `/:id/complete` | Update/complete |
| DELETE | `/tasks/:id` | Delete |
| GET | `/notifications` / `/unread-count` | List |
| PATCH | `/notifications/:id/read` / `/read-all` | Mark read |

</details>

<details>
<summary><strong>WhatsApp integration</strong></summary>

| Method | Path | Notes |
|---|---|---|
| POST/GET/PATCH/DELETE | `/integrations/whatsapp` | Connect/manage a WABA |
| POST | `/integrations/whatsapp/reveal-verify-token` | Reveal verify token |
| POST | `/integrations/whatsapp/enable` | Enable |
| GET/POST | `/webhooks/whatsapp/:slug` | **Public** — Meta verification + inbound events |
| GET | `/whatsapp/inbox` | Inbox listing |
| GET/POST | `/leads/:leadId/whatsapp/messages` | Chat thread for a lead |

</details>

## Background jobs

Both run **in-process** via `@nestjs/schedule` — there is no external queue. A multi-instance/clustered deployment would double-fire these unless only one instance runs them (see [Deployment](DEPLOYMENT.md)).

| Job | Schedule | Purpose |
|---|---|---|
| Auto-absent marking | `55 23 * * *` (Asia/Kolkata) | Marks any active user with no attendance row and no approved leave as `ABSENT` |
| Reminder → notification | `*/5 * * * *` | Scans due `TaskReminder`s and creates in-app `Notification` rows |

## Environment variables

See [DEPLOYMENT.md](DEPLOYMENT.md#environment-variables-reference) for the full reference with production guidance. Summary:

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `JWT_ACCESS_SECRET` | Yes | Signs JWT access tokens |
| `JWT_ACCESS_EXPIRES_IN` | No (default `15m`) | Access token lifetime |
| `JWT_REFRESH_SECRET` | Reserved | Not currently read by code (refresh tokens are opaque, not JWT) — kept for forward compatibility |
| `JWT_REFRESH_EXPIRES_IN` | No (default `365d`) | Refresh token lifetime (sliding) |
| `PORT` | No (default `3000`) | HTTP listen port |
| `NODE_ENV` | Recommended | `production` in prod |
| `CREDENTIALS_ENCRYPTION_KEY` | Yes | 32-byte AES-256-GCM key (hex/base64) — app **fails to start** without a valid one |
| `WEBHOOK_BASE_URL` | Yes | Public HTTPS base URL used to build lead/WhatsApp webhook URLs shown to admins |
| `CORS_ORIGINS` | Yes | Comma-separated allowed frontend origin(s) |
| `META_GRAPH_API_VERSION` | No (default `v20.0`) | Meta Graph API version for WhatsApp calls |

## Local development

```bash
cd nestjs-crm-backend
npm install                 # postinstall runs `prisma generate` automatically
cp .env.example .env        # if present — otherwise create .env with the variables above
npx prisma migrate dev      # apply migrations to your local database
npm run prisma:seed         # optional: builds, then seeds demo org + accounts
npm run start:dev           # http://localhost:3000, Swagger at /api/docs
```

## Seeded / default accounts

`prisma/seed.ts` creates a demo organization ("Demo Realty Group") with:

| Role | Email | Password |
|---|---|---|
| `SUPER_ADMIN` | `superadmin@demorealty.com` | `SuperAdmin@123` |
| `ADMIN` | `admin@demorealty.com` | `Admin@123` |

These are **demo credentials only** — see [DEPLOYMENT.md](DEPLOYMENT.md#post-deployment-checklist) for rotating/removing them in production.

## Known limitations

- No automated test suite exists yet (no `test/` folder, no Jest config).
- No `/health` endpoint — add one (e.g. `@nestjs/terminus`) before wiring load-balancer/orchestrator health checks.
- No rate limiting, no Helmet, no CSRF protection — intended to sit behind a reverse proxy/WAF.
- No file upload handling (`archiver` is a dependency but not currently wired to any endpoint).
- No WebSockets — all "real-time" features are plain polled REST.
- No outbound email/SMS delivery.
- Background cron jobs run in-process; do not run more than one application instance without addressing this.

## Project docs

- [`docs/user-integration.md`](docs/user-integration.md) — full auth/RBAC/organization design.
- [`docs/employee-management.md`](docs/employee-management.md) — attendance/leave/targets design, decisions, and manual test walkthrough.
- [`LEAD_ALLOCATION_SUMMARY.txt`](LEAD_ALLOCATION_SUMMARY.txt) — lead allocation algorithm deep-dive.

## Deployment

For provisioning a VPS, environment configuration, Docker/Compose usage, reverse proxy + TLS setup, and the production release checklist, see **[DEPLOYMENT.md](DEPLOYMENT.md)**.
