import { Prisma, Role } from "../generated/prisma";
import { prisma } from "../config/prisma";
import { programService } from "./program.service";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import { isLearner } from "../utils/roles";
import { saveSwotSchema, type SaveSwotInput } from "../validators/swot.validators";

const swotSelect = {
  id: true,
  traineeId: true,
  batchId: true,
  enrollmentId: true,
  strengths: true,
  weaknesses: true,
  opportunities: true,
  threats: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  author: { select: { id: true, name: true } },
  batch: { select: { id: true, name: true, program: { select: { id: true, title: true } } } },
  enrollment: { select: { id: true, program: { select: { id: true, title: true } } } },
} satisfies Prisma.TraineeSwotSelect;

type SwotRow = Prisma.TraineeSwotGetPayload<{ select: typeof swotSelect }>;

type SwotScope = {
  id: string;
  name: string;
  programId: string;
  programTitle: string;
  enrollmentId: string;
  rootBatchId?: string;
  rootBatchName?: string;
  kind: "batch" | "direct";
};

function toSwot(row: SwotRow) {
  const program = row.batch?.program ?? row.enrollment?.program;
  if (!program) {
    throw new Error("SWOT row is missing program context");
  }
  // API scope id: batch id for batch SWOTs, enrollment id for direct SWOTs.
  const scopeId = row.batchId ?? row.enrollmentId;
  if (!scopeId) {
    throw new Error("SWOT row is missing scope");
  }
  return {
    id: row.id,
    traineeId: row.traineeId,
    batchId: scopeId,
    batchName: row.batch?.name ?? program.title,
    programId: program.id,
    programTitle: program.title,
    strengths: row.strengths,
    weaknesses: row.weaknesses,
    opportunities: row.opportunities,
    threats: row.threats,
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    author: row.author,
  };
}

function fieldErrors(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? "form");
    if (!fields[key]) {
      fields[key] = issue.message;
    }
  }
  return fields;
}

function parseSave(body: unknown): SaveSwotInput {
  const parsed = saveSwotSchema.safeParse(body);
  if (!parsed.success) {
    throw ApiError.badRequest("Check the SWOT fields.", fieldErrors(parsed.error));
  }
  return parsed.data;
}

function isTrainerOnBatch(userId: string, batch: {
  createdByUserId: string;
  trainers: Array<{ userId: string }>;
}) {
  return batch.createdByUserId === userId || batch.trainers.some((trainer) => trainer.userId === userId);
}

async function trainerCanAccessBatch(user: AuthUser, batchId: string) {
  const batch = await prisma.programBatch.findUnique({
    where: { id: batchId },
    select: {
      id: true,
      name: true,
      createdByUserId: true,
      program: { select: { id: true, title: true } },
      trainers: { select: { userId: true } },
      linkedFrom: {
        select: {
          id: true,
          createdByUserId: true,
          trainers: { select: { userId: true } },
        },
      },
    },
  });
  if (!batch) {
    throw ApiError.notFound("Batch not found");
  }
  if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) {
    return batch;
  }
  // Match trainee roster access: assignment on the course batch OR its root family batch.
  const assigned =
    isTrainerOnBatch(user.id, batch) ||
    (batch.linkedFrom ? isTrainerOnBatch(user.id, batch.linkedFrom) : false);
  if (!assigned) {
    throw ApiError.forbidden("Only trainers assigned to this batch can view or edit its SWOT.");
  }
  return batch;
}

async function trainerCanAccessDirectEnrollment(user: AuthUser, enrollmentId: string) {
  const enrollment = await prisma.enrollment.findUnique({
    where: { id: enrollmentId },
    select: {
      id: true,
      userId: true,
      batchId: true,
      status: true,
      program: { select: { id: true, title: true } },
      directTrainers: { select: { trainerId: true } },
    },
  });
  if (!enrollment || enrollment.batchId !== null || enrollment.status === "REMOVED") {
    throw ApiError.notFound("Enrollment not found");
  }
  if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) {
    return enrollment;
  }
  if (enrollment.directTrainers.some((row) => row.trainerId === user.id)) {
    return enrollment;
  }
  const courseIds = await programService.listProgramIdsForTrainer(user.id);
  if (!courseIds.includes(enrollment.program.id)) {
    throw ApiError.forbidden("Only trainers assigned to this course can view or edit SWOT.");
  }
  return enrollment;
}

async function requireEnrolled(traineeId: string, batchId: string) {
  const enrollment = await prisma.enrollment.findFirst({
    where: { userId: traineeId, batchId, status: { not: "REMOVED" } },
    select: { id: true, programId: true, overallProgress: true },
  });
  if (!enrollment) {
    throw ApiError.notFound("That trainee is not enrolled in this batch.");
  }
  return enrollment;
}

async function accessibleScopes(user: AuthUser, traineeId: string): Promise<SwotScope[]> {
  const enrollments = await prisma.enrollment.findMany({
    where: { userId: traineeId, status: { not: "REMOVED" } },
    select: {
      id: true,
      batchId: true,
      batch: {
        select: {
          id: true,
          name: true,
          createdByUserId: true,
          linkedFrom: {
            select: {
              id: true,
              name: true,
              createdByUserId: true,
              trainers: { select: { userId: true } },
            },
          },
          program: { select: { id: true, title: true } },
          trainers: { select: { userId: true } },
        },
      },
      program: { select: { id: true, title: true } },
      directTrainers: { select: { trainerId: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  const courseTrainerIds = new Set(
    user.role === Role.TRAINER ? await programService.listProgramIdsForTrainer(user.id) : [],
  );

  const scopes: SwotScope[] = [];
  for (const row of enrollments) {
    if (row.batch) {
      const allowed =
        user.role === Role.SUPER_ADMIN ||
        user.role === Role.ADMIN ||
        isTrainerOnBatch(user.id, row.batch) ||
        (row.batch.linkedFrom ? isTrainerOnBatch(user.id, row.batch.linkedFrom) : false);
      if (!allowed) {
        continue;
      }
      scopes.push({
        id: row.batch.id,
        name: row.batch.name,
        programId: row.batch.program.id,
        programTitle: row.batch.program.title,
        enrollmentId: row.id,
        rootBatchId: row.batch.linkedFrom?.id ?? row.batch.id,
        rootBatchName: row.batch.linkedFrom?.name ?? row.batch.name,
        kind: "batch",
      });
      continue;
    }

    // Direct enrollment (Sales Executive) — no batch; assigned via DirectEnrollmentTrainer.
    if (row.batchId !== null) {
      continue;
    }
    const onCourse =
      user.role === Role.SUPER_ADMIN ||
      user.role === Role.ADMIN ||
      row.directTrainers.some((trainer) => trainer.trainerId === user.id) ||
      courseTrainerIds.has(row.program.id);
    if (!onCourse) {
      continue;
    }
    scopes.push({
      id: row.id,
      name: row.program.title,
      programId: row.program.id,
      programTitle: row.program.title,
      enrollmentId: row.id,
      rootBatchId: row.id,
      rootBatchName: row.program.title,
      kind: "direct",
    });
  }
  return scopes;
}

async function versionsForTrainee(traineeId: string) {
  const rows = await prisma.traineeSwot.findMany({
    where: { traineeId },
    select: swotSelect,
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toSwot);
}

function resolveScope(scopes: SwotScope[], scopeIdRaw?: string) {
  if (!scopeIdRaw) {
    return scopes[0];
  }
  return scopes.find(
    (row) => row.id === scopeIdRaw || row.rootBatchId === scopeIdRaw || row.enrollmentId === scopeIdRaw,
  );
}

export const swotService = {
  parseSave,

  async trainerView(user: AuthUser, traineeId: string, batchIdRaw?: string) {
    const trainee = await prisma.user.findUnique({
      where: { id: traineeId },
      select: { id: true, name: true, email: true, role: true },
    });
    if (!trainee || !isLearner(trainee.role)) {
      throw ApiError.notFound("Trainee not found");
    }
    const batches = await accessibleScopes(user, traineeId);
    if (batches.length === 0) {
      throw ApiError.forbidden("Only trainers assigned to this trainee can view SWOT.");
    }
    const requested = resolveScope(batches, batchIdRaw);
    if (batchIdRaw && !requested) {
      // Distinguish "wrong trainee" vs "no access" for clearer errors.
      const asBatch = await prisma.programBatch.findUnique({ where: { id: batchIdRaw }, select: { id: true } });
      if (asBatch) {
        await trainerCanAccessBatch(user, batchIdRaw);
        throw ApiError.notFound("That trainee is not enrolled in this batch.");
      }
      const asEnrollment = await prisma.enrollment.findUnique({
        where: { id: batchIdRaw },
        select: { id: true, userId: true, batchId: true },
      });
      if (asEnrollment && asEnrollment.batchId === null) {
        await trainerCanAccessDirectEnrollment(user, batchIdRaw);
        if (asEnrollment.userId !== traineeId) {
          throw ApiError.notFound("That trainee is not enrolled in this course.");
        }
      }
      throw ApiError.notFound("Course or batch not found for this trainee.");
    }
    const anchor = requested ?? batches[0];
    const root =
      anchor.kind === "batch" ? batches.find((row) => row.id === anchor.rootBatchId) : undefined;
    const batchId = root?.id ?? anchor.id;
    const history = await versionsForTrainee(traineeId);
    return {
      trainee: { id: trainee.id, name: trainee.name, email: trainee.email },
      batchId,
      batches,
      latest: history[0] ?? null,
      history,
    };
  },

  async createVersion(user: AuthUser, traineeId: string, body: unknown) {
    const input = parseSave(body);
    const trainee = await prisma.user.findUnique({
      where: { id: traineeId },
      select: { id: true, role: true },
    });
    if (!trainee || !isLearner(trainee.role)) {
      throw ApiError.notFound("Trainee not found");
    }

    const scopes = await accessibleScopes(user, traineeId);
    if (scopes.length === 0) {
      throw ApiError.forbidden("Only trainers assigned to this trainee can edit SWOT.");
    }
    // One SWOT per trainee; the scope only records where the author was working.
    const scope = resolveScope(scopes, input.batchId) ?? scopes[0];

    if (scope.kind === "batch") {
      await trainerCanAccessBatch(user, scope.id);
      await requireEnrolled(traineeId, scope.id);
    } else {
      await trainerCanAccessDirectEnrollment(user, scope.enrollmentId);
    }

    const created = await prisma.traineeSwot.create({
      data: {
        traineeId,
        batchId: scope.kind === "batch" ? scope.id : null,
        enrollmentId: scope.kind === "direct" ? scope.enrollmentId : null,
        authorId: user.id,
        strengths: input.strengths,
        weaknesses: input.weaknesses,
        opportunities: input.opportunities,
        threats: input.threats,
        notes: input.notes,
        sharedWithTrainee: false,
      },
      select: swotSelect,
    });
    return { swot: toSwot(created) };
  },

  async batchStatus(user: AuthUser, batchId: string) {
    await trainerCanAccessBatch(user, batchId);
    const enrollments = await prisma.enrollment.findMany({
      where: { batchId, status: { not: "REMOVED" } },
      select: { userId: true },
    });
    const swots = await prisma.traineeSwot.findMany({
      where: { traineeId: { in: enrollments.map((row) => row.userId) } },
      select: { traineeId: true, createdAt: true },
      orderBy: { createdAt: "desc" },
    });
    const latest = new Map<string, Date>();
    for (const row of swots) {
      if (!latest.has(row.traineeId)) {
        latest.set(row.traineeId, row.createdAt);
      }
    }
    return {
      trainees: enrollments.map((row) => {
        const updated = latest.get(row.userId);
        return {
          traineeId: row.userId,
          hasSwot: Boolean(updated),
          lastUpdatedAt: updated ? updated.toISOString() : null,
        };
      }),
    };
  },

  async suggest(user: AuthUser, traineeId: string, batchId: string) {
    const scopes = await accessibleScopes(user, traineeId);
    const scope = resolveScope(scopes, batchId);
    if (!scope) {
      const asBatch = await prisma.programBatch.findUnique({ where: { id: batchId }, select: { id: true } });
      if (asBatch) {
        await trainerCanAccessBatch(user, batchId);
        throw ApiError.notFound("That trainee is not enrolled in this batch.");
      }
      await trainerCanAccessDirectEnrollment(user, batchId);
      throw ApiError.notFound("That trainee is not enrolled in this course.");
    }

    const enrollment =
      scope.kind === "batch"
        ? await requireEnrolled(traineeId, scope.id)
        : await prisma.enrollment.findFirstOrThrow({
            where: { id: scope.enrollmentId, userId: traineeId, status: { not: "REMOVED" } },
            select: { id: true, programId: true, overallProgress: true },
          });

    const attempts = await prisma.assessmentAttempt.findMany({
      where: {
        enrollmentId: enrollment.id,
        status: { in: ["SUBMITTED", "TIMED_OUT"] },
        score: { not: null },
      },
      select: { score: true, passed: true, quiz: { select: { title: true } } },
      orderBy: { submittedAt: "desc" },
      take: 20,
    });
    const scored = attempts
      .map((row) => ({
        title: row.quiz.title,
        score: Number(row.score ?? 0),
        passed: row.passed === true,
      }))
      .sort((a, b) => b.score - a.score);
    const best = scored.filter((row) => row.passed).slice(0, 2);
    const worst = [...scored].sort((a, b) => a.score - b.score).filter((row) => !row.passed).slice(0, 2);
    const progress = Number(enrollment.overallProgress);
    const strengths = best.length
      ? best.map((row) => `${row.title}: ${Math.round(row.score)}%`).join("\n")
      : progress >= 70
        ? `Course progress is ${Math.round(progress)}%.`
        : "";
    const weaknesses = worst.length
      ? worst.map((row) => `${row.title}: ${Math.round(row.score)}%`).join("\n")
      : "";
    const opportunities =
      progress < 60 ? `Progress is ${Math.round(progress)}%. A short coaching check-in on the current lesson could help.` : "";
    const threats = worst.length >= 2 ? "Repeated low scores may block certification if they are not revisited." : "";
    return { strengths, weaknesses, opportunities, threats, notes: "" };
  },

  async adminView(traineeId: string) {
    const trainee = await prisma.user.findUnique({
      where: { id: traineeId },
      select: { id: true, name: true, email: true, role: true },
    });
    if (!trainee || !isLearner(trainee.role)) {
      throw ApiError.notFound("Trainee not found");
    }
    const history = await versionsForTrainee(traineeId);
    return {
      trainee: { id: trainee.id, name: trainee.name, email: trainee.email },
      latest: history[0] ?? null,
      history,
    };
  },
};
