/*
  Warnings:

  - You are about to drop the `platform_credentials` table. If the table is not empty, all the data it contains will be lost.

*/
-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LeadSource" ADD VALUE 'MAGIC_BRICKS';
ALTER TYPE "LeadSource" ADD VALUE 'SQUARE_YARDS';
ALTER TYPE "LeadSource" ADD VALUE 'PROP_TIGER';
ALTER TYPE "LeadSource" ADD VALUE 'REAL_ESTATE_INDIA';
ALTER TYPE "LeadSource" ADD VALUE 'MAKAAN';
ALTER TYPE "LeadSource" ADD VALUE 'COMMON_FLOOR';
ALTER TYPE "LeadSource" ADD VALUE 'OLX';
ALTER TYPE "LeadSource" ADD VALUE 'HOME_ONLINE';
ALTER TYPE "LeadSource" ADD VALUE 'TATA_HOUSING';
ALTER TYPE "LeadSource" ADD VALUE 'FACEBOOK';
ALTER TYPE "LeadSource" ADD VALUE 'INSTAGRAM';
ALTER TYPE "LeadSource" ADD VALUE 'META_LEAD_ADS';
ALTER TYPE "LeadSource" ADD VALUE 'META_CLICK_TO_WHATSAPP';
ALTER TYPE "LeadSource" ADD VALUE 'GOOGLE_ADS';
ALTER TYPE "LeadSource" ADD VALUE 'GOOGLE_SEARCH';
ALTER TYPE "LeadSource" ADD VALUE 'GOOGLE_BUSINESS_PROFILE';
ALTER TYPE "LeadSource" ADD VALUE 'YOUTUBE_ADS';
ALTER TYPE "LeadSource" ADD VALUE 'WEBSITE';
ALTER TYPE "LeadSource" ADD VALUE 'WHATSAPP';
ALTER TYPE "LeadSource" ADD VALUE 'PHONE_CALL';
ALTER TYPE "LeadSource" ADD VALUE 'WALK_IN';
ALTER TYPE "LeadSource" ADD VALUE 'CHANNEL_PARTNER';
ALTER TYPE "LeadSource" ADD VALUE 'BROKER';
ALTER TYPE "LeadSource" ADD VALUE 'PROPERTY_CONSULTANT';
ALTER TYPE "LeadSource" ADD VALUE 'REFERRAL';
ALTER TYPE "LeadSource" ADD VALUE 'CUSTOMER_REFERRAL';
ALTER TYPE "LeadSource" ADD VALUE 'EMPLOYEE_REFERRAL';
ALTER TYPE "LeadSource" ADD VALUE 'PROPERTY_EXHIBITION';
ALTER TYPE "LeadSource" ADD VALUE 'PROPERTY_EXPO';
ALTER TYPE "LeadSource" ADD VALUE 'OPEN_HOUSE';
ALTER TYPE "LeadSource" ADD VALUE 'INVESTOR_MEET';
ALTER TYPE "LeadSource" ADD VALUE 'NEWSPAPER';
ALTER TYPE "LeadSource" ADD VALUE 'MAGAZINE';
ALTER TYPE "LeadSource" ADD VALUE 'HOARDING';
ALTER TYPE "LeadSource" ADD VALUE 'BILLBOARD';
ALTER TYPE "LeadSource" ADD VALUE 'RADIO';
ALTER TYPE "LeadSource" ADD VALUE 'TELEVISION';
ALTER TYPE "LeadSource" ADD VALUE 'SMS_CAMPAIGN';
ALTER TYPE "LeadSource" ADD VALUE 'EMAIL_CAMPAIGN';
ALTER TYPE "LeadSource" ADD VALUE 'COLD_CALLING';
ALTER TYPE "LeadSource" ADD VALUE 'EXISTING_DATABASE';
ALTER TYPE "LeadSource" ADD VALUE 'OTHER';

-- DropForeignKey
ALTER TABLE "platform_credentials" DROP CONSTRAINT "platform_credentials_organizationId_fkey";

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "budgetMax" DECIMAL(14,2),
ADD COLUMN     "budgetMin" DECIMAL(14,2),
ADD COLUMN     "city" TEXT,
ADD COLUMN     "message" TEXT,
ADD COLUMN     "projectId" TEXT,
ADD COLUMN     "receivedAt" TIMESTAMP(3),
ADD COLUMN     "unitType" TEXT;

-- DropTable
DROP TABLE "platform_credentials";

-- CreateTable
CREATE TABLE "platform_integrations" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "platform" "LeadSource" NOT NULL,
    "webhookToken" TEXT NOT NULL,
    "webhookSecret" TEXT NOT NULL,
    "rmName" TEXT,
    "rmEmail" TEXT,
    "rmPhone" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastReceivedAt" TIMESTAMP(3),
    "fieldMapping" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_integrations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "platform_integrations_webhookToken_key" ON "platform_integrations"("webhookToken");

-- CreateIndex
CREATE UNIQUE INDEX "platform_integrations_organizationId_platform_key" ON "platform_integrations"("organizationId", "platform");

-- AddForeignKey
ALTER TABLE "platform_integrations" ADD CONSTRAINT "platform_integrations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leads" ADD CONSTRAINT "leads_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;
