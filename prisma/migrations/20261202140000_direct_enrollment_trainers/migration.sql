-- AlterTable
ALTER TABLE "CourseEnrollmentRequest" ADD COLUMN "enrollmentId" UUID;

-- CreateTable
CREATE TABLE "DirectEnrollmentTrainer" (
    "id" UUID NOT NULL,
    "enrollmentId" UUID NOT NULL,
    "trainerId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DirectEnrollmentTrainer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CourseEnrollmentRequest_enrollmentId_idx" ON "CourseEnrollmentRequest"("enrollmentId");

-- CreateIndex
CREATE INDEX "DirectEnrollmentTrainer_trainerId_idx" ON "DirectEnrollmentTrainer"("trainerId");

-- CreateIndex
CREATE INDEX "DirectEnrollmentTrainer_enrollmentId_idx" ON "DirectEnrollmentTrainer"("enrollmentId");

-- CreateIndex
CREATE UNIQUE INDEX "DirectEnrollmentTrainer_enrollmentId_trainerId_key" ON "DirectEnrollmentTrainer"("enrollmentId", "trainerId");

-- AddForeignKey
ALTER TABLE "DirectEnrollmentTrainer" ADD CONSTRAINT "DirectEnrollmentTrainer_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "Enrollment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DirectEnrollmentTrainer" ADD CONSTRAINT "DirectEnrollmentTrainer_trainerId_fkey" FOREIGN KEY ("trainerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
