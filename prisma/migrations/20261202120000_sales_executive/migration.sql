-- AlterEnum
ALTER TYPE "Role" ADD VALUE 'SALES_EXECUTIVE';

-- CreateEnum
CREATE TYPE "CourseEnrollmentRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "User" ADD COLUMN "managedByTeamLeadId" UUID;

-- AlterTable
ALTER TABLE "Enrollment" ALTER COLUMN "batchId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "CourseEnrollmentRequest" (
    "id" UUID NOT NULL,
    "salesExecutiveId" UUID NOT NULL,
    "courseId" UUID NOT NULL,
    "requestedByTeamLeadId" UUID NOT NULL,
    "status" "CourseEnrollmentRequestStatus" NOT NULL DEFAULT 'PENDING',
    "notes" TEXT NOT NULL DEFAULT '',
    "reviewNotes" TEXT NOT NULL DEFAULT '',
    "reviewedByAdminId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),

    CONSTRAINT "CourseEnrollmentRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "User_managedByTeamLeadId_idx" ON "User"("managedByTeamLeadId");

-- CreateIndex
CREATE INDEX "CourseEnrollmentRequest_salesExecutiveId_status_idx" ON "CourseEnrollmentRequest"("salesExecutiveId", "status");

-- CreateIndex
CREATE INDEX "CourseEnrollmentRequest_courseId_idx" ON "CourseEnrollmentRequest"("courseId");

-- CreateIndex
CREATE INDEX "CourseEnrollmentRequest_requestedByTeamLeadId_idx" ON "CourseEnrollmentRequest"("requestedByTeamLeadId");

-- CreateIndex
CREATE INDEX "CourseEnrollmentRequest_status_createdAt_idx" ON "CourseEnrollmentRequest"("status", "createdAt");

-- One open request and one direct enrollment per sales executive and course.
CREATE UNIQUE INDEX "CourseEnrollmentRequest_open_course_key" ON "CourseEnrollmentRequest"("salesExecutiveId", "courseId") WHERE "status" = 'PENDING';

CREATE UNIQUE INDEX "Enrollment_direct_program_user_key" ON "Enrollment"("programId", "userId") WHERE "batchId" IS NULL;

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_managedByTeamLeadId_fkey" FOREIGN KEY ("managedByTeamLeadId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseEnrollmentRequest" ADD CONSTRAINT "CourseEnrollmentRequest_salesExecutiveId_fkey" FOREIGN KEY ("salesExecutiveId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseEnrollmentRequest" ADD CONSTRAINT "CourseEnrollmentRequest_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseEnrollmentRequest" ADD CONSTRAINT "CourseEnrollmentRequest_requestedByTeamLeadId_fkey" FOREIGN KEY ("requestedByTeamLeadId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseEnrollmentRequest" ADD CONSTRAINT "CourseEnrollmentRequest_reviewedByAdminId_fkey" FOREIGN KEY ("reviewedByAdminId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
