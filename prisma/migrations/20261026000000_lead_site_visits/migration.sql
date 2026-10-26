-- "Site visit done" joins the in-progress stages, and each visit is recorded
-- with one photo. Only adds an enum value and a new table; no existing row
-- changes. Named lead_site_visits so it can't clash with an older
-- "site_visits" table some databases carry.

-- AlterEnum
ALTER TYPE "LeadProgressStage" ADD VALUE 'SITE_VISIT_DONE' AFTER 'SITE_VISIT_SCHEDULED';

-- CreateTable
CREATE TABLE "lead_site_visits" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "projectId" TEXT,
    "projectName" TEXT NOT NULL,
    "clientName" TEXT NOT NULL,
    "visitedAt" TIMESTAMP(3) NOT NULL,
    "clientBy" TEXT NOT NULL,
    "visitBy" TEXT NOT NULL,
    "photoStorageKey" TEXT NOT NULL,
    "photoFileName" TEXT NOT NULL,
    "photoMimeType" TEXT NOT NULL,
    "photoSizeBytes" INTEGER NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lead_site_visits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lead_site_visits_leadId_visitedAt_idx" ON "lead_site_visits"("leadId", "visitedAt");

-- CreateIndex
CREATE INDEX "lead_site_visits_organizationId_visitedAt_idx" ON "lead_site_visits"("organizationId", "visitedAt");

-- AddForeignKey
ALTER TABLE "lead_site_visits" ADD CONSTRAINT "lead_site_visits_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_site_visits" ADD CONSTRAINT "lead_site_visits_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_site_visits" ADD CONSTRAINT "lead_site_visits_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_site_visits" ADD CONSTRAINT "lead_site_visits_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
