-- CreateEnum
CREATE TYPE "LeadTemperature" AS ENUM ('HOT', 'WARM', 'COLD');

-- CreateEnum
CREATE TYPE "LeadPurpose" AS ENUM ('SELF_USE', 'INVESTMENT', 'RENTAL', 'OTHER');

-- CreateEnum
CREATE TYPE "VisitStatus" AS ENUM ('NOT_SCHEDULED', 'SCHEDULED', 'DONE', 'CANCELLED', 'RESCHEDULED');

-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('NOT_BOOKED', 'BOOKED', 'CANCELLED');

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "bookingProbability" INTEGER,
ADD COLUMN     "bookingStatus" "BookingStatus" DEFAULT 'NOT_BOOKED',
ADD COLUMN     "bookingValue" DECIMAL(14,2),
ADD COLUMN     "lastContactedAt" TIMESTAMP(3),
ADD COLUMN     "leadNumber" SERIAL NOT NULL,
ADD COLUMN     "leadTemperature" "LeadTemperature",
ADD COLUMN     "lostNurtureReason" TEXT,
ADD COLUMN     "mainObjection" TEXT,
ADD COLUMN     "nextFollowUpAt" TIMESTAMP(3),
ADD COLUMN     "plotSizeSqFt" DOUBLE PRECISION,
ADD COLUMN     "purpose" "LeadPurpose",
ADD COLUMN     "remarks" TEXT,
ADD COLUMN     "siteVisitDate" TIMESTAMP(3),
ADD COLUMN     "visitStatus" "VisitStatus" DEFAULT 'NOT_SCHEDULED';

-- CreateIndex
CREATE UNIQUE INDEX "leads_leadNumber_key" ON "leads"("leadNumber");

-- CreateIndex
CREATE INDEX "leads_organizationId_nextFollowUpAt_idx" ON "leads"("organizationId", "nextFollowUpAt");
