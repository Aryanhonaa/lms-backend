import { AttendanceStatus, Prisma, ProgramStatus, Role } from "../generated/prisma";
import { ACTIVE_STATUS_FILTER, isExitedEnrollment } from "../utils/enrollment-status";
import { prisma } from "../config/prisma";
import { enrollmentRepository } from "../repositories/enrollment.repository";
import { programRepository } from "../repositories/program.repository";
import { userRepository } from "../repositories/user.repository";
import { enrollmentActivity } from "./enrollment-activity";
import { programService } from "./program.service";
import { traineeRosterCounts, type TraineeRosterRow } from "./trainee-roster";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";

export const DEFAULT_BATCH_CAPACITY = 25;
const ENROLLABLE_STATUSES: ProgramStatus[] = [ProgramStatus.APPROVED, ProgramStatus.PUBLISHED];

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export const enrollmentService = {
  canEnrollInto(status: ProgramStatus): boolean {
    return ENROLLABLE_STATUSES.includes(status);
  },

  async ensureVisibleEnrollments(userId: string): Promise<void> {
    const { backfillFamilyEnrollments } = await import("./batch-family.service");
    await backfillFamilyEnrollments(userId);
  },

  async listEligibleTrainees(
    user: AuthUser,
    programId: string,
    query: string,
    skip: number,
    take: number,
    batchId?: string,
  ) {
    if (user.role !== Role.TRAINER) {
      throw ApiError.forbidden();
    }
    if (batchId) {
      const batch = await prisma.programBatch.findUnique({
        where: { id: batchId },
        include: { trainers: { select: { userId: true } } },
      });
      if (!batch || batch.programId !== programId) {
        throw ApiError.notFound("Batch not found");
      }
      const onBatch = batch.createdByUserId === user.id || batch.trainers.some((row) => row.userId === user.id);
      if (!onBatch) {
        await programService.requireTrainerOnProgram(user, programId);
      }
    } else {
      await programService.requireTrainerOnProgram(user, programId);
    }
    const program = await prisma.program.findUnique({ where: { id: programId } });
    if (!program) {
      throw ApiError.notFound("Program not found");
    }

    const [trainees, total, enrolledRows] = await Promise.all([
      userRepository.searchTrainees(query, skip, take),
      userRepository.countTrainees(query),
      prisma.enrollment.findMany({
        where: {
          programId,
          ...(batchId ? { batchId } : {}),
        },
        select: { userId: true, status: true },
      }),
    ]);
    const enrolled = new Map(
      enrolledRows
        .filter((row) => !isExitedEnrollment(row.status))
        .map((row) => [row.userId, row.status]),
    );

    return {
      canEnroll: this.canEnrollInto(program.status),
      programStatus: program.status,
      total,
      trainees: trainees.map((trainee) => {
        const status = enrolled.get(trainee.id);
        return {
          id: trainee.id,
          name: trainee.name,
          email: trainee.email,
          enrolled: Boolean(status),
        };
      }),
    };
  },

  async listTrainerBatchIds(userId: string, programIds?: string[]) {
    if (programIds && programIds.length === 0) {
      return [] as string[];
    }
    const rows = await prisma.programBatch.findMany({
      where: {
        ...(programIds ? { programId: { in: programIds } } : {}),
        OR: [{ createdByUserId: userId }, { trainers: { some: { userId } } }],
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  },

  async buildRoster(programId: string, batchId?: string, options?: { batchIds?: string[] }) {
    const program = await programRepository.findTreeById(programId);
    if (!program) {
      throw ApiError.notFound("Program not found");
    }
    const { progressService } = await import("./progress.service");
    const rows = await enrollmentRepository.findFactsByProgram(programId, batchId, options);
    const trainees: TraineeRosterRow[] = rows.map((row) => {
      const view = progressService.compute(program, row.id, progressService.factsFromEnrollment(row));
      return {
        enrollmentId: row.id,
        status: view.enrollment.status,
        progress: view.progress.percent,
        courseOutcome: view.course.outcome,
        courseStatus: view.course.courseStatus,
        failedAssessments: view.course.failedAssessments,
        lastActivityAt: view.course.lastActivityAt,
        finishedAt: view.course.finishedAt,
        enrolledAt: row.createdAt.toISOString(),
        enrolledBy: row.enrolledBy
          ? { id: row.enrolledBy.id, name: row.enrolledBy.name, email: row.enrolledBy.email }
          : null,
        trainee: { id: row.user.id, name: row.user.name, email: row.user.email, role: row.user.role },
        batch: row.batch ? { id: row.batch.id, name: row.batch.name } : null,
        canRemove:
          enrollmentActivity(
            {
              completions: row.completions.length,
              assessmentAttempts: row.assessmentAttempts.length,
              assignmentSubmissions: row.assignmentSubmissions.length,
              feedback: 0,
              attendances: row.attendances.filter((item) => item.status !== AttendanceStatus.ABSENT).length,
            },
            false,
          ).length === 0,
      };
    });
    return { trainees, counts: traineeRosterCounts(trainees) };
  },

  async listProgramTrainees(user: AuthUser, programId: string) {
    await programService.requireTrainerOnProgram(user, programId);
    const batchIds = await this.listTrainerBatchIds(user.id, [programId]);
    const [batchRoster, everyone] = await Promise.all([
      this.buildRoster(programId, undefined, { batchIds }),
      this.buildRoster(programId),
    ]);
    const seen = new Set(batchRoster.trainees.map((row) => row.enrollmentId));
    const direct = everyone.trainees.filter((row) => !row.batch && !seen.has(row.enrollmentId));
    const trainees = [...batchRoster.trainees, ...direct];
    return { trainees, counts: traineeRosterCounts(trainees) };
  },

  async listTrainerTrainees(user: AuthUser, filterBatchId?: string) {
    // Root batches this trainer created or is assigned to (plus their linked course batches).
    const rootBatches = await prisma.programBatch.findMany({
      where: {
        linkedFromBatchId: null,
        OR: [{ createdByUserId: user.id }, { trainers: { some: { userId: user.id } } }],
      },
      select: {
        id: true,
        name: true,
        code: true,
        programId: true,
        program: { select: { id: true, title: true } },
        linkedBatches: {
          select: {
            id: true,
            programId: true,
            program: { select: { id: true, title: true } },
          },
        },
      },
      orderBy: [{ startDate: "desc" }, { createdAt: "desc" }],
    });

    const batches = rootBatches.map((batch) => ({
      id: batch.id,
      name: batch.name,
      code: batch.code,
      programTitle: batch.program.title,
    }));

    const trainerProgramIds = await programService.listProgramIdsForTrainer(user.id);
    const assignedDirect = await prisma.enrollment.findMany({
      where: {
        batchId: null,
        status: ACTIVE_STATUS_FILTER,
        OR: [
          ...(trainerProgramIds.length > 0 ? [{ programId: { in: trainerProgramIds } }] : []),
          { directTrainers: { some: { trainerId: user.id } } },
        ],
      },
      select: {
        id: true,
        programId: true,
        program: { select: { id: true, title: true } },
      },
    });

    type RosterOut = TraineeRosterRow & {
      program: { id: string; title: string };
      batchFamily: { id: string; name: string } | null;
    };
    const trainees: RosterOut[] = [];
    const programTitleById = new Map<string, string>();

    const appendAssignedDirect = async () => {
      const byProgram = new Map<string, string[]>();
      for (const row of assignedDirect) {
        programTitleById.set(row.program.id, row.program.title);
        const ids = byProgram.get(row.programId) ?? [];
        ids.push(row.id);
        byProgram.set(row.programId, ids);
      }
      for (const [programId, enrollmentIds] of byProgram) {
        const roster = await this.buildRoster(programId);
        for (const row of roster.trainees.filter((item) => !item.batch && enrollmentIds.includes(item.enrollmentId))) {
          trainees.push({
            ...row,
            program: { id: programId, title: programTitleById.get(programId) ?? "Unknown" },
            batchFamily: null,
          });
        }
      }
    };

    if (filterBatchId && filterBatchId !== "direct" && !rootBatches.some((batch) => batch.id === filterBatchId)) {
      throw ApiError.forbidden("You don't have access to this batch.");
    }

    if (!filterBatchId || filterBatchId === "direct") {
      await appendAssignedDirect();
    }

    if (filterBatchId !== "direct") {
      const selectedRoots = filterBatchId
        ? rootBatches.filter((batch) => batch.id === filterBatchId)
        : rootBatches;

      const familyByEnrollmentBatch = new Map<string, { id: string; name: string }>();
      const batchIdsByProgram = new Map<string, string[]>();

      for (const root of selectedRoots) {
        programTitleById.set(root.program.id, root.program.title);
        const familyIds = [root.id, ...root.linkedBatches.map((linked) => linked.id)];
        for (const familyId of familyIds) {
          familyByEnrollmentBatch.set(familyId, { id: root.id, name: root.name });
        }

        const rootProgramBatches = batchIdsByProgram.get(root.programId) ?? [];
        rootProgramBatches.push(root.id);
        batchIdsByProgram.set(root.programId, rootProgramBatches);

        for (const linked of root.linkedBatches) {
          programTitleById.set(linked.program.id, linked.program.title);
          const linkedProgramBatches = batchIdsByProgram.get(linked.programId) ?? [];
          linkedProgramBatches.push(linked.id);
          batchIdsByProgram.set(linked.programId, linkedProgramBatches);
        }
      }

      for (const [programId, batchIds] of batchIdsByProgram) {
        const roster = await this.buildRoster(programId, undefined, { batchIds });
        for (const row of roster.trainees) {
          const family = row.batch ? familyByEnrollmentBatch.get(row.batch.id) ?? null : null;
          trainees.push({
            ...row,
            program: { id: programId, title: programTitleById.get(programId) ?? "Unknown" },
            batchFamily: family,
          });
        }
      }

      // When browsing a specific batch, still surface Sales Executives assigned to this trainer.
      if (filterBatchId) {
        await appendAssignedDirect();
      }
    }

    trainees.sort((left, right) => {
      const byName = left.trainee.name.localeCompare(right.trainee.name);
      if (byName !== 0) {
        return byName;
      }
      const leftBatch = left.batchFamily?.name ?? left.batch?.name ?? "";
      const rightBatch = right.batchFamily?.name ?? right.batch?.name ?? "";
      return leftBatch.localeCompare(rightBatch);
    });

    return {
      batches,
      programs: [...new Map([...programTitleById].map(([id, title]) => [id, { id, title }])).values()],
      trainees,
      counts: traineeRosterCounts(trainees),
    };
  },

  async getEnrollmentProgress(user: AuthUser, enrollmentId: string) {
    const { progressService } = await import("./progress.service");
    const enrollment = await enrollmentRepository.findFactsById(enrollmentId);
    if (!enrollment) {
      throw ApiError.notFound("Enrollment not found");
    }
    const progress = await progressService.getProgressViewForEnrollment(user, enrollmentId);
    const trainee = await userRepository.findPublicById(enrollment.userId);
    if (!trainee) {
      throw ApiError.notFound("Trainee not found");
    }
    return {
      enrollmentId: enrollment.id,
      enrolledAt: enrollment.createdAt.toISOString(),
      trainee: { id: trainee.id, name: trainee.name, email: trainee.email },
      batch: enrollment.batch ? { id: enrollment.batch.id, name: enrollment.batch.name } : null,
      progress,
    };
  },

  async enrollTrainees(
    user: AuthUser,
    programId: string,
    traineeIds: string[],
    batchId: string,
    joinedAt?: Date,
    options?: { allowClosedBatch?: boolean },
  ) {
    if (user.role !== Role.TRAINER) {
      throw ApiError.forbidden("You don't have permission to enroll trainees in this program.");
    }

    const program = await prisma.program.findUnique({ where: { id: programId } });
    if (!program) {
      throw ApiError.notFound("Program not found");
    }
    if (!this.canEnrollInto(program.status)) {
      throw ApiError.badRequest("Program must be approved before trainees can be enrolled.");
    }
    if (!batchId) {
      throw ApiError.badRequest("Enroll trainees into a batch, not the course.");
    }

    const batch = await prisma.programBatch.findUnique({
      where: { id: batchId },
      include: { trainers: { select: { userId: true } } },
    });
    if (!batch || batch.programId !== programId) {
      throw ApiError.notFound("Batch not found");
    }
    const onBatch = batch.createdByUserId === user.id || batch.trainers.some((row) => row.userId === user.id);
    if (!onBatch) {
      await programService.requireTrainerOnProgram(user, programId);
    }
    if (!options?.allowClosedBatch && batch.endDate && batch.endDate.getTime() < Date.now()) {
      throw ApiError.badRequest("This batch is closed for new enrollments.");
    }

    const uniqueIds = [...new Set(traineeIds.filter((id) => typeof id === "string" && id.length > 0))];
    if (uniqueIds.length === 0) {
      throw ApiError.badRequest("Select at least one trainee.");
    }

    const joinedAtClamped =
      batch.startDate && (!joinedAt || joinedAt < batch.startDate) ? batch.startDate : joinedAt;
    let remaining = batch.capacity - (await enrollmentRepository.countActiveForBatch(batch.id));
    const enrolled: Array<{ userId: string; name: string }> = [];
    const alreadyEnrolled: Array<{ userId: string; name: string }> = [];
    const skipped: Array<{ userId: string; reason: string }> = [];

    for (const traineeId of uniqueIds) {
      const target = await userRepository.findPublicById(traineeId);
      if (!target || !target.isActive) {
        skipped.push({ userId: traineeId, reason: "Trainee not found." });
        continue;
      }
      if (target.role !== Role.TRAINEE) {
        skipped.push({ userId: traineeId, reason: "Only trainees can be enrolled." });
        continue;
      }

      const existing = await enrollmentRepository.findEnrollment(batch.id, traineeId);
      if (existing && !isExitedEnrollment(existing.status)) {
        alreadyEnrolled.push({ userId: traineeId, name: target.name });
        continue;
      }

      if (remaining <= 0) {
        skipped.push({ userId: traineeId, reason: "This batch is at capacity." });
        continue;
      }

      try {
        if (existing) {
          await enrollmentRepository.reactivate(existing.id, user.id, joinedAtClamped);
        } else {
          await enrollmentRepository.create({
            programId,
            userId: traineeId,
            enrolledByUserId: user.id,
            batchId: batch.id,
            ...(joinedAtClamped ? { joinedAt: joinedAtClamped } : {}),
          });
        }
        remaining -= 1;
        enrolled.push({ userId: traineeId, name: target.name });
      } catch (error) {
        if (isUniqueViolation(error)) {
          alreadyEnrolled.push({ userId: traineeId, name: target.name });
          continue;
        }
        throw error;
      }
    }

    return {
      enrolled,
      alreadyEnrolled,
      skipped,
      enrolledCount: enrolled.length,
      alreadyEnrolledCount: alreadyEnrolled.length,
      skippedCount: skipped.length,
    };
  },
};
