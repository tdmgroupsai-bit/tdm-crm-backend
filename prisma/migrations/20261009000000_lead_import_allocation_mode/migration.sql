-- The uploader of a lead sheet now chooses who gets its leads: every team,
-- or specific Managers (with or without their teams). Earlier uploads keep
-- NULL — they were made before there was a choice.

-- CreateEnum
CREATE TYPE "LeadImportAllocationMode" AS ENUM ('ALL_TEAMS', 'MANAGERS_AND_TEAMS', 'MANAGERS_ONLY');

-- AlterTable
ALTER TABLE "lead_import_batches" ADD COLUMN     "allocationMode" "LeadImportAllocationMode";
