-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'LEAD_CAPTURED';
ALTER TYPE "NotificationType" ADD VALUE 'LEAD_ASSIGNED';

-- AlterTable
-- Existing users start "caught up" (defaults to now), so the Leads dot only
-- lights up for leads that arrive after this migration.
ALTER TABLE "users" ADD COLUMN     "leadsSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "leadId" TEXT;

-- CreateIndex
CREATE INDEX "notifications_leadId_idx" ON "notifications"("leadId");

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE SET NULL ON UPDATE CASCADE;
