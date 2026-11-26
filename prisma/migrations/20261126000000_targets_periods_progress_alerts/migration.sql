-- Targets: more types, Day/Week/Month/Custom periods, more than one target
-- per person, "Add progress" entries with their leads, and alert tracking.

-- New target types and the alert notifications.
ALTER TYPE "TargetMetric" ADD VALUE 'SITE_VISITS';
ALTER TYPE "TargetMetric" ADD VALUE 'MEETINGS';
ALTER TYPE "TargetMetric" ADD VALUE 'NEW_LEADS';
ALTER TYPE "TargetMetric" ADD VALUE 'BOOKINGS';
ALTER TYPE "TargetMetric" ADD VALUE 'SALES_AMOUNT';

ALTER TYPE "NotificationType" ADD VALUE 'TARGET_BEHIND';
ALTER TYPE "NotificationType" ADD VALUE 'TARGET_MISSED';
ALTER TYPE "NotificationType" ADD VALUE 'TARGET_WARNING';

CREATE TYPE "TargetPeriodType" AS ENUM ('DAY', 'WEEK', 'MONTH', 'CUSTOM');

-- Periods become a from–to date range. Every existing target is a monthly one.
ALTER TABLE "targets"
  ADD COLUMN "periodType" "TargetPeriodType" NOT NULL DEFAULT 'MONTH',
  ADD COLUMN "startDate" DATE,
  ADD COLUMN "endDate" DATE,
  ADD COLUMN "behindCheckedAt" TIMESTAMP(3),
  ADD COLUMN "missedCheckedAt" TIMESTAMP(3),
  ADD COLUMN "lastWarnedAt" TIMESTAMP(3);

UPDATE "targets"
SET "startDate" = make_date("periodYear", "periodMonth", 1),
    "endDate" = (make_date("periodYear", "periodMonth", 1) + INTERVAL '1 month' - INTERVAL '1 day')::date;

-- Targets already running when this ships don't send a "falling behind" alert, and
-- months that are already over don't send a "missed" one.
UPDATE "targets" SET "behindCheckedAt" = CURRENT_TIMESTAMP
WHERE "startDate" <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date;
UPDATE "targets" SET "missedCheckedAt" = CURRENT_TIMESTAMP
WHERE "endDate" < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date;

ALTER TABLE "targets"
  ALTER COLUMN "startDate" SET NOT NULL,
  ALTER COLUMN "endDate" SET NOT NULL;

DROP INDEX "targets_userId_periodYear_periodMonth_key";
DROP INDEX "targets_organizationId_periodYear_periodMonth_idx";
ALTER TABLE "targets" DROP COLUMN "periodYear", DROP COLUMN "periodMonth";

CREATE UNIQUE INDEX "targets_userId_metric_startDate_endDate_key" ON "targets"("userId", "metric", "startDate", "endDate");
CREATE INDEX "targets_organizationId_startDate_endDate_idx" ON "targets"("organizationId", "startDate", "endDate");
CREATE INDEX "targets_userId_startDate_endDate_idx" ON "targets"("userId", "startDate", "endDate");
CREATE INDEX "targets_endDate_missedCheckedAt_idx" ON "targets"("endDate", "missedCheckedAt");

-- "Add progress" entries and the leads on each.
CREATE TABLE "target_progress_entries" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "amount" INTEGER,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "target_progress_entries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "target_progress_entry_leads" (
    "entryId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,

    CONSTRAINT "target_progress_entry_leads_pkey" PRIMARY KEY ("entryId","leadId")
);

CREATE INDEX "target_progress_entries_targetId_date_idx" ON "target_progress_entries"("targetId", "date");
CREATE INDEX "target_progress_entry_leads_leadId_idx" ON "target_progress_entry_leads"("leadId");

ALTER TABLE "target_progress_entries" ADD CONSTRAINT "target_progress_entries_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "targets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "target_progress_entry_leads" ADD CONSTRAINT "target_progress_entry_leads_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "target_progress_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "target_progress_entry_leads" ADD CONSTRAINT "target_progress_entry_leads_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
