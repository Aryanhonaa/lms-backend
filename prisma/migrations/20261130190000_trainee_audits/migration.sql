-- CreateEnum
CREATE TYPE "TraineeAuditType" AS ENUM ('CALL', 'CHAT');

-- CreateEnum
CREATE TYPE "TraineeAuditAttachmentKind" AS ENUM ('RECORDING', 'SCREENSHOT');

-- CreateTable
CREATE TABLE "TraineeAudit" (
    "id" UUID NOT NULL,
    "traineeId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "trainerId" UUID NOT NULL,
    "auditType" "TraineeAuditType" NOT NULL,
    "auditDate" DATE NOT NULL,
    "callDurationSeconds" INTEGER,
    "score" DECIMAL(6,2) NOT NULL,
    "maxScore" DECIMAL(6,2) NOT NULL DEFAULT 100,
    "feedback" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "TraineeAudit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TraineeAuditAttachment" (
    "id" UUID NOT NULL,
    "auditId" UUID NOT NULL,
    "kind" "TraineeAuditAttachmentKind" NOT NULL,
    "fileKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "storageProvider" TEXT NOT NULL DEFAULT 'local',
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TraineeAuditAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TraineeAudit_traineeId_batchId_auditDate_idx" ON "TraineeAudit"("traineeId", "batchId", "auditDate");

-- CreateIndex
CREATE INDEX "TraineeAudit_batchId_idx" ON "TraineeAudit"("batchId");

-- CreateIndex
CREATE INDEX "TraineeAudit_trainerId_idx" ON "TraineeAudit"("trainerId");

-- CreateIndex
CREATE INDEX "TraineeAudit_deletedAt_idx" ON "TraineeAudit"("deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "TraineeAuditAttachment_fileKey_key" ON "TraineeAuditAttachment"("fileKey");

-- CreateIndex
CREATE INDEX "TraineeAuditAttachment_auditId_idx" ON "TraineeAuditAttachment"("auditId");

-- AddForeignKey
ALTER TABLE "TraineeAudit" ADD CONSTRAINT "TraineeAudit_traineeId_fkey" FOREIGN KEY ("traineeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TraineeAudit" ADD CONSTRAINT "TraineeAudit_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ProgramBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TraineeAudit" ADD CONSTRAINT "TraineeAudit_trainerId_fkey" FOREIGN KEY ("trainerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TraineeAuditAttachment" ADD CONSTRAINT "TraineeAuditAttachment_auditId_fkey" FOREIGN KEY ("auditId") REFERENCES "TraineeAudit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
