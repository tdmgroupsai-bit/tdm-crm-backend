-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "adSourceId" TEXT;

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "whatsapp_keywords" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "whatsapp_ad_sources" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "adId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL DEFAULT 'ad',
    "headline" TEXT,
    "body" TEXT,
    "sourceUrl" TEXT,
    "projectId" TEXT,
    "mappedById" TEXT,
    "mappedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_ad_sources_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "whatsapp_ad_sources_organizationId_projectId_idx" ON "whatsapp_ad_sources"("organizationId", "projectId");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_ad_sources_organizationId_adId_key" ON "whatsapp_ad_sources"("organizationId", "adId");

-- CreateIndex
CREATE INDEX "leads_adSourceId_idx" ON "leads"("adSourceId");

-- AddForeignKey
ALTER TABLE "leads" ADD CONSTRAINT "leads_adSourceId_fkey" FOREIGN KEY ("adSourceId") REFERENCES "whatsapp_ad_sources"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_ad_sources" ADD CONSTRAINT "whatsapp_ad_sources_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_ad_sources" ADD CONSTRAINT "whatsapp_ad_sources_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_ad_sources" ADD CONSTRAINT "whatsapp_ad_sources_mappedById_fkey" FOREIGN KEY ("mappedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
