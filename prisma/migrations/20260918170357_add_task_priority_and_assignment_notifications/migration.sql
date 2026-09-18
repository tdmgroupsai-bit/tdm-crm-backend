-- CreateEnum
CREATE TYPE "TaskPriority" AS ENUM ('NORMAL', 'URGENT', 'VERY_URGENT', 'TOP_PRIORITY');

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'TASK_ASSIGNED';

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "priority" "TaskPriority" NOT NULL DEFAULT 'NORMAL';

-- CreateIndex
CREATE INDEX "tasks_createdById_userId_idx" ON "tasks"("createdById", "userId");
