-- CreateEnum
CREATE TYPE "LeadAllocationMode" AS ENUM ('ORG_WIDE', 'PROJECT_WISE');

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "assignedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "leadAllocationMode" "LeadAllocationMode" NOT NULL DEFAULT 'ORG_WIDE';

-- CreateTable
CREATE TABLE "project_presales" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "presalesId" TEXT NOT NULL,
    "assignedById" TEXT,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_presales_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lead_allocation_states" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT,
    "lastAssignedUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lead_allocation_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "project_presales_projectId_idx" ON "project_presales"("projectId");

-- CreateIndex
CREATE INDEX "project_presales_presalesId_idx" ON "project_presales"("presalesId");

-- CreateIndex
CREATE UNIQUE INDEX "project_presales_projectId_presalesId_key" ON "project_presales"("projectId", "presalesId");

-- CreateIndex
CREATE INDEX "lead_allocation_states_organizationId_idx" ON "lead_allocation_states"("organizationId");

-- CreateIndex
CREATE INDEX "lead_allocation_states_projectId_idx" ON "lead_allocation_states"("projectId");

-- CreateIndex
CREATE INDEX "lead_allocation_states_lastAssignedUserId_idx" ON "lead_allocation_states"("lastAssignedUserId");

-- CreateIndex
CREATE UNIQUE INDEX "lead_allocation_states_organizationId_projectId_key" ON "lead_allocation_states"("organizationId", "projectId");

-- CreateIndex
CREATE INDEX "lead_activity_logs_performedById_idx" ON "lead_activity_logs"("performedById");

-- CreateIndex
CREATE INDEX "lead_activity_logs_leadId_type_idx" ON "lead_activity_logs"("leadId", "type");

-- CreateIndex
CREATE INDEX "leads_organizationId_assignedToId_status_idx" ON "leads"("organizationId", "assignedToId", "status");

-- CreateIndex
CREATE INDEX "leads_projectId_status_idx" ON "leads"("projectId", "status");

-- CreateIndex
CREATE INDEX "platform_integrations_organizationId_isActive_idx" ON "platform_integrations"("organizationId", "isActive");

-- CreateIndex
CREATE INDEX "projects_organizationId_isActive_idx" ON "projects"("organizationId", "isActive");

-- CreateIndex
CREATE INDEX "users_organizationId_role_isActive_isDeleted_idx" ON "users"("organizationId", "role", "isActive", "isDeleted");

-- AddForeignKey
ALTER TABLE "project_presales" ADD CONSTRAINT "project_presales_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_presales" ADD CONSTRAINT "project_presales_presalesId_fkey" FOREIGN KEY ("presalesId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_presales" ADD CONSTRAINT "project_presales_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_allocation_states" ADD CONSTRAINT "lead_allocation_states_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_allocation_states" ADD CONSTRAINT "lead_allocation_states_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_allocation_states" ADD CONSTRAINT "lead_allocation_states_lastAssignedUserId_fkey" FOREIGN KEY ("lastAssignedUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
