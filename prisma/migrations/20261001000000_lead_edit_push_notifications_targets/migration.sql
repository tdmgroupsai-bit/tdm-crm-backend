-- AlterEnum
ALTER TYPE "LeadActivityType" ADD VALUE 'DETAILS_UPDATED';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationType" ADD VALUE 'LEAD_UPDATED';
ALTER TYPE "NotificationType" ADD VALUE 'LEAD_DELETED';

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "convertedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "pushedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "push_subscriptions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "push_subscriptions_endpoint_key" ON "push_subscriptions"("endpoint");

-- CreateIndex
CREATE INDEX "push_subscriptions_userId_idx" ON "push_subscriptions"("userId");

-- CreateIndex
CREATE INDEX "leads_assignedToId_convertedAt_idx" ON "leads"("assignedToId", "convertedAt");

-- CreateIndex
CREATE INDEX "notifications_pushedAt_createdAt_idx" ON "notifications"("pushedAt", "createdAt");

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill: everything already in the bell counts as dispatched, so turning
-- push on doesn't replay old notifications to people's devices.
UPDATE "notifications" SET "pushedAt" = "createdAt" WHERE "pushedAt" IS NULL;

-- Backfill: when each converted lead was converted — the latest status change
-- to CONVERTED on its timeline, else its last update.
UPDATE "leads" l
SET "convertedAt" = COALESCE(
  (
    SELECT MAX(a."createdAt")
    FROM "lead_activity_logs" a
    WHERE a."leadId" = l."id"
      AND a."type" = 'STATUS_UPDATED'
      AND a."metadata"->>'newStatus' = 'CONVERTED'
  ),
  l."updatedAt"
)
WHERE l."status" = 'CONVERTED';
