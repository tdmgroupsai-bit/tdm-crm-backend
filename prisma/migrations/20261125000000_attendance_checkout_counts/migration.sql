-- The end-of-day work report as counters (calls, site visits, meetings...).
ALTER TABLE "attendances" ADD COLUMN "checkOutCounts" JSONB;
