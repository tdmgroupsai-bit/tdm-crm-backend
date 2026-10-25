-- "NPC" joins the stages an in-progress lead can be at. Only adds an enum
-- value; no existing lead changes.

-- AlterEnum
ALTER TYPE "LeadProgressStage" ADD VALUE 'NPC' BEFORE 'OTHER';
