-- AlterTable
ALTER TABLE "attendances" ADD COLUMN     "checkOutSummary" TEXT;

-- CreateTable
CREATE TABLE "attendance_leads" (
    "attendanceId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_leads_pkey" PRIMARY KEY ("attendanceId","leadId")
);

-- CreateIndex
CREATE INDEX "attendance_leads_leadId_idx" ON "attendance_leads"("leadId");

-- AddForeignKey
ALTER TABLE "attendance_leads" ADD CONSTRAINT "attendance_leads_attendanceId_fkey" FOREIGN KEY ("attendanceId") REFERENCES "attendances"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_leads" ADD CONSTRAINT "attendance_leads_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
