-- Lead improvements (2026-11-24):
--  * lead_handovers: who handed a lead to someone else. They keep view-only
--    access and see it under "Assigned by me". Filled from the existing
--    assignment history below.
--  * lead_interested_projects: extra projects a lead is interested in.
--  * tasks.autoFromLead: To-Do tasks the CRM makes from a lead's next
--    follow-up date or booked site visit.
--  * Project locations are tidied to capitalised words ("KANADIA indore" ->
--    "Kanadia Indore"), the same way the app now saves them.
-- Adds two tables and one column; the only existing rows changed are project
-- locations (capitalisation and spacing only).

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "autoFromLead" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "lead_handovers" (
    "leadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "firstHandedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastHandedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lead_handovers_pkey" PRIMARY KEY ("leadId","userId")
);

-- CreateTable
CREATE TABLE "lead_interested_projects" (
    "leadId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lead_interested_projects_pkey" PRIMARY KEY ("leadId","projectId")
);

-- CreateIndex
CREATE INDEX "lead_handovers_userId_lastHandedAt_idx" ON "lead_handovers"("userId", "lastHandedAt");

-- CreateIndex
CREATE INDEX "lead_interested_projects_projectId_idx" ON "lead_interested_projects"("projectId");

-- AddForeignKey
ALTER TABLE "lead_handovers" ADD CONSTRAINT "lead_handovers_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_handovers" ADD CONSTRAINT "lead_handovers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_interested_projects" ADD CONSTRAINT "lead_interested_projects_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_interested_projects" ADD CONSTRAINT "lead_interested_projects_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill handovers from the assignment history: every person who assigned
-- or reassigned a lead to someone other than themselves.
INSERT INTO "lead_handovers" ("leadId", "userId", "firstHandedAt", "lastHandedAt")
SELECT log."leadId", log."performedById", MIN(log."createdAt"), MAX(log."createdAt")
FROM "lead_activity_logs" log
JOIN "users" u ON u."id" = log."performedById"
WHERE log."type" IN ('ASSIGNED', 'REASSIGNED')
  AND log."performedById" IS NOT NULL
  AND (log."metadata" ->> 'newAssigneeId') IS DISTINCT FROM log."performedById"
GROUP BY log."leadId", log."performedById";

-- Tidy project locations: single spaces, each word capitalised.
UPDATE "projects"
SET "location" = initcap(regexp_replace(btrim("location"), '\s+', ' ', 'g'))
WHERE "location" IS NOT NULL
  AND "location" <> initcap(regexp_replace(btrim("location"), '\s+', ' ', 'g'));
