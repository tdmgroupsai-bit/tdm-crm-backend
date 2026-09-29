-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "alternatePhones" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "alternatePhonesNormalized" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateIndex
CREATE INDEX "leads_alternatePhonesNormalized_idx" ON "leads" USING GIN ("alternatePhonesNormalized");
