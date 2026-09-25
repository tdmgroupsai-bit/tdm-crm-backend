-- AlterEnum
ALTER TYPE "LeadActivityType" ADD VALUE 'RE_ENQUIRED';

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "phoneNormalized" TEXT;

-- Backfill existing leads so they're matched too. Must stay identical to
-- normalizePhone() in src/modules/lead-ingestion/services/lead-dedup.service.ts:
-- digits only, a leading "00" dropped, then +91 (12 digits) or a trunk 0
-- (11 digits) stripped down to the 10-digit number.
UPDATE "leads" AS l
SET "phoneNormalized" = CASE
    WHEN n."digits" ~ '^91[0-9]{10}$' THEN substring(n."digits" FROM 3)
    WHEN n."digits" ~ '^0[0-9]{10}$' THEN substring(n."digits" FROM 2)
    ELSE NULLIF(n."digits", '')
  END
FROM (
  SELECT "id", regexp_replace(regexp_replace("phone", '[^0-9]', '', 'g'), '^00', '') AS "digits"
  FROM "leads"
) AS n
WHERE l."id" = n."id";

-- CreateIndex
CREATE INDEX "leads_organizationId_phoneNormalized_idx" ON "leads"("organizationId", "phoneNormalized");
