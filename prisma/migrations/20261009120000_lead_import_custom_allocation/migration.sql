-- A lead sheet can now be split by numbers the uploader gives each person
-- ("200 to Asha, 300 to Ravi"), on top of the equal-share modes.

-- AlterEnum
ALTER TYPE "LeadImportAllocationMode" ADD VALUE 'CUSTOM';
