-- AlterTable
ALTER TABLE "TraineeSwot" ADD COLUMN "enrollmentId" UUID,
ALTER COLUMN "batchId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "TraineeSwot_traineeId_enrollmentId_createdAt_idx" ON "TraineeSwot"("traineeId", "enrollmentId", "createdAt");

-- CreateIndex
CREATE INDEX "TraineeSwot_enrollmentId_idx" ON "TraineeSwot"("enrollmentId");

-- AddForeignKey
ALTER TABLE "TraineeSwot" ADD CONSTRAINT "TraineeSwot_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "Enrollment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
