-- CreateEnum
CREATE TYPE "UserAuditAction" AS ENUM ('ADMIN_CREATED', 'ADMIN_DELETED', 'ADMIN_DEACTIVATED', 'ADMIN_REACTIVATED', 'PASSWORD_RESET');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "deletedAt" TIMESTAMP(3),
ADD COLUMN     "isDeleted" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "user_audit_logs" (
    "id" TEXT NOT NULL,
    "action" "UserAuditAction" NOT NULL,
    "performedById" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "reason" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "user_audit_logs_performedById_idx" ON "user_audit_logs"("performedById");

-- CreateIndex
CREATE INDEX "user_audit_logs_targetUserId_idx" ON "user_audit_logs"("targetUserId");

-- CreateIndex
CREATE INDEX "users_organizationId_isDeleted_idx" ON "users"("organizationId", "isDeleted");

-- AddForeignKey
ALTER TABLE "user_audit_logs" ADD CONSTRAINT "user_audit_logs_performedById_fkey" FOREIGN KEY ("performedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_audit_logs" ADD CONSTRAINT "user_audit_logs_targetUserId_fkey" FOREIGN KEY ("targetUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
