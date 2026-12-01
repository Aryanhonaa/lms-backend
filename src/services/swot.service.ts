import { Prisma, Role } from "../generated/prisma";
import { prisma } from "../config/prisma";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import { saveSwotSchema, type SaveSwotInput } from "../validators/swot.validators";

const swotSelect = {
  id: true,
  traineeId: true,
  batchId: true,
  strengths: true,
  weaknesses: true,
  opportunities: true,
  threats: true,
  notes: true,
  sharedWithTrainee: true,
  createdAt: true,
  updatedAt: true,
  author: { select: { id: true, name: true } },
  batch: { select: { id: true, name: true, program: { select: { id: true, title: true } } } },
} satisfies Prisma.TraineeSwotSelect;

type SwotRow = Prisma.TraineeSwotGetPayload<{ select: typeof swotSelect }>;

function toSwot(row: SwotRow) {
  return {
    id: row.id,
    traineeId: row.traineeId,
    batchId: row.batchId,
    batchName: row.batch.name,
    programId: row.batch.program.id,
    programTitle: row.batch.program.title,
    strengths: row.strengths,
    weaknesses: row.weaknesses,
    opportunities: row.opportunities,
    threats: row.threats,
    notes: row.notes,
    sharedWithTrainee: row.sharedWithTrainee,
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

async function accessibleBatches(user: AuthUser, traineeId: string) {
  const enrollments = await prisma.enrollment.findMany({
    where: { userId: traineeId, status: { not: "REMOVED" } },
    select: {
      id: true,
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
    },
    orderBy: { createdAt: "desc" },
  });
  return enrollments
    .filter((row) => {
      if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) {
        return true;
      }
      return (
        isTrainerOnBatch(user.id, row.batch) ||
        (row.batch.linkedFrom ? isTrainerOnBatch(user.id, row.batch.linkedFrom) : false)
      );
    })
    .map((row) => ({
      id: row.batch.id,
      name: row.batch.name,
      programId: row.batch.program.id,
      programTitle: row.batch.program.title,
      enrollmentId: row.id,
      rootBatchId: row.batch.linkedFrom?.id ?? row.batch.id,
      rootBatchName: row.batch.linkedFrom?.name ?? row.batch.name,
    }));
}

async function versionsFor(traineeId: string, batchId: string) {
  const rows = await prisma.traineeSwot.findMany({
    where: { traineeId, batchId },
    select: swotSelect,
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toSwot);
}

export const swotService = {
  parseSave,

  async trainerView(user: AuthUser, traineeId: string, batchIdRaw?: string) {
    const trainee = await prisma.user.findUnique({
      where: { id: traineeId },
      select: { id: true, name: true, email: true, role: true },
    });
    if (!trainee || trainee.role !== Role.TRAINEE) {
      throw ApiError.notFound("Trainee not found");
    }
    const batches = await accessibleBatches(user, traineeId);
    if (batches.length === 0) {
      throw ApiError.forbidden("Only trainers assigned to this trainee's batch can view SWOT.");
    }
    // Accept either a course-batch id or the root family id from the trainees roster.
    const requested = batchIdRaw
      ? batches.find((row) => row.id === batchIdRaw || row.rootBatchId === batchIdRaw)
      : undefined;
    if (batchIdRaw && !requested) {
      await trainerCanAccessBatch(user, batchIdRaw);
      throw ApiError.notFound("That trainee is not enrolled in this batch.");
    }
    const anchor = requested ?? batches[0];
    const root = batches.find((row) => row.id === anchor.rootBatchId);
    const batchId = root?.id ?? anchor.id;
    const history = await versionsFor(traineeId, batchId);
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
    await trainerCanAccessBatch(user, input.batchId);
    await requireEnrolled(traineeId, input.batchId);
    const trainee = await prisma.user.findUnique({
      where: { id: traineeId },
      select: { id: true, role: true },
    });
    if (!trainee || trainee.role !== Role.TRAINEE) {
      throw ApiError.notFound("Trainee not found");
    }
    const created = await prisma.traineeSwot.create({
      data: {
        traineeId,
        batchId: input.batchId,
        authorId: user.id,
        strengths: input.strengths,
        weaknesses: input.weaknesses,
        opportunities: input.opportunities,
        threats: input.threats,
        notes: input.notes,
        sharedWithTrainee: input.sharedWithTrainee,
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
      where: { batchId, traineeId: { in: enrollments.map((row) => row.userId) } },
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
    await trainerCanAccessBatch(user, batchId);
    const enrollment = await requireEnrolled(traineeId, batchId);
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
    if (!trainee || trainee.role !== Role.TRAINEE) {
      throw ApiError.notFound("Trainee not found");
    }
    const rows = await prisma.traineeSwot.findMany({
      where: { traineeId },
      select: swotSelect,
      orderBy: { createdAt: "desc" },
    });
    const byBatch = new Map<string, ReturnType<typeof toSwot>[]>();
    for (const row of rows) {
      const swot = toSwot(row);
      const list = byBatch.get(swot.batchId) ?? [];
      list.push(swot);
      byBatch.set(swot.batchId, list);
    }
    return {
      trainee: { id: trainee.id, name: trainee.name, email: trainee.email },
      batches: [...byBatch.values()].map((history) => ({
        batchId: history[0].batchId,
        batchName: history[0].batchName,
        programTitle: history[0].programTitle,
        latest: history[0],
        history,
      })),
    };
  },

  async traineeShared(user: AuthUser) {
    const rows = await prisma.traineeSwot.findMany({
      where: { traineeId: user.id, sharedWithTrainee: true },
      select: swotSelect,
      orderBy: { createdAt: "desc" },
    });
    const seen = new Set<string>();
    const swots = [];
    for (const row of rows) {
      if (seen.has(row.batchId)) {
        continue;
      }
      seen.add(row.batchId);
      swots.push({ ...toSwot(row), notes: "" });
    }
    return { swots };
  },
};
