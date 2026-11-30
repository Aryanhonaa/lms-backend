-- CreateEnum
CREATE TYPE "TrainerAssignmentStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'CLOSED');

-- CreateEnum
CREATE TYPE "TrainerSubmissionType" AS ENUM ('TEXT', 'FILE', 'LINK', 'ANY');

-- CreateEnum
CREATE TYPE "TrainerSubmissionStatus" AS ENUM ('SUBMITTED', 'RETURNED_FOR_CHANGES', 'GRADED');

-- CreateTable
CREATE TABLE "TrainerAssignment" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "instructions" TEXT NOT NULL DEFAULT '',
    "batchId" UUID NOT NULL,
    "programId" UUID,
    "createdById" UUID NOT NULL,
    "dueAt" TIMESTAMP(3),
    "maxMarks" INTEGER,
    "allowLate" BOOLEAN NOT NULL DEFAULT true,
    "includeFuture" BOOLEAN NOT NULL DEFAULT false,
    "submissionType" "TrainerSubmissionType" NOT NULL DEFAULT 'ANY',
    "attachments" JSONB NOT NULL DEFAULT '[]',
    "status" "TrainerAssignmentStatus" NOT NULL DEFAULT 'DRAFT',
    "dueReminderSentAt" TIMESTAMP(3),
    "digestAnnouncementId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrainerAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrainerAssignmentTarget" (
    "id" UUID NOT NULL,
    "assignmentId" UUID NOT NULL,
    "traineeId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrainerAssignmentTarget_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrainerAssignmentSubmission" (
    "id" UUID NOT NULL,
    "assignmentId" UUID NOT NULL,
    "traineeId" UUID NOT NULL,
    "text" TEXT NOT NULL DEFAULT '',
    "fileUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "linkUrl" TEXT NOT NULL DEFAULT '',
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "isLate" BOOLEAN NOT NULL DEFAULT false,
    "status" "TrainerSubmissionStatus" NOT NULL DEFAULT 'SUBMITTED',
    "marks" INTEGER,
    "feedback" TEXT NOT NULL DEFAULT '',
    "gradedById" UUID,
    "gradedAt" TIMESTAMP(3),
    "versions" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrainerAssignmentSubmission_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TrainerAssignment_batchId_idx" ON "TrainerAssignment"("batchId");
CREATE INDEX "TrainerAssignment_programId_idx" ON "TrainerAssignment"("programId");
CREATE INDEX "TrainerAssignment_createdById_idx" ON "TrainerAssignment"("createdById");
CREATE INDEX "TrainerAssignment_dueAt_idx" ON "TrainerAssignment"("dueAt");
CREATE INDEX "TrainerAssignment_status_idx" ON "TrainerAssignment"("status");
CREATE UNIQUE INDEX "TrainerAssignmentTarget_assignmentId_traineeId_key" ON "TrainerAssignmentTarget"("assignmentId", "traineeId");
CREATE INDEX "TrainerAssignmentTarget_traineeId_idx" ON "TrainerAssignmentTarget"("traineeId");
CREATE INDEX "TrainerAssignmentTarget_assignmentId_idx" ON "TrainerAssignmentTarget"("assignmentId");
CREATE UNIQUE INDEX "TrainerAssignmentSubmission_assignmentId_traineeId_key" ON "TrainerAssignmentSubmission"("assignmentId", "traineeId");
CREATE INDEX "TrainerAssignmentSubmission_traineeId_idx" ON "TrainerAssignmentSubmission"("traineeId");
CREATE INDEX "TrainerAssignmentSubmission_assignmentId_status_idx" ON "TrainerAssignmentSubmission"("assignmentId", "status");
CREATE INDEX "TrainerAssignmentSubmission_status_idx" ON "TrainerAssignmentSubmission"("status");

-- AddForeignKey
ALTER TABLE "TrainerAssignment" ADD CONSTRAINT "TrainerAssignment_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ProgramBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TrainerAssignment" ADD CONSTRAINT "TrainerAssignment_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "TrainerAssignment" ADD CONSTRAINT "TrainerAssignment_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TrainerAssignmentTarget" ADD CONSTRAINT "TrainerAssignmentTarget_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "TrainerAssignment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TrainerAssignmentTarget" ADD CONSTRAINT "TrainerAssignmentTarget_traineeId_fkey" FOREIGN KEY ("traineeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TrainerAssignmentSubmission" ADD CONSTRAINT "TrainerAssignmentSubmission_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "TrainerAssignment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TrainerAssignmentSubmission" ADD CONSTRAINT "TrainerAssignmentSubmission_traineeId_fkey" FOREIGN KEY ("traineeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TrainerAssignmentSubmission" ADD CONSTRAINT "TrainerAssignmentSubmission_gradedById_fkey" FOREIGN KEY ("gradedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
