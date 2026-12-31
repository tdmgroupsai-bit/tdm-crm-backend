-- CreateEnum
CREATE TYPE "DesignationTerritory" AS ENUM ('NONE', 'REGION', 'SEGMENT');

-- CreateEnum
CREATE TYPE "ApprovalType" AS ENUM ('DESIGNATION_CHANGE', 'LEAD_TAKEOVER');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ApprovalDecision" AS ENUM ('APPROVED', 'REJECTED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationType" ADD VALUE 'USER_ADDED';
ALTER TYPE "NotificationType" ADD VALUE 'APPROVAL_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE 'APPROVAL_DECIDED';
ALTER TYPE "NotificationType" ADD VALUE 'TEAM_CHANGED';
ALTER TYPE "NotificationType" ADD VALUE 'SYSTEM_ADMIN_CHANGE';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "UserAuditAction" ADD VALUE 'USER_CREATED';
ALTER TYPE "UserAuditAction" ADD VALUE 'USER_UPDATED';
ALTER TYPE "UserAuditAction" ADD VALUE 'DESIGNATION_CHANGED';
ALTER TYPE "UserAuditAction" ADD VALUE 'MANAGER_CHANGED';
ALTER TYPE "UserAuditAction" ADD VALUE 'TEAM_MOVED';
ALTER TYPE "UserAuditAction" ADD VALUE 'DEACTIVATED_WITH_REASSIGNMENT';
ALTER TYPE "UserAuditAction" ADD VALUE 'SYSTEM_ADMIN_GRANTED';
ALTER TYPE "UserAuditAction" ADD VALUE 'SYSTEM_ADMIN_REVOKED';

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "convertedById" TEXT,
ADD COLUMN     "convertedChainIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "convertedRegionId" TEXT,
ADD COLUMN     "convertedSegmentId" TEXT;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "dateOfJoining" TIMESTAMP(3),
ADD COLUMN     "designationId" TEXT,
ADD COLUMN     "isSystemAdmin" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "regionId" TEXT,
ADD COLUMN     "segmentId" TEXT;

-- CreateTable
CREATE TABLE "designations" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "territory" "DesignationTerritory" NOT NULL DEFAULT 'NONE',
    "receivesLeads" BOOLEAN NOT NULL DEFAULT false,
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "designations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "regions" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "regions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "segments" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "regionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "segments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_hierarchy" (
    "ancestorId" TEXT NOT NULL,
    "descendantId" TEXT NOT NULL,
    "depth" INTEGER NOT NULL,

    CONSTRAINT "user_hierarchy_pkey" PRIMARY KEY ("ancestorId","descendantId")
);

-- CreateTable
CREATE TABLE "approval_requests" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "type" "ApprovalType" NOT NULL,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" TEXT NOT NULL,
    "subjectUserId" TEXT,
    "toDesignationId" TEXT,
    "leadId" TEXT,
    "reason" TEXT,
    "payload" JSONB,
    "reportSnapshot" JSONB,
    "currentStep" INTEGER NOT NULL DEFAULT 1,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "approval_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_steps" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "stepNo" INTEGER NOT NULL,
    "approverId" TEXT,
    "approverDesignations" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "routedBecauseMissing" TEXT,
    "decision" "ApprovalDecision",
    "decidedById" TEXT,
    "comment" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_steps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lead_collaborators" (
    "leadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "addedById" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lead_collaborators_pkey" PRIMARY KEY ("leadId","userId")
);

-- CreateIndex
CREATE UNIQUE INDEX "designations_organizationId_code_key" ON "designations"("organizationId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "designations_organizationId_level_key" ON "designations"("organizationId", "level");

-- CreateIndex
CREATE UNIQUE INDEX "regions_organizationId_name_key" ON "regions"("organizationId", "name");

-- CreateIndex
CREATE INDEX "segments_organizationId_idx" ON "segments"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "segments_regionId_name_key" ON "segments"("regionId", "name");

-- CreateIndex
CREATE INDEX "user_hierarchy_descendantId_idx" ON "user_hierarchy"("descendantId");

-- CreateIndex
CREATE INDEX "approval_requests_organizationId_status_idx" ON "approval_requests"("organizationId", "status");

-- CreateIndex
CREATE INDEX "approval_requests_requestedById_idx" ON "approval_requests"("requestedById");

-- CreateIndex
CREATE INDEX "approval_requests_subjectUserId_idx" ON "approval_requests"("subjectUserId");

-- CreateIndex
CREATE INDEX "approval_requests_leadId_idx" ON "approval_requests"("leadId");

-- CreateIndex
CREATE INDEX "approval_steps_approverId_idx" ON "approval_steps"("approverId");

-- CreateIndex
CREATE UNIQUE INDEX "approval_steps_requestId_stepNo_key" ON "approval_steps"("requestId", "stepNo");

-- CreateIndex
CREATE INDEX "lead_collaborators_userId_idx" ON "lead_collaborators"("userId");

-- CreateIndex
CREATE INDEX "users_designationId_idx" ON "users"("designationId");

-- CreateIndex
CREATE INDEX "users_regionId_idx" ON "users"("regionId");

-- CreateIndex
CREATE INDEX "users_segmentId_idx" ON "users"("segmentId");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "designations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "regions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_segmentId_fkey" FOREIGN KEY ("segmentId") REFERENCES "segments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "designations" ADD CONSTRAINT "designations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regions" ADD CONSTRAINT "regions_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "segments" ADD CONSTRAINT "segments_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "segments" ADD CONSTRAINT "segments_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "regions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_hierarchy" ADD CONSTRAINT "user_hierarchy_ancestorId_fkey" FOREIGN KEY ("ancestorId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_hierarchy" ADD CONSTRAINT "user_hierarchy_descendantId_fkey" FOREIGN KEY ("descendantId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_toDesignationId_fkey" FOREIGN KEY ("toDesignationId") REFERENCES "designations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "approval_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_approverId_fkey" FOREIGN KEY ("approverId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_collaborators" ADD CONSTRAINT "lead_collaborators_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_collaborators" ADD CONSTRAINT "lead_collaborators_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_collaborators" ADD CONSTRAINT "lead_collaborators_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Backfill (keep in step with DEFAULT_DESIGNATIONS in
-- src/common/access/designations.ts)
-- ---------------------------------------------------------------------------

-- 1. Every existing organization gets the 8 default designations.
INSERT INTO "designations" ("id", "organizationId", "code", "name", "level", "territory", "receivesLeads", "permissions", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, o."id", d.code, d.name, d.level, d.territory::"DesignationTerritory", d.receives, d.perms, NOW(), NOW()
FROM "organizations" o
CROSS JOIN (VALUES
  ('MD', 'Managing Director', 1, 'NONE', false, ARRAY['scope.org','leads.reassign','leads.takeover','leads.import','leads.export','leads.delete','users.manage','users.move','approvals.decide','regions.manage','segments.manage','targets.set','reports.view','team.view','projects.manage','settings.manage']::text[]),
  ('DIRECTOR', 'Director', 2, 'NONE', false, ARRAY['leads.reassign','leads.import','leads.export','users.manage','users.move','approvals.decide','targets.set','reports.view','team.view','projects.manage','settings.manage']::text[]),
  ('RSH', 'Regional Sales Head', 3, 'REGION', false, ARRAY['leads.reassign','leads.import','leads.export','users.manage','users.move','approvals.decide','segments.manage','targets.set','reports.view','team.view']::text[]),
  ('SSH', 'Segment Sales Head', 4, 'SEGMENT', false, ARRAY['leads.reassign','leads.import','users.manage','users.move','targets.set','reports.view','team.view']::text[]),
  ('SRM', 'Senior Relationship Manager', 5, 'NONE', true, ARRAY['leads.takeover','users.manage','reports.view','team.view']::text[]),
  ('RM', 'Relationship Manager', 6, 'NONE', true, ARRAY['leads.takeover','users.manage','reports.view','team.view']::text[]),
  ('SSE', 'Senior Sales Executive', 7, 'NONE', true, ARRAY[]::text[]),
  ('SE', 'Sales Executive', 8, 'NONE', true, ARRAY[]::text[])
) AS d(code, name, level, territory, receives, perms)
ON CONFLICT DO NOTHING;

-- 2. Existing org admins become the Managing Director and system admin (so
--    nobody is locked out of settings; the Super Admin can move the flag).
UPDATE "users" u
SET "designationId" = d."id", "isSystemAdmin" = true
FROM "designations" d
WHERE d."organizationId" = u."organizationId" AND d."code" = 'MD'
  AND u."role" = 'ADMIN' AND u."isDeleted" = false;

-- 3. Any accounts in the older roles get the closest designation, and their
--    legacy role follows it (MANAGER stays MANAGER; sales roles become AGENT).
UPDATE "users" u
SET "designationId" = d."id"
FROM "designations" d
WHERE d."organizationId" = u."organizationId" AND d."code" = 'SSH'
  AND u."role" = 'MANAGER' AND u."designationId" IS NULL;

UPDATE "users" u
SET "designationId" = d."id", "role" = 'AGENT'
FROM "designations" d
WHERE d."organizationId" = u."organizationId" AND d."code" = 'SE'
  AND u."role" IN ('PRESALES', 'POSTSALES', 'AGENT') AND u."designationId" IS NULL;

-- 4. The reporting tree's closure table: every (senior, junior) pair at any
--    distance, plus each user with themself at depth 0.
WITH RECURSIVE chain AS (
  SELECT u."id" AS descendant, u."id" AS ancestor, 0 AS depth
  FROM "users" u
  WHERE u."isDeleted" = false AND u."role" <> 'SUPER_ADMIN'
  UNION ALL
  SELECT c.descendant, p."id", c.depth + 1
  FROM chain c
  JOIN "users" m ON m."id" = c.ancestor
  JOIN "users" p ON p."id" = m."managerId" AND p."isDeleted" = false
  WHERE c.depth < 50
)
INSERT INTO "user_hierarchy" ("ancestorId", "descendantId", "depth")
SELECT ancestor, descendant, MIN(depth) FROM chain GROUP BY ancestor, descendant
ON CONFLICT DO NOTHING;
