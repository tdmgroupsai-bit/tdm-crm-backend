-- Hot platform leads go to Managers, Admin Excel uploads of leads, and
-- project brochures.
--
-- Existing leads keep intakeChannel NULL on purpose: they stay with whoever
-- they are assigned to today and keep the presales allocation rules they
-- were created under. Existing round-robin cursors become PRESALES cursors.

-- CreateEnum
CREATE TYPE "LeadAllocationPool" AS ENUM ('PRESALES', 'MANAGER');

-- CreateEnum
CREATE TYPE "LeadIntakeChannel" AS ENUM ('MANUAL', 'PLATFORM', 'WHATSAPP', 'BULK_UPLOAD');

-- CreateEnum
CREATE TYPE "LeadImportStatus" AS ENUM ('PROCESSING', 'COMPLETED', 'FAILED');

-- DropIndex
DROP INDEX "lead_allocation_states_organizationId_projectId_key";

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "importBatchId" TEXT,
ADD COLUMN     "intakeChannel" "LeadIntakeChannel";

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "brochure_file_name" TEXT,
ADD COLUMN     "brochure_mime_type" TEXT,
ADD COLUMN     "brochure_size_bytes" INTEGER,
ADD COLUMN     "brochure_storage_key" TEXT,
ADD COLUMN     "brochure_token" TEXT,
ADD COLUMN     "brochure_uploaded_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "lead_allocation_states" ADD COLUMN     "pool" "LeadAllocationPool" NOT NULL DEFAULT 'PRESALES';

-- CreateTable
CREATE TABLE "lead_import_batches" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "status" "LeadImportStatus" NOT NULL DEFAULT 'PROCESSING',
    "totalRows" INTEGER NOT NULL,
    "processedRows" INTEGER NOT NULL DEFAULT 0,
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "duplicateCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "issues" JSONB,
    "allocation" JSONB,
    "ignoredColumns" TEXT[],
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "lead_import_batches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lead_import_batches_organizationId_createdAt_idx" ON "lead_import_batches"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "lead_import_batches_status_idx" ON "lead_import_batches"("status");

-- CreateIndex
CREATE INDEX "leads_importBatchId_idx" ON "leads"("importBatchId");

-- CreateIndex
CREATE UNIQUE INDEX "projects_brochure_token_key" ON "projects"("brochure_token");

-- CreateIndex
CREATE UNIQUE INDEX "lead_allocation_states_organizationId_projectId_pool_key" ON "lead_allocation_states"("organizationId", "projectId", "pool");

-- AddForeignKey
ALTER TABLE "leads" ADD CONSTRAINT "leads_importBatchId_fkey" FOREIGN KEY ("importBatchId") REFERENCES "lead_import_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_import_batches" ADD CONSTRAINT "lead_import_batches_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_import_batches" ADD CONSTRAINT "lead_import_batches_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

