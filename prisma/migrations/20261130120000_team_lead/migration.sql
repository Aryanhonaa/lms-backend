-- AlterEnum
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'TEAM_LEAD';

-- CreateEnum
CREATE TYPE "HandoverStatus" AS ENUM ('ACTIVE', 'REVOKED');
CREATE TYPE "HandoverAuditAction" AS ENUM ('HANDOVER', 'REVOKE', 'REASSIGN');
CREATE TYPE "TeamLeadFeedbackStatus" AS ENUM ('NEW', 'ACKNOWLEDGED', 'RESOLVED');

-- AlterTable
ALTER TABLE "User" ADD COLUMN "canHandOver" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "TraineeHandover" (
    "id" UUID NOT NULL,
    "traineeId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "teamLeadId" UUID NOT NULL,
    "handedOverById" UUID NOT NULL,
    "handedOverAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT NOT NULL DEFAULT '',
    "status" "HandoverStatus" NOT NULL DEFAULT 'ACTIVE',
    "revokedAt" TIMESTAMP(3),
    "revokedById" UUID,
    "overrideReason" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TraineeHandover_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "HandoverAuditLog" (
    "id" UUID NOT NULL,
    "action" "HandoverAuditAction" NOT NULL,
    "actorId" UUID NOT NULL,
    "traineeId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "teamLeadId" UUID,
    "previousTeamLeadId" UUID,
    "notes" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HandoverAuditLog_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CourseFeedbackFromTeamLead" (
    "id" UUID NOT NULL,
    "courseId" UUID NOT NULL,
    "lessonId" UUID,
    "quizId" UUID,
    "authorId" UUID NOT NULL,
    "rating" INTEGER,
    "comment" TEXT NOT NULL,
    "status" "TeamLeadFeedbackStatus" NOT NULL DEFAULT 'NEW',
    "reply" TEXT NOT NULL DEFAULT '',
    "repliedById" UUID,
    "repliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourseFeedbackFromTeamLead_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "UserNotice" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "href" TEXT NOT NULL DEFAULT '',
    "batchName" TEXT,
    "programTitle" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserNotice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TraineeHandover_teamLeadId_status_idx" ON "TraineeHandover"("teamLeadId", "status");
CREATE INDEX "TraineeHandover_traineeId_batchId_status_idx" ON "TraineeHandover"("traineeId", "batchId", "status");
CREATE INDEX "TraineeHandover_batchId_status_idx" ON "TraineeHandover"("batchId", "status");
CREATE INDEX "TraineeHandover_handedOverById_idx" ON "TraineeHandover"("handedOverById");
CREATE INDEX "HandoverAuditLog_traineeId_createdAt_idx" ON "HandoverAuditLog"("traineeId", "createdAt");
CREATE INDEX "HandoverAuditLog_batchId_createdAt_idx" ON "HandoverAuditLog"("batchId", "createdAt");
CREATE INDEX "HandoverAuditLog_actorId_idx" ON "HandoverAuditLog"("actorId");
CREATE INDEX "CourseFeedbackFromTeamLead_courseId_status_idx" ON "CourseFeedbackFromTeamLead"("courseId", "status");
CREATE INDEX "CourseFeedbackFromTeamLead_authorId_createdAt_idx" ON "CourseFeedbackFromTeamLead"("authorId", "createdAt");
CREATE INDEX "CourseFeedbackFromTeamLead_lessonId_idx" ON "CourseFeedbackFromTeamLead"("lessonId");
CREATE INDEX "CourseFeedbackFromTeamLead_quizId_idx" ON "CourseFeedbackFromTeamLead"("quizId");
CREATE INDEX "UserNotice_userId_readAt_createdAt_idx" ON "UserNotice"("userId", "readAt", "createdAt");

-- AddForeignKey
ALTER TABLE "TraineeHandover" ADD CONSTRAINT "TraineeHandover_traineeId_fkey" FOREIGN KEY ("traineeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TraineeHandover" ADD CONSTRAINT "TraineeHandover_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ProgramBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TraineeHandover" ADD CONSTRAINT "TraineeHandover_teamLeadId_fkey" FOREIGN KEY ("teamLeadId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TraineeHandover" ADD CONSTRAINT "TraineeHandover_handedOverById_fkey" FOREIGN KEY ("handedOverById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TraineeHandover" ADD CONSTRAINT "TraineeHandover_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CourseFeedbackFromTeamLead" ADD CONSTRAINT "CourseFeedbackFromTeamLead_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CourseFeedbackFromTeamLead" ADD CONSTRAINT "CourseFeedbackFromTeamLead_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CourseFeedbackFromTeamLead" ADD CONSTRAINT "CourseFeedbackFromTeamLead_quizId_fkey" FOREIGN KEY ("quizId") REFERENCES "Quiz"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CourseFeedbackFromTeamLead" ADD CONSTRAINT "CourseFeedbackFromTeamLead_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CourseFeedbackFromTeamLead" ADD CONSTRAINT "CourseFeedbackFromTeamLead_repliedById_fkey" FOREIGN KEY ("repliedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "UserNotice" ADD CONSTRAINT "UserNotice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
