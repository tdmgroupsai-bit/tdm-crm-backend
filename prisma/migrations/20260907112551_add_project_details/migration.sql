-- CreateEnum
CREATE TYPE "PlotSizeUnit" AS ENUM ('SQFT', 'SQYD', 'ACRE', 'HECTARE');

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "activePlatforms" "LeadSource"[],
ADD COLUMN     "location" TEXT,
ADD COLUMN     "plotSize" DOUBLE PRECISION,
ADD COLUMN     "plotSizeUnit" "PlotSizeUnit" DEFAULT 'SQFT',
ADD COLUMN     "price" DECIMAL(14,2);
