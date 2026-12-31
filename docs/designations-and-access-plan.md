# Designations, team hierarchy and access control: development plan

Status: draft for review, 2026-12-31. Scope: backend (`nestjs-crm-backend`) and web app (`crm-frontend`). The mobile app is not changed.

## 1. The model in one paragraph

Every person has a **designation** (their rank: MD = 1 … SE = 8) and a **reports-to** person. Together these form a tree. **You see and work on your own subtree**: yourself and everyone below you, however many levels down. Region (set on an RSH) and segment (set on an SSH, inside a region) are labels that people below inherit. **Permissions** decide which actions a designation may take on its subtree. A **system admin** flag, granted only by the Super Admin, lets a company person change anything org-wide without approval. The MD is notified of every change they make.

## 2. Designations (seeded per organization, fixed to these 8 for now)

| Lvl | Code | Name | Territory set here | Gets round-robin leads | Can add people |
|---|---|---|---|---|---|
| 1 | MD | Managing Director | none | no | yes |
| 2 | DIRECTOR | Director | none | no | yes |
| 3 | RSH | Regional Sales Head | Region | no | yes |
| 4 | SSH | Segment Sales Head | Segment | no | yes |
| 5 | SRM | Senior Relationship Manager | inherited | **yes** | yes |
| 6 | RM | Relationship Manager | inherited | **yes** | yes |
| 7 | SSE | Senior Sales Executive | inherited | **yes** | no |
| 8 | SE | Sales Executive | inherited | **yes** | no |

They're stored in a `Designation` table rather than a code enum, so other organizations can define their own later. For now the 8 are seeded and not editable in the UI.

## 3. Rules

### Reporting and vacancies
- A person's manager must be **more senior** (lower level number), but not necessarily exactly one level up. If there is no SSH in a segment, SRMs report directly to the RSH.
- **Vacancy routing.** Anything meant for a designation that is missing in someone's chain (notifications, approvals, reports) goes to the **next senior present** in that chain. It always carries the note *"No Segment Sales Head in <segment>, so this is sent to you directly."* The covering senior also sees a standing banner on their dashboard.

### Adding people
- Allowed for MD, Director, RSH, SSH, SRM and RM (permission `users.create`).
- You can only add someone **below your own level**, reporting to **you or someone in your subtree**.
- Region and segment are **optional** when adding. They can be assigned later. When a manager is chosen, the new person inherits that manager's region and segment.
- Every addition sends an in-app and browser-push notification to **every senior above the new person**. "Added by X" is stored (`createdById`) and shown to all seniors.

### Changing a designation (promotion or demotion)
- Raised by anyone with `users.create` over the person. It becomes an **approval request** with the person's performance snapshot attached: leads, conversions and booking value for the last 3 months, target achievement, and attendance.
- Step 1: the person's **RSH** (or the next senior present). Step 2: **a Director or the MD**. If the MD raises it, it applies immediately.
- A system admin's change applies immediately and notifies the MD.

### Moving people and deactivating
- A move is made by a senior whose subtree contains **both** the old and the new manager (SSH and above).
- They choose either **move with leads**, or **move without leads**, in which case the leads are round-robined across the old team's lead receivers.
- Deactivating someone forces a decision on their open leads: give them to one person, or round-robin them across the team. Their direct reports move up to the deactivated person's manager (the vacancy rule then applies), or to a manager the actor picks.
- Every move, deactivation, designation change and lead redistribution is written to the audit log. Each moved lead also gets a `REASSIGNED` entry on its timeline.

### Leads
- **Allocation:** one plain round-robin pool of active SE, SSE, RM and SRM across the org. The existing project-wise option stays: a project's leads rotate among the people assigned to that project. Smarter region- and segment-based routing comes later.
- **The assignee handles the lead from start to finish.** The old presales/manager split goes away.
- **Takeover:** an SRM or RM can request a lead held by an SE or SSE **in their own subtree**. The **RSH's approval** is enough.
- **Collaborators:** helping on another team's lead is recorded explicitly with `LeadCollaborator`. The collaborator can see and work on that lead and is shown on it in reports, but gets **no conversion credit**.
- **Credit is fixed at conversion.** When a lead is converted we store the owner, their region and segment, and their chain of seniors at that moment. Reports use that snapshot, so later team moves don't shift past results.
- **Export:** only MD, Director and RSH (and the system admin). Everyone else simply doesn't see the export or download buttons. The backend also refuses any export or download endpoint for them.

### System admin
- A flag (`isSystemAdmin`) that only the Super Admin can grant or revoke, from the Organizations screen. It's independent of designation.
- Can do anything in the org, including assigning designations, regions and reporting lines, and settings and integrations, with no approval. Every change notifies the MD.
- The org's current ADMIN account becomes **MD + system admin** in the migration, so nobody gets locked out of settings. The Super Admin can then move the flag to someone else.

## 4. Permission matrix (scope: own / team = subtree / org)

| Permission | MD | Dir | RSH | SSH | SRM | RM | SSE | SE |
|---|---|---|---|---|---|---|---|---|
| leads.view / leads.edit | org | team | team | team | team | team | team | own |
| leads.reassign | org | team | team | team | – | – | – | – |
| leads.takeover.request | – | – | – | – | team | team | – | – |
| leads.import (Excel upload) | org | team | team | team | – | – | – | – |
| leads.export | org | team | team | – | – | – | – | – |
| leads.delete | org | – | – | – | – | – | – | – |
| users.create / users.edit | org | team | team | team | team | team | – | – |
| users.move / users.deactivate | org | team | team | team | – | – | – | – |
| designation.request | org | team | team | team | team | team | – | – |
| approvals.decide | org | team | team (step 1) | – | – | – | – | – |
| regions.manage | org | – | – | – | – | – | – | – |
| segments.manage | org | – | own region | – | – | – | – | – |
| targets.set | org | team | team | team | – | – | – | – |
| leave/attendance approve | direct reports, falling back to the next senior present | | | | | | | |
| reports / team performance | org | team | team | team | team | team | – | – |
| projects.manage | org | org | – | – | – | – | – | – |
| settings & integrations | org | org | – | – | – | – | – | – |

"team" for SSE means the SEs who report to them. The system admin has every permission at org scope.

## 5. Database changes (Prisma)

New models:
- `Designation`: `organizationId, code, name, level, territory (NONE|REGION|SEGMENT), receivesLeads, canAddUsers, permissions String[]`, unique `(organizationId, code)`.
- `Region`: `organizationId, name, createdById, isActive`, unique `(organizationId, name)`.
- `Segment`: `organizationId, regionId, name, createdById, isActive`, unique `(regionId, name)`.
- `UserHierarchy` (closure table): `ancestorId, descendantId, depth`, with primary key `(ancestorId, descendantId)` and an index on `descendantId`. It's **rebuilt for the whole org** in one transaction whenever a reporting line changes. At 200 users that's about 1,600 rows and takes milliseconds, which avoids incremental-update bugs.
- `ApprovalRequest`: `organizationId, type (DESIGNATION_CHANGE|LEAD_TAKEOVER), status (PENDING|APPROVED|REJECTED|CANCELLED), requestedById, subjectUserId?, leadId?, payload Json, reportSnapshot Json?, currentStep`.
- `ApprovalStep`: `requestId, stepNo, approverUserId (resolved at creation, vacancy-aware), routedBecauseMissing (designation code, nullable), decision, comment, decidedAt`.
- `LeadCollaborator`: `leadId, userId, addedById, note`, unique `(leadId, userId)`.

Changes to existing models:
- `User`: add `designationId?`, `regionId?`, `segmentId?`, `isSystemAdmin Boolean @default(false)`, `dateOfJoining?`. `managerId` and `createdById` already exist and are reused.
- `Lead`: conversion snapshot fields `convertedById?`, `convertedRegionId?`, `convertedSegmentId?`, `convertedChainIds String[]`.
- `Project.zone` (free text) gets an optional `regionId`. The text column stays until regions are filled in.
- Enums: add `NotificationType` values `USER_ADDED, APPROVAL_REQUESTED, APPROVAL_DECIDED, TEAM_CHANGED, SYSTEM_ADMIN_CHANGE`, and `UserAuditAction` values `USER_CREATED, DESIGNATION_CHANGED, MANAGER_CHANGED, TEAM_MOVED, DEACTIVATED_WITH_REASSIGNMENT, SYSTEM_ADMIN_GRANTED, SYSTEM_ADMIN_REVOKED`.
- `UserRole` stays as a **derived legacy field** so the mobile app and old tokens keep working: MD, Director and system admin → `ADMIN`; RSH, SSH, SRM and RM → `MANAGER`; SSE and SE → `AGENT`. New code never reads it.

Migration and backfill: the database only holds org admins today, so the backfill seeds 8 designations per org and turns each `ADMIN` into MD + system admin. Nothing else needs mapping.

## 6. Backend architecture

New `access` module (in `src/common/access/`):
- `AccessService`:
  - `can(actor, permission)`
  - `scopeUserIds(actor)`: the subtree IDs, cached per request
  - `leadScopeWhere(actor)`: replaces the internals of `leadVisibilityWhere`, so every caller is fixed at once
  - `assertCanManageUser(actor, targetUserId)`
  - `assertCanCreateAt(actor, designation, managerId)`
- `HierarchyService`: `rebuild(orgId)`, `ancestors(userId)`, `descendants(userId)`, `resolveSenior(userId, designationCode)` → `{ userId, isFallback, missingDesignation }`, which is the vacancy rule.
- `@RequirePermission('leads.export')` decorator and `PermissionGuard`, used alongside the existing `@Roles`, which keeps working for Super Admin routes.
- The JWT strategy loads the user's designation, permissions, region, segment and system-admin flag from the database on each request, with a short in-memory cache. That way a promotion takes effect without logging out, and a token can't carry stale permissions. Tokens keep their current shape.

We're using our own small service instead of CASL, which I mentioned earlier. With fixed designations and a single "subtree" scope rule, a library adds a dependency without saving much code.

New and reworked API:
- `GET /org-chart`: the visible subtree as nested JSON (people, designations, regions, segments, vacancy markers).
- `POST/PATCH /people`, `POST /people/:id/move`, `POST /people/:id/deactivate`. These replace `/managers` (Admin) and `/manager/team-members` (Manager), which stay as thin wrappers until the mobile app is updated.
- `GET/POST /regions` (MD), `GET/POST /regions/:id/segments` (MD, or that region's RSH).
- `POST /approvals` (designation change, lead takeover), `GET /approvals?box=inbox|mine`, `POST /approvals/:id/decide`.
- `POST/DELETE /leads/:id/collaborators`.
- `POST /super-admin/organizations/:id/system-admins/:userId` (grant and revoke).
- `GET /me` gains `designation`, `permissions[]`, `isSystemAdmin`, `region`, `segment` and `coveringFor[]` (vacancy banner), so the web app shows and hides features from this alone.

Services to rework, replacing about 194 hard-coded role checks:
- `lead-ingestion`: `leads.service`, `lead-allocation.service` (one pool, project-wise kept, team-splitting by subtree for Excel uploads, lost-lead reshuffle within team), `lead-import.service`, `lead-notifications.service` (notify the chain, not "all Admins and Managers"), `leads.controller`
- `employee-management`: employees, attendance, leave, targets, activities
- `tasks`, `whatsapp-integration`, `call-tracking`, `platform_IntegrationModule`, `lead-allocation-admin`
- `user-integration` (SuperAdmin users and organizations, org admin managers and projects, Manager), `common/services/user-deletion.service.ts`
- `tdm-ai` (the Claude connector acts as the signed-in user, so it inherits the same scope through `AccessService`)

## 7. Web app (crm-frontend)

- **Permissions hook:** `usePermission('leads.export')` built from `/me`. `nav-config.ts` and `lib/constants.ts` switch from role lists to permissions.
- **Team page (new `/team`, replacing "Managers" and "My Team"):**
  - **Top of the tree:** MD → Directors → RSHs (with a region chip) → segment nodes (with a **+ segment** button on the RSH for the MD and that RSH) → SSH.
  - **Below each person:** **collapsible designation boxes** (Senior RMs, RMs, SSEs, SEs), stacked in order and closed by default. Opening one shows the people in it, with a **+** to add a person of that designation reporting to that person. Only boxes the viewer may add to show a **+**.
  - **Vacancies** appear as a dashed "No SSH" placeholder.
  - **Who sees what:** MD and Directors see the whole tree, everyone else sees their own branch, and SSE and SE don't get the page.
  - **Libraries:** built with the existing Tailwind and framer-motion, with no new library.
- **Add-person modal:** the designation list only shows levels below the actor or the clicked node. Reports-to is limited to valid seniors in the actor's subtree. The region dropdown has **+ add new region** (MD), and the segment dropdown has **+ add new segment** (MD, or that RSH). A new item appears in the list immediately.
- **Person detail:** chain of seniors, "added by", history (audit), and actions: request a designation change, move team (with or without leads), deactivate (with lead reassignment).
- **Approvals page:** an inbox for approvers (designation changes with the performance snapshot, lead takeovers) and "my requests" for requesters.
- **Lead detail:** a collaborators panel, and a **Request takeover** button for SRM and RM.
- **Export:** every `export-csv` / download button is hidden without `leads.export`. That's 8 places: lead sheet, lead uploads, reports, user tabs, and the import modal template.
- **Dashboard:** a vacancy banner for covering seniors. Reports get region and segment filters, conversion numbers use the snapshot, and collaborators are shown.
- **Super Admin, Organizations screen:** grant or revoke system admin per org user.

## 8. Build order

1. **Schema and seed:** new models and fields, migration, backfill (admins → MD + system admin), `HierarchyService.rebuild`. The app still behaves as it does today.
2. **Access core:** `AccessService`, `PermissionGuard`, `/me` permissions, the JWT strategy loading the designation, and the new `leadVisibilityWhere`. Unit tests for the escalation cases: adding at your own level, adding outside your subtree, editing yourself, moving outside your subtree.
3. **People APIs:** org chart, create and edit, move, deactivate, regions and segments, notifications to the whole chain, audit, system-admin grant and revoke.
4. **Approvals:** designation change (2 steps, snapshot) and lead takeover (RSH), vacancy-aware routing.
5. **Leads and allocation:** single round-robin pool, team-scoped upload split and lost-lead reshuffle, collaborators, conversion snapshot, export permission. Then the remaining modules (tasks, attendance, leave, targets, WhatsApp, calls, TDM-AI).
6. **Web UI:** permissions hook and nav, Team tree, add-person modal, person detail, approvals page, lead collaborators and takeover, hidden export, vacancy banner, Super Admin screen, report filters.
7. **Testing:** a seed script that builds a demo org of about 40 people across every level (including one region with no SSH). E2E checks that each designation sees exactly its subtree, plus a manual pass through the tree UI.

## 9. Known limits, to address later

- Hiding the export button stops casual export, but anyone can still see their own team's leads on screen. Phone-number masking and click-to-call for junior designations are a possible later step.
- Region- and segment-based allocation pools are deferred (round-robin for now).
- The mobile app keeps working on the legacy `role` field and old endpoints. It should be moved onto designations in a later phase.

## 10. Implementation status (31 Dec 2026)

Built on `feature/designations-rbac` in both `nestjs-crm-backend` and `crm-frontend`. The mobile app is unchanged.

**Checked**
- Backend: typecheck clean; `npm test` 240 of 241 pass. The one failure, "rejects a split that does not add up", also fails on `main`.
- Frontend: typecheck clean, oxlint 0 errors, production build succeeds.
- End-to-end API run against a scratch database, 58 checks all passing. It covers adding people level by level, chain notifications, tree scope, the vacancy banner, two-step designation approval, moves, deactivation with lead hand-off, lead visibility by branch, collaborators, takeover approved by the RSH, the conversion-credit snapshot, and the export, import and delete permissions.
- Screens viewed in a browser as MD and as SSH: Team tree (wide and phone), Approvals, lead detail with collaborators, Lead Sheet export visibility. No console errors.

**Behaviour changes to be aware of**
- With the default designations only the MD can delete leads (`leads.delete`).
- Excel "send to everyone" now rotates lead by lead across every lead receiver, not an equal share per team.
- RSHs and Directors are notified about every new or edited lead in their tree, which may be noisy.
- SSHs no longer reach the allocation-settings and project-team endpoints (`settings.manage` / `projects.manage`).
- On the Team tree, empty designation boxes show only under SSH and below. At MD, Director and RSH level, people are added with the card's "Add person" button.

**Left for later**
- The lead-allocation settings copy and the WhatsApp project-team message still say "managers" (`test/whatsapp/ad-routing.spec.ts` asserts that text).
- WhatsApp still calls the deprecated `allocateToManager()` alias of `allocate()`.
- Targets and employee reports still count conversions by current assignee. They should use `convertedById` and `convertedChainIds`.
- Some screens still use the old roles:
  - The Excel upload sharing UI and the "By Manager/Admin" labels.
  - The reports summary.
  - The dashboard "Managers" card.
  - The WhatsApp ad-source and project-team counts.
- `ManagersPage` is dead code, because `/managers` now redirects to `/team`.
- Leads:
  - `canRequestTakeover` doesn't hide the button while a request is pending (the request itself is refused).
  - The lead list doesn't mark collaborator rows.
  - Removing a collaborator sends no notification.
  - Upload summaries don't go to the uploader's seniors.
