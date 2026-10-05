-- CreateEnum
CREATE TYPE "WhatsAppWebhookEventStatus" AS ENUM ('PENDING', 'PROCESSED', 'IGNORED', 'FAILED');

-- AlterTable
ALTER TABLE "whatsapp_integrations" ADD COLUMN     "appSecretEncrypted" TEXT;

-- AlterTable
ALTER TABLE "whatsapp_messages" ADD COLUMN     "mediaError" TEXT,
ADD COLUMN     "mediaFileName" TEXT,
ADD COLUMN     "mediaSize" INTEGER,
ADD COLUMN     "mediaStorageKey" TEXT,
ADD COLUMN     "phoneNumberId" TEXT,
ADD COLUMN     "rawPayload" JSONB;

-- CreateTable
CREATE TABLE "whatsapp_webhook_events" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "signatureValid" BOOLEAN,
    "object" TEXT,
    "phoneNumberId" TEXT,
    "eventType" TEXT NOT NULL,
    "rawPayload" JSONB NOT NULL,
    "processingStatus" "WhatsAppWebhookEventStatus" NOT NULL DEFAULT 'PENDING',
    "errorMessage" TEXT,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "whatsapp_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_thread_reads" (
    "userId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "lastReadAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_thread_reads_pkey" PRIMARY KEY ("userId","leadId")
);

-- CreateIndex
CREATE INDEX "whatsapp_webhook_events_organizationId_receivedAt_idx" ON "whatsapp_webhook_events"("organizationId", "receivedAt");

-- CreateIndex
CREATE INDEX "whatsapp_webhook_events_processingStatus_receivedAt_idx" ON "whatsapp_webhook_events"("processingStatus", "receivedAt");

-- CreateIndex
CREATE INDEX "whatsapp_thread_reads_leadId_idx" ON "whatsapp_thread_reads"("leadId");

-- AddForeignKey
ALTER TABLE "whatsapp_webhook_events" ADD CONSTRAINT "whatsapp_webhook_events_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "whatsapp_integrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_thread_reads" ADD CONSTRAINT "whatsapp_thread_reads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_thread_reads" ADD CONSTRAINT "whatsapp_thread_reads_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

