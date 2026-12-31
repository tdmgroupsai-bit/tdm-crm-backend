-- CreateEnum
CREATE TYPE "AttendanceLocationSource" AS ENUM ('CHECK_IN', 'PING');

-- AlterTable: check-in location on the attendance row
ALTER TABLE "attendances"
  ADD COLUMN "checkInLat" DOUBLE PRECISION,
  ADD COLUMN "checkInLng" DOUBLE PRECISION,
  ADD COLUMN "checkInAccuracy" DOUBLE PRECISION;

-- CreateTable: periodic location pings for a work day
CREATE TABLE "attendance_location_pings" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "attendanceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" "AttendanceLocationSource" NOT NULL DEFAULT 'PING',
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "accuracy" DOUBLE PRECISION,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_location_pings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "attendance_location_pings_attendanceId_capturedAt_idx" ON "attendance_location_pings"("attendanceId", "capturedAt");
CREATE INDEX "attendance_location_pings_userId_capturedAt_idx" ON "attendance_location_pings"("userId", "capturedAt");
CREATE INDEX "attendance_location_pings_organizationId_capturedAt_idx" ON "attendance_location_pings"("organizationId", "capturedAt");

-- AddForeignKey
ALTER TABLE "attendance_location_pings" ADD CONSTRAINT "attendance_location_pings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "attendance_location_pings" ADD CONSTRAINT "attendance_location_pings_attendanceId_fkey" FOREIGN KEY ("attendanceId") REFERENCES "attendances"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attendance_location_pings" ADD CONSTRAINT "attendance_location_pings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
