-- CreateEnum
CREATE TYPE "WhatsAppBroadcastStatus" AS ENUM ('QUEUED', 'SENDING', 'COMPLETED', 'CANCELLED', 'FAILED');

-- CreateEnum
CREATE TYPE "WhatsAppBroadcastRecipientStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED');

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "whatsappOptedOut" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "whatsappOptedOutAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "whatsapp_broadcasts" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "templateLanguage" TEXT NOT NULL,
    "templateCategory" TEXT,
    "templateBody" TEXT NOT NULL,
    "template" JSONB NOT NULL,
    "parameters" JSONB NOT NULL,
    "attachBrochure" BOOLEAN NOT NULL DEFAULT false,
    "projectId" TEXT,
    "nextFollowUpInDays" INTEGER,
    "status" "WhatsAppBroadcastStatus" NOT NULL DEFAULT 'QUEUED',
    "lastError" TEXT,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_broadcasts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_broadcast_recipients" (
    "id" TEXT NOT NULL,
    "broadcastId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "toPhone" TEXT,
    "status" "WhatsAppBroadcastRecipientStatus" NOT NULL DEFAULT 'PENDING',
    "skipReason" TEXT,
    "errorMessage" TEXT,
    "messageId" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_broadcast_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "whatsapp_broadcasts_organizationId_createdAt_idx" ON "whatsapp_broadcasts"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "whatsapp_broadcasts_status_idx" ON "whatsapp_broadcasts"("status");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_broadcast_recipients_messageId_key" ON "whatsapp_broadcast_recipients"("messageId");

-- CreateIndex
CREATE INDEX "whatsapp_broadcast_recipients_broadcastId_status_idx" ON "whatsapp_broadcast_recipients"("broadcastId", "status");

-- CreateIndex
CREATE INDEX "whatsapp_broadcast_recipients_leadId_sentAt_idx" ON "whatsapp_broadcast_recipients"("leadId", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_broadcast_recipients_broadcastId_leadId_key" ON "whatsapp_broadcast_recipients"("broadcastId", "leadId");

-- AddForeignKey
ALTER TABLE "whatsapp_broadcasts" ADD CONSTRAINT "whatsapp_broadcasts_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_broadcasts" ADD CONSTRAINT "whatsapp_broadcasts_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_broadcasts" ADD CONSTRAINT "whatsapp_broadcasts_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_broadcast_recipients" ADD CONSTRAINT "whatsapp_broadcast_recipients_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "whatsapp_broadcasts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_broadcast_recipients" ADD CONSTRAINT "whatsapp_broadcast_recipients_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_broadcast_recipients" ADD CONSTRAINT "whatsapp_broadcast_recipients_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "whatsapp_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

