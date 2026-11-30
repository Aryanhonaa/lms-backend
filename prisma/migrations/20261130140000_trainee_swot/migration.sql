-- CreateTable
CREATE TABLE "TraineeSwot" (
    "id" UUID NOT NULL,
    "traineeId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "authorId" UUID NOT NULL,
    "strengths" TEXT NOT NULL DEFAULT '',
    "weaknesses" TEXT NOT NULL DEFAULT '',
    "opportunities" TEXT NOT NULL DEFAULT '',
    "threats" TEXT NOT NULL DEFAULT '',
    "notes" TEXT NOT NULL DEFAULT '',
    "sharedWithTrainee" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TraineeSwot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TraineeSwot_traineeId_batchId_createdAt_idx" ON "TraineeSwot"("traineeId", "batchId", "createdAt");

-- AddForeignKey
ALTER TABLE "TraineeSwot" ADD CONSTRAINT "TraineeSwot_traineeId_fkey" FOREIGN KEY ("traineeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TraineeSwot" ADD CONSTRAINT "TraineeSwot_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ProgramBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TraineeSwot" ADD CONSTRAINT "TraineeSwot_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
