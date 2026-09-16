# Employee Management Module

## 1. Purpose

The Employee Management module covers everything needed to run day-to-day staff operations on top of the existing `User`/`Lead` data: employee profile fields, daily attendance with self check-in, leave applications with Manager approval, monthly targets with actual-vs-target tracking, and a single-view Manager rollup combining attendance, lead snapshot, and target progress per team member.

Backend module location: `src/modules/employee-management` (extends the pre-existing scaffold — see §9 "What already existed").

Frontend location: `crm-frontend/src/pages/attendance-page.tsx`, `targets-page.tsx`, `profile-page.tsx`, plus a rollup panel added to `team-page.tsx`, and supporting components under `crm-frontend/src/components/attendance/`, `components/targets/`, `components/team/team-rollup-panel.tsx`.

Call tracking (call count per lead, recordings, AI summaries) is **not implemented** — it is explicitly a "coming soon" placeholder throughout this module (see §6).

## 2. Roles this module targets

Only these roles get Employee Management nav items and routes on the frontend, and are meaningful actors in the backend rules below:

| Role | What they can do |
|---|---|
| `MANAGER` | Everything a `PRESALES`/`POSTSALES`/`AGENT` can do for themselves, plus: approve/reject their direct reports' leave, view team attendance for any date, set monthly targets for direct reports, view the team rollup |
| `PRESALES` / `POSTSALES` / `AGENT` | Check in daily, apply for leave, view their own attendance/leave/target history, edit their own phone/photo |
| `ADMIN` / `SUPER_ADMIN` | Not part of this module's day-to-day flows (no check-in, no nav items) — they run the org rather than clock in. They can still be reached indirectly, e.g. `getProfile`/`getSummary` allow `ADMIN`/`SUPER_ADMIN` as privileged viewers of any employee record. |

## 3. Data model

### 3.1 `users` — new columns

| Column | Type | Purpose |
|---|---|---|
| `phone` | `String?` | Contact number, self-edited by the employee |
| `employeeCode` | `String?` | Human-readable ID (e.g. `EMP-0042`), unique per organization, assigned by a Manager/Admin |
| `photoUrl` | `String?` | Avatar URL, self-edited by the employee |

**Joining date is deliberately not a new column.** `User.createdAt` is reused as the joining date everywhere (profile page, `EmployeesService.getProfile`).

### 3.2 `attendances`

Prisma model: `Attendance`. One row per user per calendar day.

| Column | Purpose |
|---|---|
| `id` | UUID primary key |
| `organizationId` | Tenant scope |
| `userId` | The employee this record belongs to |
| `date` | `@db.Date` — the calendar day (no time component) |
| `status` | `AttendanceStatus`: `PRESENT`, `HALF_DAY`, `ON_SITE_VISIT`, `ON_LEAVE`, `ABSENT` |
| `markedBy` | `AttendanceMarkedBy`: `EMPLOYEE` (self check-in), `SYSTEM` (nightly auto-absent job), `MANAGER` (backfilled by a leave approval) |
| `checkInAt` | Timestamp of check-in, null for system/manager-marked rows |
| `leaveRequestId` | Set when this row was created/updated by a leave approval |
| `notes` | Optional free text from check-in |

Constraint: `@@unique([userId, date])` — one attendance row per user per day.

### 3.3 `leave_requests`

Prisma model: `LeaveRequest`.

| Column | Purpose |
|---|---|
| `userId` | The applicant |
| `startDate` / `endDate` | `@db.Date`, inclusive range |
| `reason` | Free text, required |
| `status` | `LeaveStatus`: `PENDING`, `APPROVED`, `REJECTED`, `CANCELLED` (default `PENDING`) |
| `reviewedById` / `reviewedAt` / `reviewComment` | Set when a Manager/Admin approves or rejects |

### 3.4 `targets`

Prisma model: `Target`. One row per user per month.

| Column | Purpose |
|---|---|
| `userId` | The employee the target is for |
| `periodYear` / `periodMonth` | The month this target applies to |
| `metric` | `TargetMetric`: `CALLS` or `CONVERSIONS` (single metric per month — not both at once) |
| `targetValue` | The number to hit |
| `setById` | The Manager who set it |

Constraint: `@@unique([userId, periodYear, periodMonth])` — upserted, not duplicated, when a Manager updates a target for the same month.

### 3.5 Reused, not duplicated

- **Reporting hierarchy**: `User.managerId` / `User.directReports` (already existed).
- **Lead snapshot**: computed live from `Lead.status` grouped by `assignedToId` (already existed via `EmployeesService.getSummary`/`getTeamSummary`).
- **Lead reassignment audit**: `LeadActivityLog` (`ASSIGNED`/`REASSIGNED` types, already existed) — no new audit table was created. Rendered on the lead detail page's activity timeline.

## 4. API endpoints

Base path: `/`. All routes require `Authorization: Bearer <access-token>` and go through `JwtAuthGuard` + `RolesGuard`. Swagger docs at `/api/docs`.

### 4.1 Attendance — `AttendanceController` (`/attendance`)

| Method | Endpoint | Roles | Description |
|---|---|---|---|
| `POST` | `/attendance/check-in` | Any authenticated | Marks today's attendance. Body: `{ dayType: 'PRESENT' \| 'HALF_DAY' \| 'ON_SITE_VISIT', notes? }`. Rejected with `409` if already checked in today, or `400` if the caller is on approved leave today. |
| `GET` | `/attendance/today` | Any authenticated | Caller's own attendance row for today, or `null`. |
| `GET` | `/attendance/me` | Any authenticated | Caller's own history. Query: `from`, `to` (ISO dates, default = start of current month → today). |
| `GET` | `/attendance/team` | `MANAGER` | Direct reports' attendance for one day. Query: `date` (default today). Members with no row are reported as `status: null` for today, or `ABSENT` for a past date with no record. |
| `GET` | `/attendance/:employeeId` | Self, their Manager, or `ADMIN`/`SUPER_ADMIN` | History for a specific employee (same query params as `/me`). `403` if the caller isn't self/manager/privileged. |

### 4.2 Leave — `LeaveController` (`/leave`)

| Method | Endpoint | Roles | Description |
|---|---|---|---|
| `POST` | `/leave/apply` | Any authenticated | Body: `{ startDate, endDate, reason }`. Always created as `PENDING`. |
| `GET` | `/leave/me` | Any authenticated | Caller's own leave request history. |
| `GET` | `/leave/team/pending` | `MANAGER` | Pending requests from direct reports. |
| `PATCH` | `/leave/:id/approve` | `MANAGER`, `ADMIN`, `SUPER_ADMIN` | Sets `APPROVED` and **upserts an `Attendance` row with `status: ON_LEAVE`** for every date in the range. `400` if the request isn't `PENDING`. |
| `PATCH` | `/leave/:id/reject` | `MANAGER`, `ADMIN`, `SUPER_ADMIN` | Sets `REJECTED`. No attendance side effect. |

A Manager/Admin can only approve/reject a request from someone who is actually their direct report (or, for Admin/SuperAdmin, anyone in the org).

### 4.3 Targets — `TargetsController` (`/targets`)

| Method | Endpoint | Roles | Description |
|---|---|---|---|
| `PUT` | `/targets` | `MANAGER` | Body: `{ userId, periodYear, periodMonth, metric, targetValue }`. Upserts — calling it again for the same employee+month updates the existing target. Only works for the Manager's own direct reports. |
| `GET` | `/targets/me` | Any authenticated | Own target vs. actual for a month. Query: `year`, `month` (default: current month). |
| `GET` | `/targets/team` | `MANAGER` | Same, for every direct report. |

Response shape (`TargetProgress`): `{ userId, fullName, periodYear, periodMonth, metric, targetValue, actualValue, callTrackingComingSoon }`.
- For `metric: CONVERSIONS`, `actualValue` is a live count of `Lead` rows with `status: CONVERTED` and `updatedAt` inside that month.
- For `metric: CALLS`, `actualValue` is always `null` and `callTrackingComingSoon: true` — no telephony integration exists, so no number is fabricated.

### 4.4 Employees — `EmployeesController` (`/employees`, extended)

| Method | Endpoint | Roles | Description |
|---|---|---|---|
| `GET` | `/employees/team-summary` | `MANAGER` | *(pre-existing)* Workload/conversions + mocked call metrics per direct report. |
| `GET` | `/employees/team-rollup` | `MANAGER` | **New.** Combines today's attendance status, live lead snapshot (in-progress/converted/lost), and current-month target progress per direct report — the "single view" rollup. |
| `PATCH` | `/employees/me/profile` | Any authenticated | Update own `phone`/`photoUrl`. (Declared before `:id/profile` in the controller so the literal path `me/profile` isn't swallowed by the `:id` route.) |
| `GET` | `/employees/:id/summary` | Self, their Manager, or `ADMIN`/`SUPER_ADMIN` | *(pre-existing)* Lead status breakdown. |
| `GET` | `/employees/:id/profile` | Self, their Manager, or `ADMIN`/`SUPER_ADMIN` | **New.** Full profile: phone, employeeCode, photoUrl, joining date (`createdAt`), manager name, active status. |
| `PATCH` | `/employees/:id/employee-code` | `MANAGER` (own reports only), `ADMIN`, `SUPER_ADMIN` (anyone in org) | **New.** Assign/change an employee code. `409` if the code is already used in the org. |

## 5. Attendance lifecycle

```text
Employee opens dashboard, hasn't checked in today
  -> picks Present / Half-day / On-site-visit
  -> POST /attendance/check-in
  -> Attendance row created: status = chosen type, markedBy = EMPLOYEE, checkInAt = now

Employee never checks in that day
  -> nightly cron (23:55 server time, AttendanceService.markAbsenteesForToday)
  -> every active user with no row for today AND no approved leave covering today
  -> Attendance row created: status = ABSENT, markedBy = SYSTEM

Employee applies for leave for a future/past date range
  -> LeaveRequest created as PENDING
  -> Manager approves
  -> Attendance rows for every date in the range are upserted: status = ON_LEAVE, markedBy = MANAGER
  -> (if the employee later tries to check in for a day already covered by approved leave, check-in is rejected with 400)
```

## 6. Call tracking — explicitly out of scope

Per the original spec, call tracking (calls per lead, recordings, AI summaries) is a "coming soon" feature. Two places reflect this honestly rather than faking data:

1. `EmployeesService.mockCallMetrics()` (pre-existing) — a deterministic mock used only in `/employees/team-summary`, a workload-glance widget. Clearly labeled `totalCallsMock`/`totalTalkTimeMinutesMock` in the response.
2. `TargetsService` — if a Manager sets a `CALLS` target, `/targets/me` and `/targets/team` return `actualValue: null, callTrackingComingSoon: true` instead of inventing a number, because Targets is a performance-facing feature where a fabricated number would mislead a business owner. The frontend renders a "Coming soon" badge in this case (`target-progress-card.tsx`, `team-targets-table.tsx`).

## 7. Frontend map

| Page/route | Who sees it | Key components |
|---|---|---|
| `/attendance` | `MANAGER`, `PRESALES`, `POSTSALES`, `AGENT` | `CheckInCard`, `MyLeaveList` (+ `ApplyLeaveModal`), `AttendanceHistoryList`; Manager also gets tabs for `TeamAttendanceTable` and `LeaveApprovalsList` |
| `/targets` | same roles | `TargetProgressCard`; Manager also gets `TeamTargetsTable` (+ `SetTargetModal`) |
| `/profile` | same roles | Self-service profile page: readonly role/manager/joining-date/employee-code, editable phone/photo |
| `/team` (existing, Manager-only) | `MANAGER` | New `TeamRollupPanel` added above the existing team list |
| Dashboard (`/dashboard`) | staff + manager dashboards | `CheckInCard` embedded for quick daily check-in without leaving the dashboard |
| Team member detail modal (existing, in `/team`) | `MANAGER` | Extended with phone/joining-date display and an employee-code editor |

Role gating lives in `crm-frontend/src/lib/constants.ts` (`EMPLOYEE_MODULE_ROLES`) and is applied both in `router.tsx` (route guards) and `nav-config.ts` (sidebar visibility).

## 8. Decisions made while building this (and why)

These were confirmed with the product owner before implementation:

1. **Leave requires Manager approval** before it shows as "On Leave" — not self-declared/auto-approved. Prevents disputes, matches how the lead-reassignment audit was justified.
2. **Half-day / On-site-visit are self-selected at check-in** (a dropdown), not auto-detected from check-in/check-out timestamps. Simpler for an MVP; no work-hour-threshold configuration needed.
3. **Employee profile fields added**: phone, employee code, photo. **Joining date was intentionally left out** as a separate field — `createdAt` is reused instead.
4. **Targets are single-metric per month** (Calls *or* Conversions, not both at once).

## 9. What already existed (not built in this pass)

- `User.managerId`/`directReports` — reporting hierarchy.
- `Lead`/`LeadStatus`/`LeadActivityLog` — lead lifecycle and assignment/reassignment audit trail (`type: ASSIGNED | REASSIGNED`, `metadata: { previousAssigneeId, newAssigneeId }`), already rendered in the lead detail page's activity timeline.
- `EmployeesController`/`EmployeesService` scaffold with `getSummary`/`getTeamSummary` and the visibility pattern (self / direct manager / `ADMIN`/`SUPER_ADMIN`) that the new endpoints reuse.
- `crm-frontend` conventions: TanStack Query hooks + `query-keys.ts`, `sonner` toasts, Zod + `react-hook-form`, the `Card`/`Modal`/`Badge`/`Tabs` UI kit.

## 10. Known limitations

1. No manager override/correction for a mis-marked attendance day (e.g. system error) — would need a new endpoint if disputes come up in practice.
2. The nightly auto-absent job runs on a fixed cron (`55 23 * * *`, server local time) — not configurable per organization, and doesn't account for weekly offs/holidays.
3. `GET /managers/:id` (pre-existing, unrelated to this module) returns `passwordHash` in the response body — a pre-existing issue noticed during testing, not something this module introduced or fixed.
4. Employee code uniqueness is enforced at the application layer (a `findFirst` check before update), not a DB constraint beyond `@@unique([organizationId, employeeCode])` — a very unlikely race between two simultaneous assignments could still 500 on the DB constraint instead of returning a clean `409`.

## 11. How to verify

### 11.1 One-time setup

1. **Apply the migration** (already run once during development, needed again only on a fresh database):
   ```bash
   cd nestjs-crm-backend
   npx prisma migrate deploy
   npx prisma generate
   ```
2. **Start the backend**:
   ```bash
   npm run start:dev
   ```
   Confirm the log shows routes mapped under `EmployeesController`, `AttendanceController`, `LeaveController`, `TargetsController`, and `Nest application successfully started`.
3. **Start the frontend** (separate terminal):
   ```bash
   cd crm-frontend
   npm run dev
   ```
   Open the printed local URL (e.g. `http://localhost:5174`).
4. **Get a Manager + staff account to test with.** `prisma/seed.ts` only seeds `superadmin@demorealty.com` / `SuperAdmin@123` and `admin@demorealty.com` / `Admin@123` — neither has access to this module's screens. Create test accounts:
   - Log in to the frontend as `admin@demorealty.com`, go to **Managers**, create a Manager (e.g. `manager.demo@demorealty.com`).
   - Log out, log in as that Manager, go to **My Team**, add a team member with role Presales/Postsales/Agent (e.g. `presales.demo@demorealty.com`).

   (Or do both via API: `POST /managers` as Admin, then `POST /manager/team-members` as the Manager — see `docs/user-integration.md` for the request shapes.)

### 11.2 Staff-side walkthrough (log in as the Presales/Postsales/Agent account)

1. Land on **Dashboard** — confirm a "Today's attendance" card is visible with a day-type dropdown and a **Check In** button (you haven't checked in yet).
2. Click **Check In** (leave "Present" selected). Confirm a success toast and the card now shows a green "Present" badge with a check-in time.
3. Go to **Attendance** in the sidebar.
   - "Today's attendance" reflects the same check-in.
   - "This month's attendance" lists today's row.
4. Click **Apply for leave**, fill a future date range and a reason, submit. Confirm it appears under "My leave requests" with a **Pending** badge.
5. Go to **Targets** — with no target set yet, confirm it shows "No target set yet" (not an error).
6. Go to **My Profile** — confirm role, reporting manager, joining date, and (if not yet set) "Employee code: Not assigned yet" are shown correctly. Enter a phone number and save; confirm the success toast and that the value persists on refresh.

### 11.3 Manager-side walkthrough (log in as the Manager account)

1. On the **Dashboard**, confirm the same check-in card appears (Managers mark attendance too) and check in.
2. Go to **My Team** — confirm the new **"Today's team pulse"** panel at the top shows the staff member's attendance status, active/converted lead counts, and "No target set" until you set one.
3. Open that team member's row (existing detail modal) — confirm phone/joining-date are visible, and set an employee code; confirm it saves and later shows up on the employee's own **My Profile** page.
4. Go to **Attendance** — confirm three tabs: **My Attendance**, **Team Attendance**, **Leave Approvals**.
   - **Team Attendance**: shows the staff member's status for today; changing the date picker to a past date with no record shows "No record" (or `ABSENT` if the cron has run).
   - **Leave Approvals**: shows the leave request submitted in §11.2 step 4. Click **Approve**. Confirm the success toast, the request disappears from the pending list, and — back on the staff account — that date range now shows as **On leave** in their attendance history.
5. Go to **Targets** — under "Team targets", click **Set target** for the staff member, choose Conversions, enter a number, save. Confirm:
   - The row updates to show `Conversions: <actual> / <target>`.
   - On the staff account's own **Targets** page, the same target now shows with a progress bar.
6. Repeat step 5 but choose the **Calls (coming soon)** metric instead. Confirm the row shows a "Coming soon" badge instead of a fabricated actual count, on both the Manager's team view and the staff member's own Targets page.

### 11.4 Automated auto-absent check (optional, requires waiting or a manual trigger)

The nightly job (`AttendanceService.markAbsenteesForToday`, cron `55 23 * * *`) marks anyone with no attendance row and no approved leave as `ABSENT`. To verify without waiting for the scheduled time, use the Nest REPL or a short script to invoke the method directly against a test user with no check-in, then confirm a new `Attendance` row appears with `status: ABSENT, markedBy: SYSTEM`.

### 11.5 Regression checks

- Existing lead reassignment audit: open any lead's detail page, reassign it to someone else, confirm the activity timeline shows a "Reassigned" entry with who/when — unaffected by this module's changes.
- Existing `/employees/team-summary` widget on the Manager dashboard still renders workload/mock-calls per team member.

## 12. Source references

- Schema: `prisma/schema.prisma` (`Attendance`, `LeaveRequest`, `Target` models; `AttendanceStatus`, `AttendanceMarkedBy`, `LeaveStatus`, `TargetMetric` enums; `User.phone`/`employeeCode`/`photoUrl`)
- Migration: `prisma/migrations/20260916114207_employee_management_attendance_leave_targets/`
- Module registration: `src/modules/employee-management/employee-management.module.ts`, `src/app.module.ts` (`ScheduleModule.forRoot()`)
- Controllers: `src/modules/employee-management/controllers/{attendance,leave,targets,employees}.controller.ts`
- Services: `src/modules/employee-management/services/{attendance,leave,targets,employees}.service.ts`
- DTOs: `src/modules/employee-management/dto/*.dto.ts`
- Frontend API clients: `crm-frontend/src/api/{attendance,leave,targets,employees}.api.ts`
- Frontend query hooks: `crm-frontend/src/hooks/queries/{use-attendance,use-leave,use-targets,use-employees}.ts`
- Frontend pages: `crm-frontend/src/pages/{attendance-page,targets-page,profile-page}.tsx`
- Frontend components: `crm-frontend/src/components/{attendance,targets}/*`, `crm-frontend/src/components/team/team-rollup-panel.tsx`
- Routing/nav: `crm-frontend/src/router.tsx`, `crm-frontend/src/lib/nav-config.ts`, `crm-frontend/src/lib/constants.ts` (`EMPLOYEE_MODULE_ROLES`)
