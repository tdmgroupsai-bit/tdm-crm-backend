-- A lead's plot size can now be a range: "plotSizeSqFt" stays the single
-- size (or the low end), "plotSizeMaxSqFt" is the high end. NULL on every
-- existing lead — they keep their single size.

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "plotSizeMaxSqFt" DOUBLE PRECISION;
