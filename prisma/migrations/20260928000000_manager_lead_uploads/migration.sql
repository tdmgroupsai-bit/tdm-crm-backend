-- Managers can upload lead sheets too, sharing them with other Managers'
-- teams (collaborators); every uploaded sheet is now kept for the Admin to
-- download. Earlier uploads keep NULL file columns — their file wasn't kept.

-- AlterTable
ALTER TABLE "lead_import_batches" ADD COLUMN     "fileMimeType" TEXT,
ADD COLUMN     "fileSizeBytes" INTEGER,
ADD COLUMN     "fileStorageKey" TEXT;

-- CreateTable
CREATE TABLE "lead_import_collaborators" (
    "batchId" TEXT NOT NULL,
    "managerId" TEXT NOT NULL,

    CONSTRAINT "lead_import_collaborators_pkey" PRIMARY KEY ("batchId","managerId")
);

-- CreateIndex
CREATE INDEX "lead_import_collaborators_managerId_idx" ON "lead_import_collaborators"("managerId");

-- AddForeignKey
ALTER TABLE "lead_import_collaborators" ADD CONSTRAINT "lead_import_collaborators_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "lead_import_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_import_collaborators" ADD CONSTRAINT "lead_import_collaborators_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
