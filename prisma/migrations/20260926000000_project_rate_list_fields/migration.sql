-- Rate-list fields for projects (zone, rates, PLC, guideline rate, plot sizes,
-- budget, payment terms, source). Purely additive: no existing column is
-- dropped or altered. The legacy price / plotSize / plotSizeUnit columns are
-- kept, and their values are copied into the new structure at the bottom.

-- CreateEnum
CREATE TYPE "PropertyType" AS ENUM ('PLOT', 'DUPLEX', 'VILLA', 'FLAT', 'COMMERCIAL');

-- CreateEnum
CREATE TYPE "EmChargesStatus" AS ENUM ('AMOUNT', 'NA', 'OTHERS');

-- CreateEnum
CREATE TYPE "PlotSizeMode" AS ENUM ('LIST', 'RANGE');

-- CreateEnum
CREATE TYPE "PaymentTerms" AS ENUM ('FULL_WHITE', 'STANDARD', 'OTHER');

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "basic_rate_max" DECIMAL(12,2),
ADD COLUMN     "basic_rate_min" DECIMAL(12,2),
ADD COLUMN     "budget_is_manual" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "budget_max" DECIMAL(14,0),
ADD COLUMN     "budget_min" DECIMAL(14,0),
ADD COLUMN     "em_charges" DECIMAL(12,2),
ADD COLUMN     "em_charges_note" TEXT,
ADD COLUMN     "em_charges_status" "EmChargesStatus",
ADD COLUMN     "guideline_rate" DECIMAL(12,2),
ADD COLUMN     "guideline_rate_approx" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "guideline_rate_na" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "landmark" TEXT,
ADD COLUMN     "payment_terms" "PaymentTerms",
ADD COLUMN     "plc_max_percent" DECIMAL(5,2),
ADD COLUMN     "plc_min_percent" DECIMAL(5,2),
ADD COLUMN     "plc_na" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "plot_area_max_sqft" DOUBLE PRECISION,
ADD COLUMN     "plot_area_min_sqft" DOUBLE PRECISION,
ADD COLUMN     "plot_size_mode" "PlotSizeMode" NOT NULL DEFAULT 'LIST',
ADD COLUMN     "property_type" "PropertyType" NOT NULL DEFAULT 'PLOT',
ADD COLUMN     "rate_list_date" DATE,
ADD COLUMN     "remarks" TEXT,
ADD COLUMN     "source_agent_name" TEXT,
ADD COLUMN     "zone" TEXT;

-- CreateTable
CREATE TABLE "project_plot_sizes" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "area_sqft" DOUBLE PRECISION NOT NULL,
    "width_ft" DOUBLE PRECISION,
    "length_ft" DOUBLE PRECISION,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "project_plot_sizes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "project_plot_sizes_project_id_idx" ON "project_plot_sizes"("project_id");

-- AddForeignKey
ALTER TABLE "project_plot_sizes" ADD CONSTRAINT "project_plot_sizes_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: the old single plot size becomes the project's first plot-size
-- entry, converted to sq.ft (a missing unit meant SQFT, the old default).
INSERT INTO "project_plot_sizes" ("id", "project_id", "area_sqft", "sort_order")
SELECT
    gen_random_uuid()::text,
    "id",
    ROUND(
        ("plotSize" * CASE COALESCE("plotSizeUnit", 'SQFT')
            WHEN 'SQFT' THEN 1
            WHEN 'SQYD' THEN 9
            WHEN 'ACRE' THEN 43560
            WHEN 'HECTARE' THEN 107639.104
        END)::numeric,
        2
    )::double precision,
    0
FROM "projects"
WHERE "plotSize" IS NOT NULL AND "plotSize" > 0;

-- Backfill: the old price was a lump-sum amount, not a per-sq.ft rate, so it
-- becomes a manually-set budget (min = max) rather than being recomputed.
UPDATE "projects"
SET "budget_min" = ROUND("price"),
    "budget_max" = ROUND("price"),
    "budget_is_manual" = true
WHERE "price" IS NOT NULL AND "price" > 0;
