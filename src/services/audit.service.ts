import { Prisma, Role, TraineeAuditAttachmentKind, TraineeAuditType } from "../generated/prisma";
import { prisma } from "../config/prisma";
import { fileStorage } from "../storage";
import { assertUploadFile } from "../storage/file-types";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import type { CreateAuditInput, ListAuditsQuery, UpdateAuditInput } from "../validators/audit.validators";
import { createAuditSchema, listAuditsQuerySchema, updateAuditSchema } from "../validators/audit.validators";

const CALL_MAX_BYTES = 50 * 1024 * 1024;
const CHAT_MAX_BYTES = 10 * 1024 * 1024;
const CHAT_MAX_FILES = 10;

const personSelect = { id: true, name: true, email: true } as const;

const auditInclude = {
  trainee: { select: personSelect },
  trainer: { select: personSelect },
  batch: { select: { id: true, name: true, program: { select: { id: true, title: true } } } },
  attachments: { orderBy: { uploadedAt: "asc" as const } },
} satisfies Prisma.TraineeAuditInclude;

type AuditRow = Prisma.TraineeAuditGetPayload<{ include: typeof auditInclude }>;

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

function parseCreate(body: unknown): CreateAuditInput {
  const parsed = createAuditSchema.safeParse(body);
  if (!parsed.success) {
    throw ApiError.badRequest("Check the audit fields.", fieldErrors(parsed.error));
  }
  return parsed.data;
}

function parseUpdate(body: unknown): UpdateAuditInput {
  const parsed = updateAuditSchema.safeParse(body);
  if (!parsed.success) {
    throw ApiError.badRequest("Check the audit fields.", fieldErrors(parsed.error));
  }
  return parsed.data;
}

function parseListQuery(query: unknown): ListAuditsQuery {
  const parsed = listAuditsQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw ApiError.badRequest("Invalid audit filters.", fieldErrors(parsed.error));
  }
  return parsed.data;
}

function toNumber(value: Prisma.Decimal | number | null | undefined): number {
  if (value == null) {
    return 0;
  }
  return typeof value === "number" ? value : Number(value);
}

function parseAuditDate(value?: string | null): Date {
  if (!value) {
    const today = new Date();
    return new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) {
    throw ApiError.badRequest("Check the audit fields.", { auditDate: "Use YYYY-MM-DD for the audit date." });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return new Date(Date.UTC(year, month - 1, day));
}

function attachmentPayload(row: AuditRow["attachments"][number]) {
  return {
    id: row.id,
    kind: row.kind,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    uploadedAt: row.uploadedAt.toISOString(),
    url: `/api/v1/trainer/audits/attachments/${row.id}`,
  };
}

function toAuditPayload(row: AuditRow) {
  return {
    id: row.id,
    traineeId: row.traineeId,
    batchId: row.batchId,
    trainerId: row.trainerId,
    auditType: row.auditType,
    auditDate: row.auditDate.toISOString().slice(0, 10),
    callDurationSeconds: row.callDurationSeconds,
    score: toNumber(row.score),
    maxScore: toNumber(row.maxScore),
    feedback: row.feedback,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    edited: row.updatedAt.getTime() - row.createdAt.getTime() > 1000,
    trainee: row.trainee,
    trainer: row.trainer,
    batch: {
      id: row.batch.id,
      name: row.batch.name,
      programId: row.batch.program.id,
      programTitle: row.batch.program.title,
    },
    attachments: row.attachments.map(attachmentPayload),
  };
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
    },
  });
  if (!batch) {
    throw ApiError.notFound("Batch not found");
  }
  if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) {
    return batch;
  }
  if (user.role !== Role.TRAINER) {
    throw ApiError.forbidden();
  }
  const assigned =
    batch.createdByUserId === user.id || batch.trainers.some((trainer) => trainer.userId === user.id);
  if (!assigned) {
    throw ApiError.forbidden("You can only manage audits for batches you are assigned to.");
  }
  return batch;
}

async function requireEnrolled(traineeId: string, batchId: string) {
  const enrollment = await prisma.enrollment.findFirst({
    where: { userId: traineeId, batchId, status: { not: "REMOVED" } },
    select: { id: true, user: { select: personSelect } },
  });
  if (!enrollment) {
    throw ApiError.notFound("That trainee is not enrolled in this batch.");
  }
  return enrollment;
}

async function requireAuditAccess(user: AuthUser, auditId: string) {
  const audit = await prisma.traineeAudit.findFirst({
    where: { id: auditId, deletedAt: null },
    include: auditInclude,
  });
  if (!audit) {
    throw ApiError.notFound("Audit not found");
  }
  await trainerCanAccessBatch(user, audit.batchId);
  return audit;
}

function assertCanEdit(user: AuthUser, audit: { trainerId: string }) {
  if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) {
    return;
  }
  if (audit.trainerId !== user.id) {
    throw ApiError.forbidden("Only the trainer who created this audit can edit or delete it.");
  }
}

type UploadedFile = Express.Multer.File;

function asFiles(files: Express.Multer.File[] | { [field: string]: Express.Multer.File[] } | undefined): UploadedFile[] {
  if (!files) {
    return [];
  }
  if (Array.isArray(files)) {
    return files;
  }
  return Object.values(files).flat();
}

function validateCallFiles(files: UploadedFile[]) {
  if (files.length !== 1) {
    throw ApiError.badRequest("Check the audit fields.", {
      recording: "Call audits require exactly one recording.",
    });
  }
  const file = files[0]!;
  const error = assertUploadFile({
    fileName: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
    purpose: "CALL_RECORDING",
    allowedTypes: "mp3,wav,m4a,ogg,webm",
    maxBytes: CALL_MAX_BYTES,
  });
  if (error) {
    throw ApiError.badRequest("Check the audit fields.", { recording: error });
  }
  if (!file.mimetype.startsWith("audio/") && file.mimetype !== "application/octet-stream" && file.mimetype !== "video/webm") {
    throw ApiError.badRequest("Check the audit fields.", { recording: "Upload an audio recording." });
  }
}

function validateChatFiles(files: UploadedFile[]) {
  if (files.length < 1) {
    throw ApiError.badRequest("Check the audit fields.", {
      screenshots: "Chat audits require at least one screenshot.",
    });
  }
  if (files.length > CHAT_MAX_FILES) {
    throw ApiError.badRequest("Check the audit fields.", {
      screenshots: `Upload at most ${CHAT_MAX_FILES} screenshots.`,
    });
  }
  for (const file of files) {
    const error = assertUploadFile({
      fileName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      purpose: "LESSON_ATTACHMENT",
      allowedTypes: "png,jpg,jpeg,webp",
      maxBytes: CHAT_MAX_BYTES,
    });
    if (error) {
      throw ApiError.badRequest("Check the audit fields.", { screenshots: error });
    }
  }
}

async function storeFiles(
  auditId: string,
  auditType: TraineeAuditType,
  files: UploadedFile[],
): Promise<Array<{ kind: TraineeAuditAttachmentKind; file: UploadedFile; stored: Awaited<ReturnType<typeof fileStorage.save>> }>> {
  const saved: Array<{
    kind: TraineeAuditAttachmentKind;
    file: UploadedFile;
    stored: Awaited<ReturnType<typeof fileStorage.save>>;
  }> = [];
  try {
    for (const file of files) {
      const kind =
        auditType === TraineeAuditType.CALL
          ? TraineeAuditAttachmentKind.RECORDING
          : TraineeAuditAttachmentKind.SCREENSHOT;
      const stored = await fileStorage.save(
        {
          buffer: file.buffer,
          originalName: file.originalname,
          mimeType: file.mimetype,
          size: file.size,
          folder: `audits/${auditId}`,
          visibility: "private",
        },
        "",
      );
      saved.push({ kind, file, stored });
    }
    return saved;
  } catch (error) {
    await Promise.all(saved.map((item) => fileStorage.delete(item.stored.key).catch(() => undefined)));
    throw error;
  }
}

export const auditService = {
  async listBatches(user: AuthUser) {
    if (user.role !== Role.TRAINER && user.role !== Role.ADMIN && user.role !== Role.SUPER_ADMIN) {
      throw ApiError.forbidden();
    }
    const where =
      user.role === Role.TRAINER
        ? {
            OR: [{ createdByUserId: user.id }, { trainers: { some: { userId: user.id } } }],
          }
        : {};
    const batches = await prisma.programBatch.findMany({
      where: { ...where, linkedFromBatchId: null },
      select: {
        id: true,
        name: true,
        code: true,
        startDate: true,
        program: { select: { id: true, title: true } },
        _count: { select: { enrollments: { where: { status: { not: "REMOVED" } } } } },
      },
      orderBy: [{ startDate: "desc" }, { createdAt: "desc" }],
    });
    return {
      batches: batches.map((batch) => ({
        id: batch.id,
        name: batch.name,
        code: batch.code,
        startDate: batch.startDate?.toISOString() ?? null,
        programId: batch.program.id,
        programTitle: batch.program.title,
        traineeCount: batch._count.enrollments,
      })),
    };
  },

  async listBatchTrainees(user: AuthUser, batchId: string) {
    await trainerCanAccessBatch(user, batchId);
    const enrollments = await prisma.enrollment.findMany({
      where: { batchId, status: { not: "REMOVED" } },
      select: {
        id: true,
        user: { select: personSelect },
      },
      orderBy: { user: { name: "asc" } },
    });
    const traineeIds = enrollments.map((row) => row.user.id);
    const audits = await prisma.traineeAudit.findMany({
      where: { batchId, traineeId: { in: traineeIds }, deletedAt: null },
      select: { traineeId: true, auditDate: true, score: true, maxScore: true },
      orderBy: { auditDate: "desc" },
    });
    const byTrainee = new Map<
      string,
      { count: number; lastAuditDate: string | null; scoreSum: number; scoreCount: number }
    >();
    for (const id of traineeIds) {
      byTrainee.set(id, { count: 0, lastAuditDate: null, scoreSum: 0, scoreCount: 0 });
    }
    for (const audit of audits) {
      const bucket = byTrainee.get(audit.traineeId);
      if (!bucket) {
        continue;
      }
      bucket.count += 1;
      if (!bucket.lastAuditDate) {
        bucket.lastAuditDate = audit.auditDate.toISOString().slice(0, 10);
      }
      bucket.scoreSum += toNumber(audit.score);
      bucket.scoreCount += 1;
    }
    return {
      trainees: enrollments.map((row) => {
        const stats = byTrainee.get(row.user.id)!;
        return {
          id: row.user.id,
          name: row.user.name,
          email: row.user.email,
          enrollmentId: row.id,
          auditCount: stats.count,
          lastAuditDate: stats.lastAuditDate,
          averageScore: stats.scoreCount ? Math.round((stats.scoreSum / stats.scoreCount) * 100) / 100 : null,
        };
      }),
    };
  },

  async list(user: AuthUser, queryRaw: unknown) {
    const query = parseListQuery(queryRaw);
    if (query.batchId) {
      await trainerCanAccessBatch(user, query.batchId);
    } else if (user.role === Role.TRAINER) {
      // Scope to trainer batches when no batch filter is provided.
    } else if (user.role !== Role.ADMIN && user.role !== Role.SUPER_ADMIN) {
      throw ApiError.forbidden();
    }

    const trainerBatchFilter =
      user.role === Role.TRAINER && !query.batchId
        ? {
            batch: {
              OR: [{ createdByUserId: user.id }, { trainers: { some: { userId: user.id } } }],
            },
          }
        : {};

    const where: Prisma.TraineeAuditWhereInput = {
      deletedAt: null,
      ...(query.batchId ? { batchId: query.batchId } : {}),
      ...(query.traineeId ? { traineeId: query.traineeId } : {}),
      ...(query.type ? { auditType: query.type } : {}),
      ...(query.from || query.to
        ? {
            auditDate: {
              ...(query.from ? { gte: parseAuditDate(query.from) } : {}),
              ...(query.to ? { lte: parseAuditDate(query.to) } : {}),
            },
          }
        : {}),
      ...trainerBatchFilter,
    };

    const skip = (query.page - 1) * query.pageSize;
    const [total, rows] = await Promise.all([
      prisma.traineeAudit.count({ where }),
      prisma.traineeAudit.findMany({
        where,
        include: auditInclude,
        orderBy: [{ auditDate: "desc" }, { createdAt: "desc" }],
        skip,
        take: query.pageSize,
      }),
    ]);

    return {
      audits: rows.map(toAuditPayload),
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  },

  async get(user: AuthUser, auditId: string) {
    const audit = await requireAuditAccess(user, auditId);
    return { audit: toAuditPayload(audit) };
  },

  async traineeSummary(user: AuthUser, traineeId: string, batchId: string) {
    await trainerCanAccessBatch(user, batchId);
    await requireEnrolled(traineeId, batchId);
    const audits = await prisma.traineeAudit.findMany({
      where: { traineeId, batchId, deletedAt: null },
      include: auditInclude,
      orderBy: [{ auditDate: "asc" }, { createdAt: "asc" }],
    });
    const callCount = audits.filter((row) => row.auditType === TraineeAuditType.CALL).length;
    const chatCount = audits.filter((row) => row.auditType === TraineeAuditType.CHAT).length;
    const averageScore =
      audits.length === 0
        ? null
        : Math.round((audits.reduce((sum, row) => sum + toNumber(row.score), 0) / audits.length) * 100) / 100;
    return {
      summary: {
        total: audits.length,
        callCount,
        chatCount,
        averageScore,
        trend: audits.map((row) => ({
          id: row.id,
          auditDate: row.auditDate.toISOString().slice(0, 10),
          auditType: row.auditType,
          score: toNumber(row.score),
          maxScore: toNumber(row.maxScore),
        })),
      },
      audits: [...audits].reverse().map(toAuditPayload),
    };
  },

  async create(user: AuthUser, body: unknown, uploaded: Express.Multer.File[] | { [field: string]: Express.Multer.File[] } | undefined) {
    if (user.role !== Role.TRAINER) {
      throw ApiError.forbidden("Only trainers can create audits.");
    }
    const input = parseCreate(body);
    await trainerCanAccessBatch(user, input.batchId);
    await requireEnrolled(input.traineeId, input.batchId);

    const files = asFiles(uploaded);
    if (input.auditType === "CALL") {
      validateCallFiles(files);
    } else {
      validateChatFiles(files);
    }

    const auditDate = parseAuditDate(input.auditDate);
    const created = await prisma.traineeAudit.create({
      data: {
        traineeId: input.traineeId,
        batchId: input.batchId,
        trainerId: user.id,
        auditType: input.auditType,
        auditDate,
        callDurationSeconds: input.auditType === "CALL" ? input.callDurationSeconds : null,
        score: input.score,
        maxScore: input.maxScore,
        feedback: input.feedback,
      },
    });

    try {
      const storedFiles = await storeFiles(created.id, input.auditType as TraineeAuditType, files);
      await prisma.traineeAuditAttachment.createMany({
        data: storedFiles.map((item) => ({
          auditId: created.id,
          kind: item.kind,
          fileKey: item.stored.key,
          fileName: item.file.originalname,
          mimeType: item.file.mimetype,
          sizeBytes: item.file.size,
          storageProvider: item.stored.provider,
        })),
      });
    } catch (error) {
      await prisma.traineeAudit.delete({ where: { id: created.id } }).catch(() => undefined);
      throw error;
    }

    const saved = await prisma.traineeAudit.findUniqueOrThrow({
      where: { id: created.id },
      include: auditInclude,
    });
    return { audit: toAuditPayload(saved) };
  },

  async update(user: AuthUser, auditId: string, body: unknown) {
    const existing = await requireAuditAccess(user, auditId);
    assertCanEdit(user, existing);
    const input = parseUpdate(body);

    if (existing.auditType === TraineeAuditType.CHAT && input.callDurationSeconds != null) {
      throw ApiError.badRequest("Check the audit fields.", {
        callDurationSeconds: "Chat audits cannot include call duration.",
      });
    }
    if (existing.auditType === TraineeAuditType.CALL && input.callDurationSeconds === null) {
      throw ApiError.badRequest("Check the audit fields.", {
        callDurationSeconds: "Call duration is required for Call audits.",
      });
    }

    const nextScore = input.score ?? toNumber(existing.score);
    const nextMax = input.maxScore ?? toNumber(existing.maxScore);
    if (nextScore > nextMax) {
      throw ApiError.badRequest("Check the audit fields.", {
        score: "Score cannot be higher than the max score.",
      });
    }

    const saved = await prisma.traineeAudit.update({
      where: { id: auditId },
      data: {
        ...(input.auditDate !== undefined ? { auditDate: parseAuditDate(input.auditDate) } : {}),
        ...(input.callDurationSeconds !== undefined ? { callDurationSeconds: input.callDurationSeconds } : {}),
        ...(input.score !== undefined ? { score: input.score } : {}),
        ...(input.maxScore !== undefined ? { maxScore: input.maxScore } : {}),
        ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
      },
      include: auditInclude,
    });
    return { audit: toAuditPayload(saved) };
  },

  async remove(user: AuthUser, auditId: string) {
    const existing = await requireAuditAccess(user, auditId);
    assertCanEdit(user, existing);
    await prisma.traineeAudit.update({
      where: { id: auditId },
      data: { deletedAt: new Date() },
    });
    return { deleted: true };
  },

  async getAttachment(user: AuthUser, attachmentId: string) {
    const attachment = await prisma.traineeAuditAttachment.findUnique({
      where: { id: attachmentId },
      include: {
        audit: {
          select: { id: true, batchId: true, deletedAt: true },
        },
      },
    });
    if (!attachment || attachment.audit.deletedAt) {
      throw ApiError.notFound("Attachment not found");
    }
    await trainerCanAccessBatch(user, attachment.audit.batchId);
    const buffer = await fileStorage.get(attachment.fileKey);
    if (!buffer) {
      throw ApiError.notFound("This file is currently unavailable.");
    }
    return {
      buffer,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType || "application/octet-stream",
      sizeBytes: attachment.sizeBytes,
    };
  },
};
