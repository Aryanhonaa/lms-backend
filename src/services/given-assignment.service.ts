import {
  AnnouncementAudience,
  EnrollmentStatus,
  Prisma,
  Role,
  TrainerAssignmentStatus,
  TrainerSubmissionStatus,
  TrainerSubmissionType,
} from "../generated/prisma";
import { prisma } from "../config/prisma";
import { fileStorage } from "../storage";
import { assertUploadFile } from "../storage/file-types";
import { assertSafeStorageKey } from "../storage/object-keys";
import { isLearner } from "../utils/roles";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import type {
  CreateGivenAssignmentInput,
  GradeGivenSubmissionInput,
  SubmitGivenAssignmentInput,
  UpdateGivenAssignmentInput,
} from "../validators/given-assignment.validators";
import { batchService } from "./batch.service";
import { programService } from "./program.service";

const FILE_EXTENSIONS = ["pdf", "doc", "docx", "png", "jpg", "jpeg", "zip", "txt"];
const STORAGE_PREFIX = "storage:";
const KATHMANDU = "Asia/Kathmandu";

type Attachment = { label: string; url: string };

function kathmandu(value: Date | null): string {
  if (!value) {
    return "No due date set";
  }
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: KATHMANDU,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value);
}

function assignmentNoticeBody(input: {
  audienceLabel: string;
  dueAt: Date | null;
  instructions?: string;
  extra?: string;
}) {
  const lines = [input.audienceLabel, `Due: ${kathmandu(input.dueAt)}`];
  const blurb = input.instructions?.replace(/\s+/g, " ").trim();
  if (blurb) {
    lines.push(blurb.length > 180 ? `${blurb.slice(0, 177)}…` : blurb);
  }
  if (input.extra) {
    lines.push(input.extra);
  }
  lines.push("Open the assignment to view details and submit.");
  return lines.join("\n");
}

function asAttachments(value: unknown): Attachment[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") {
      return [];
    }
    const row = item as { label?: unknown; url?: unknown };
    if (typeof row.label !== "string" || typeof row.url !== "string") {
      return [];
    }
    return [{ label: row.label, url: row.url }];
  });
}

function isStoredFileRef(value: string): boolean {
  return value.startsWith(STORAGE_PREFIX);
}

function parseStoredFileRef(value: string): { key: string; fileName: string } {
  const raw = value.slice(STORAGE_PREFIX.length);
  const pipe = raw.indexOf("|");
  const keyPart = pipe >= 0 ? raw.slice(0, pipe) : raw;
  const namePart = pipe >= 0 ? raw.slice(pipe + 1) : "";
  const key = assertSafeStorageKey(keyPart);
  let fileName = "Uploaded file";
  if (namePart) {
    try {
      fileName = decodeURIComponent(namePart) || fileName;
    } catch {
      fileName = namePart;
    }
  } else {
    fileName = key.split("/").pop() || fileName;
  }
  return { key, fileName };
}

function fileExtension(url: string): string {
  const path = url.split("?")[0] ?? url;
  const name = isStoredFileRef(path) ? parseStoredFileRef(path).fileName : path;
  const part = name.split(".").pop()?.toLowerCase() ?? "";
  return part;
}

function fileRefFromKey(key: string, fileName: string): string {
  return `${STORAGE_PREFIX}${key}|${encodeURIComponent(fileName)}`;
}

function displayNameFromFileRef(value: string): string {
  if (isStoredFileRef(value)) {
    return parseStoredFileRef(value).fileName;
  }
  try {
    const parsed = new URL(value);
    return parsed.pathname.split("/").filter(Boolean).pop() || value;
  } catch {
    return value;
  }
}

function mimeFromExtension(ext: string): string {
  const map: Record<string, string> = {
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    zip: "application/zip",
    txt: "text/plain",
  };
  return map[ext] ?? "application/octet-stream";
}

function assertSubmissionContent(type: TrainerSubmissionType, input: SubmitGivenAssignmentInput) {
  const text = input.text.trim();
  const link = input.linkUrl.trim();
  const files = input.fileUrls;
  if (link && !/^https?:\/\//i.test(link)) {
    throw ApiError.badRequest("Link must start with http:// or https://");
  }
  for (const url of files) {
    if (isStoredFileRef(url)) {
      if (!FILE_EXTENSIONS.includes(fileExtension(url))) {
        throw ApiError.badRequest(`Files must be one of: ${FILE_EXTENSIONS.join(", ")}`);
      }
      continue;
    }
    if (!/^https?:\/\//i.test(url)) {
      throw ApiError.badRequest("Files must be uploaded here or linked with http:// or https://");
    }
    if (!FILE_EXTENSIONS.includes(fileExtension(url))) {
      throw ApiError.badRequest(`Files must be one of: ${FILE_EXTENSIONS.join(", ")}`);
    }
  }
  if (type === "TEXT" && !text) {
    throw ApiError.badRequest("Add a written response before submitting.");
  }
  if (type === "FILE" && files.length === 0) {
    throw ApiError.badRequest("Upload at least one file before submitting.");
  }
  if (type === "LINK" && !link) {
    throw ApiError.badRequest("Add a link before submitting.");
  }
  if (type === "ANY" && !text && !link && files.length === 0) {
    throw ApiError.badRequest("Add a response, upload a file, or add a URL before submitting.");
  }
}

async function batchForTrainer(user: AuthUser, batchId: string) {
  // Same access rule as the Assignments batch picker: creator, assigned trainer, or program trainer.
  await batchService.requireBatchAccess(user, batchId);
  const batch = await prisma.programBatch.findUnique({
    where: { id: batchId },
    include: { program: { select: { id: true, title: true } } },
  });
  if (!batch) {
    throw ApiError.notFound("Batch not found");
  }
  return batch;
}

async function assertAssignmentAccess(
  user: AuthUser,
  assignment: { batchId: string | null; createdById: string },
) {
  if (user.role === "ADMIN" || user.role === "SUPER_ADMIN") {
    return;
  }
  if (assignment.batchId) {
    await batchForTrainer(user, assignment.batchId);
    return;
  }
  if (assignment.createdById === user.id) {
    return;
  }
  throw ApiError.forbidden();
}

async function trainerBatchIds(userId: string): Promise<string[]> {
  const [assigned, created] = await Promise.all([
    prisma.batchTrainer.findMany({ where: { userId }, select: { batchId: true } }),
    prisma.programBatch.findMany({ where: { createdByUserId: userId }, select: { id: true } }),
  ]);
  return [...new Set([...assigned.map((row) => row.batchId), ...created.map((row) => row.id)])];
}

async function enrolledIds(batchId: string, traineeIds?: string[]) {
  const rows = await prisma.enrollment.findMany({
    where: {
      batchId,
      status: { notIn: [EnrollmentStatus.REMOVED, EnrollmentStatus.WITHDRAWN, EnrollmentStatus.TERMINATED] },
      ...(traineeIds ? { userId: { in: traineeIds } } : {}),
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((row) => row.userId))];
}

async function salesExecutiveIdsForTrainer(
  trainerId: string,
  programId?: string | null,
  traineeIds?: string[],
) {
  const rows = await prisma.directEnrollmentTrainer.findMany({
    where: {
      trainerId,
      enrollment: {
        batchId: null,
        status: { notIn: [EnrollmentStatus.REMOVED, EnrollmentStatus.WITHDRAWN, EnrollmentStatus.TERMINATED] },
        ...(programId ? { programId } : {}),
        ...(traineeIds ? { userId: { in: traineeIds } } : {}),
        user: { role: Role.SALES_EXECUTIVE, isActive: true },
      },
    },
    select: { enrollment: { select: { userId: true } } },
  });
  return [...new Set(rows.map((row) => row.enrollment.userId))];
}

async function assertTrainerProgramAccess(user: AuthUser, programId: string) {
  const owned = await programService.listProgramIdsForTrainer(user.id);
  if (owned.includes(programId)) {
    return;
  }
  const direct = await prisma.directEnrollmentTrainer.findFirst({
    where: { trainerId: user.id, enrollment: { programId, batchId: null } },
    select: { id: true },
  });
  if (!direct && user.role !== "ADMIN" && user.role !== "SUPER_ADMIN") {
    throw ApiError.forbidden();
  }
}

async function resolveTargets(
  user: AuthUser,
  batchId: string | null | undefined,
  programId: string | null | undefined,
  target: CreateGivenAssignmentInput["target"],
) {
  if (target.type === "SALES_EXECUTIVES") {
    if (target.all) {
      const ids = await salesExecutiveIdsForTrainer(user.id, programId);
      if (ids.length === 0) {
        throw ApiError.badRequest(
          programId
            ? "No Sales Executives are assigned to you on that course."
            : "No Sales Executives are assigned to you yet.",
        );
      }
      return ids;
    }
    const requested = target.traineeIds ?? [];
    if (requested.length === 0) {
      throw ApiError.badRequest("Choose at least one Sales Executive.");
    }
    const ids = await salesExecutiveIdsForTrainer(user.id, programId, requested);
    if (ids.length !== new Set(requested).size) {
      throw ApiError.badRequest("Every Sales Executive must be assigned to you.");
    }
    return ids;
  }
  if (!batchId) {
    throw ApiError.badRequest("Choose a batch.");
  }
  if (target.type === "BATCH") {
    const ids = await enrolledIds(batchId);
    if (ids.length === 0) {
      throw ApiError.badRequest("This batch has no trainees to assign.");
    }
    return ids;
  }
  const requested = target.traineeIds ?? [];
  if (requested.length === 0) {
    throw ApiError.badRequest("Choose at least one trainee.");
  }
  const ids = await enrolledIds(batchId, requested);
  if (ids.length !== new Set(requested).size) {
    throw ApiError.badRequest("Every trainee must be enrolled in this batch.");
  }
  return ids;
}

async function notifyTrainees(input: {
  title: string;
  body: string;
  href: string;
  programId: string | null;
  batchId: string | null;
  authorId: string;
  traineeIds: string[];
}) {
  if (input.traineeIds.length === 0) {
    return;
  }
  await prisma.announcement.create({
    data: {
      title: input.title,
      body: `${input.body}\n\n[[action:${input.href}]]`,
      audience: AnnouncementAudience.TRAINEES_SELECTED,
      programId: input.programId,
      batchId: input.batchId,
      createdByUserId: input.authorId,
      recipients: { create: input.traineeIds.map((userId) => ({ userId })) },
    },
  });
}

function counts(submissions: Array<{ status: TrainerSubmissionStatus; isLate: boolean }>, assigned: number) {
  const submitted = submissions.filter((row) => row.status === "SUBMITTED" || row.status === "GRADED" || row.status === "RETURNED_FOR_CHANGES").length;
  return {
    assigned,
    submitted,
    late: submissions.filter((row) => row.isLate).length,
    graded: submissions.filter((row) => row.status === "GRADED").length,
    waiting: submissions.filter((row) => row.status === "SUBMITTED").length,
  };
}

function toListItem(row: {
  id: string;
  title: string;
  status: TrainerAssignmentStatus;
  dueAt: Date | null;
  batch: { id: string; name: string } | null;
  program: { id: string; title: string } | null;
  createdBy: { id: string; name: string };
  targets: Array<{ id: string }>;
  submissions: Array<{ status: TrainerSubmissionStatus; isLate: boolean }>;
  submissionType: TrainerSubmissionType;
  maxMarks: number | null;
}) {
  return {
    id: row.id,
    source: "TRAINER" as const,
    title: row.title,
    status: row.status,
    dueAt: row.dueAt?.toISOString() ?? null,
    submissionType: row.submissionType,
    maxMarks: row.maxMarks,
    batch: row.batch,
    program: row.program,
    createdBy: row.createdBy,
    counts: counts(row.submissions, row.targets.length),
  };
}

const listInclude = {
  batch: { select: { id: true, name: true } },
  program: { select: { id: true, title: true } },
  createdBy: { select: { id: true, name: true } },
  targets: { select: { id: true } },
  submissions: { select: { status: true, isLate: true } },
} as const;

export const givenAssignmentService = {
  async create(user: AuthUser, input: CreateGivenAssignmentInput) {
    const salesScope = input.target.type === "SALES_EXECUTIVES";
    let batch: Awaited<ReturnType<typeof batchForTrainer>> | null = null;
    let programId: string | null = input.programId ?? null;

    if (salesScope) {
      if (programId) {
        await assertTrainerProgramAccess(user, programId);
      }
    } else {
      if (!input.batchId) {
        throw ApiError.badRequest("Choose a batch.");
      }
      batch = await batchForTrainer(user, input.batchId);
      if (input.programId && input.programId !== batch.programId) {
        const familyId = batch.linkedFromBatchId ?? batch.id;
        const linked = await prisma.programBatch.findFirst({
          where: {
            programId: input.programId,
            OR: [{ id: familyId }, { linkedFromBatchId: familyId }],
          },
        });
        if (!linked) {
          throw ApiError.badRequest("That course is not part of this batch.");
        }
      }
      programId = input.programId ?? batch.programId;
    }

    const publishing = input.status === "PUBLISHED";
    const traineeIds = await resolveTargets(user, input.batchId, programId, input.target).catch((error) => {
      const softDraft =
        !publishing &&
        error instanceof ApiError &&
        (input.target.type === "BATCH" || (input.target.type === "SALES_EXECUTIVES" && input.target.all));
      if (softDraft) {
        return [] as string[];
      }
      throw error;
    });
    const created = await prisma.trainerAssignment.create({
      data: {
        title: input.title.trim(),
        instructions: input.instructions,
        batchId: salesScope ? null : input.batchId!,
        programId,
        createdById: user.id,
        dueAt: input.dueAt ? new Date(input.dueAt) : null,
        maxMarks: input.maxMarks ?? null,
        allowLate: input.allowLate,
        includeFuture: input.target.type === "BATCH" ? Boolean(input.includeFuture || input.target.includeFuture) : false,
        submissionType: input.submissionType,
        attachments: input.attachments,
        status: input.status,
        targets: { create: traineeIds.map((traineeId) => ({ traineeId })) },
      },
    });
    if (publishing) {
      await notifyTrainees({
        title: `New trainer assignment: ${created.title}`,
        body: assignmentNoticeBody({
          audienceLabel: salesScope ? "Audience: Sales Executives" : `Batch: ${batch!.name}`,
          dueAt: created.dueAt,
          instructions: created.instructions,
        }),
        href: `/trainee/assignments/given/${created.id}`,
        programId: created.programId,
        batchId: created.batchId,
        authorId: user.id,
        traineeIds,
      });
    }
    return this.getForTrainer(user, created.id);
  },

  async roster(user: AuthUser, options: { batchId?: string; scope?: string; programId?: string }) {
    if (options.scope === "sales") {
      if (options.programId) {
        await assertTrainerProgramAccess(user, options.programId);
      }
      const rows = await prisma.directEnrollmentTrainer.findMany({
        where: {
          trainerId: user.id,
          enrollment: {
            batchId: null,
            status: { notIn: [EnrollmentStatus.REMOVED, EnrollmentStatus.WITHDRAWN, EnrollmentStatus.TERMINATED] },
            ...(options.programId ? { programId: options.programId } : {}),
            user: { role: Role.SALES_EXECUTIVE, isActive: true },
          },
        },
        select: {
          enrollment: {
            select: { user: { select: { id: true, name: true, email: true } } },
          },
        },
        orderBy: { enrollment: { user: { name: "asc" } } },
      });
      const byId = new Map(rows.map((row) => [row.enrollment.user.id, row.enrollment.user]));
      return { trainees: [...byId.values()] };
    }
    if (!options.batchId) {
      return { trainees: [] };
    }
    await batchForTrainer(user, options.batchId);
    const rows = await prisma.enrollment.findMany({
      where: {
        batchId: options.batchId,
        status: { notIn: [EnrollmentStatus.REMOVED, EnrollmentStatus.WITHDRAWN, EnrollmentStatus.TERMINATED] },
      },
      select: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { user: { name: "asc" } },
    });
    return { trainees: rows.map((row) => row.user) };
  },

  async listForTrainer(user: AuthUser, batchId?: string, status?: string) {
    const whereStatus = status === "DRAFT" || status === "PUBLISHED" || status === "CLOSED" ? status : undefined;
    const isAdmin = user.role === "ADMIN" || user.role === "SUPER_ADMIN";
    if (batchId) {
      await batchForTrainer(user, batchId);
    }
    const allowedBatchIds = isAdmin || batchId ? null : await trainerBatchIds(user.id);
    const rows = await prisma.trainerAssignment.findMany({
      where: {
        ...(whereStatus ? { status: whereStatus } : {}),
        ...(batchId
          ? { batchId }
          : allowedBatchIds
            ? {
                OR: [{ batchId: { in: allowedBatchIds } }, { batchId: null, createdById: user.id }],
              }
            : {}),
      },
      include: listInclude,
      orderBy: [{ dueAt: "asc" }, { createdAt: "desc" }],
    });
    return { assignments: rows.map(toListItem) };
  },

  async reviewQueue(user: AuthUser, status: "SUBMITTED" | "GRADED" = "SUBMITTED") {
    const mine = user.role === "TRAINER";
    const where = {
      status,
      assignment: {
        status: { in: ["PUBLISHED" as const, "CLOSED" as const] },
        ...(mine
          ? {
              OR: [
                { createdById: user.id },
                { batch: { trainers: { some: { userId: user.id } } } },
              ],
            }
          : {}),
      },
    };
    const rows = await prisma.trainerAssignmentSubmission.findMany({
      where,
      include: {
        trainee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        assignment: {
          select: {
            id: true,
            title: true,
            maxMarks: true,
            batch: { select: { id: true, name: true } },
            program: { select: { id: true, title: true } },
          },
        },
      },
      orderBy: status === "GRADED" ? { gradedAt: "desc" } : { submittedAt: "asc" },
      take: 80,
    });
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [total, gradedThisWeek] = await Promise.all([
      prisma.trainerAssignmentSubmission.count({ where }),
      prisma.trainerAssignmentSubmission.count({
        where: {
          ...where,
          status: "GRADED",
          gradedAt: { gte: weekAgo },
        },
      }),
    ]);
    return {
      total,
      gradedThisWeek,
      submissions: rows.map((row) => ({
        id: row.id,
        assignmentId: row.assignment.id,
        title: row.assignment.title,
        maxMarks: row.assignment.maxMarks,
        batch: row.assignment.batch,
        program: row.assignment.program,
        trainee: row.trainee,
        submittedAt: row.submittedAt.toISOString(),
        gradedAt: row.gradedAt?.toISOString() ?? null,
        marks: row.marks,
        isLate: row.isLate,
        status: row.status,
        type: "ASSIGNMENT" as const,
      })),
    };
  },

  async pendingCount(trainerId: string) {
    return prisma.trainerAssignmentSubmission.count({
      where: {
        status: "SUBMITTED",
        assignment: {
          status: { in: ["PUBLISHED", "CLOSED"] },
          OR: [
            { createdById: trainerId },
            { batch: { trainers: { some: { userId: trainerId } } } },
          ],
        },
      },
    });
  },

  async getForTrainer(user: AuthUser, id: string) {
    const row = await prisma.trainerAssignment.findUnique({
      where: { id },
      include: {
        batch: { select: { id: true, name: true, programId: true } },
        program: { select: { id: true, title: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        targets: { include: { trainee: { select: { id: true, name: true, email: true } } }, orderBy: { trainee: { name: "asc" } } },
        submissions: {
          include: { trainee: { select: { id: true, name: true } }, gradedBy: { select: { id: true, name: true } } },
        },
      },
    });
    if (!row) {
      throw ApiError.notFound("Assignment not found");
    }
    await assertAssignmentAccess(user, row);
    const byTrainee = new Map(row.submissions.map((item) => [item.traineeId, item]));
    return {
      assignment: {
        id: row.id,
        source: "TRAINER" as const,
        title: row.title,
        instructions: row.instructions,
        status: row.status,
        dueAt: row.dueAt?.toISOString() ?? null,
        maxMarks: row.maxMarks,
        allowLate: row.allowLate,
        includeFuture: row.includeFuture,
        submissionType: row.submissionType,
        attachments: asAttachments(row.attachments),
        batch: row.batch,
        program: row.program,
        createdBy: row.createdBy,
      },
      trainees: row.targets.map((target) => {
        const submission = byTrainee.get(target.traineeId);
        // Keep SUBMITTED as reviewable even when late — LATE is only for overdue with no submission.
        const state = !submission
          ? row.dueAt && row.dueAt.getTime() < Date.now()
            ? "LATE"
            : "NOT_SUBMITTED"
          : submission.status;
        return {
          trainee: target.trainee,
          state,
          submission: submission
            ? {
                id: submission.id,
                text: submission.text,
                fileUrls: submission.fileUrls,
                linkUrl: submission.linkUrl,
                submittedAt: submission.submittedAt.toISOString(),
                isLate: submission.isLate,
                status: submission.status,
                marks: submission.marks,
                feedback: submission.feedback,
                gradedAt: submission.gradedAt?.toISOString() ?? null,
                gradedBy: submission.gradedBy,
                versions: submission.versions,
              }
            : null,
        };
      }),
    };
  },

  async update(user: AuthUser, id: string, input: UpdateGivenAssignmentInput) {
    const current = await prisma.trainerAssignment.findUnique({ where: { id } });
    if (!current) {
      throw ApiError.notFound("Assignment not found");
    }
    await assertAssignmentAccess(user, current);
    const nextStatus = input.status ?? current.status;
    const publishing = current.status === "DRAFT" && nextStatus === "PUBLISHED";
    const programId = input.programId === undefined ? current.programId : input.programId;
    let extraIds: string[] = [];
    if (input.target) {
      extraIds = await resolveTargets(user, current.batchId, programId, input.target);
    } else if (input.addTraineeIds?.length) {
      if (!current.batchId) {
        extraIds = await salesExecutiveIdsForTrainer(user.id, programId, input.addTraineeIds);
        if (extraIds.length !== new Set(input.addTraineeIds).size) {
          throw ApiError.badRequest("Every Sales Executive must be assigned to you.");
        }
      } else {
        extraIds = await enrolledIds(current.batchId, input.addTraineeIds);
        if (extraIds.length !== new Set(input.addTraineeIds).size) {
          throw ApiError.badRequest("Every trainee must be enrolled in this batch.");
        }
      }
    } else if (publishing && current.includeFuture && current.batchId) {
      extraIds = await enrolledIds(current.batchId);
    }
    const updated = await prisma.trainerAssignment.update({
      where: { id },
      data: {
        title: input.title?.trim(),
        instructions: input.instructions,
        programId: input.programId === undefined ? undefined : input.programId,
        dueAt: input.dueAt === undefined ? undefined : input.dueAt ? new Date(input.dueAt) : null,
        maxMarks: input.maxMarks === undefined ? undefined : input.maxMarks,
        allowLate: input.allowLate,
        includeFuture: input.includeFuture ?? (input.target?.type === "BATCH" ? true : undefined),
        submissionType: input.submissionType,
        attachments: input.attachments,
        status: nextStatus,
        ...(extraIds.length
          ? { targets: { createMany: { data: extraIds.map((traineeId) => ({ traineeId })), skipDuplicates: true } } }
          : {}),
      },
    });
    if (publishing) {
      const targets = await prisma.trainerAssignmentTarget.findMany({ where: { assignmentId: id }, select: { traineeId: true } });
      const batch = updated.batchId
        ? await prisma.programBatch.findUnique({
            where: { id: updated.batchId },
            select: { name: true },
          })
        : null;
      await notifyTrainees({
        title: `New trainer assignment: ${updated.title}`,
        body: assignmentNoticeBody({
          audienceLabel: batch ? `Batch: ${batch.name}` : "Audience: Sales Executives",
          dueAt: updated.dueAt,
          instructions: updated.instructions,
        }),
        href: `/trainee/assignments/given/${updated.id}`,
        programId: updated.programId,
        batchId: updated.batchId,
        authorId: user.id,
        traineeIds: targets.map((row) => row.traineeId),
      });
    }
    return this.getForTrainer(user, id);
  },

  async remove(user: AuthUser, id: string) {
    const current = await prisma.trainerAssignment.findUnique({
      where: { id },
      include: { _count: { select: { submissions: true } } },
    });
    if (!current) {
      throw ApiError.notFound("Assignment not found");
    }
    await assertAssignmentAccess(user, current);
    if (current._count.submissions > 0) {
      await prisma.trainerAssignment.update({ where: { id }, data: { status: "CLOSED" } });
      return { closed: true, deleted: false };
    }
    await prisma.trainerAssignment.delete({ where: { id } });
    return { closed: false, deleted: true };
  },

  async grade(user: AuthUser, assignmentId: string, submissionId: string, input: GradeGivenSubmissionInput) {
    const submission = await prisma.trainerAssignmentSubmission.findUnique({
      where: { id: submissionId },
      include: { assignment: true },
    });
    if (!submission || submission.assignmentId !== assignmentId) {
      throw ApiError.notFound("Submission not found");
    }
    await assertAssignmentAccess(user, submission.assignment);
    if (input.action === "GRADE") {
      if (input.marks === null || input.marks === undefined) {
        throw ApiError.badRequest("Enter marks before saving the grade.");
      }
      if (submission.assignment.maxMarks !== null && input.marks > submission.assignment.maxMarks) {
        throw ApiError.badRequest(`Marks cannot be higher than ${submission.assignment.maxMarks}.`);
      }
    }
    const saved = await prisma.trainerAssignmentSubmission.update({
      where: { id: submission.id },
      data: {
        status: input.action === "GRADE" ? "GRADED" : "RETURNED_FOR_CHANGES",
        marks: input.action === "GRADE" ? input.marks : submission.marks,
        feedback: input.feedback,
        gradedById: user.id,
        gradedAt: new Date(),
      },
    });
    const feedback = input.feedback.trim();
    await notifyTrainees({
      title:
        input.action === "GRADE"
          ? `Graded trainer assignment: ${submission.assignment.title}`
          : `Changes requested: ${submission.assignment.title}`,
      body:
        input.action === "GRADE"
          ? [
              `Your mark is ${saved.marks ?? "—"}${
                submission.assignment.maxMarks != null ? ` / ${submission.assignment.maxMarks}` : ""
              }.`,
              feedback ? `Feedback: ${feedback}` : null,
              "Open the assignment to review your result.",
            ]
              .filter(Boolean)
              .join("\n")
          : [
              "Your trainer asked you to update this assignment and resubmit.",
              feedback ? `Feedback: ${feedback}` : null,
              "Open the assignment to make changes.",
            ]
              .filter(Boolean)
              .join("\n"),
      href: `/trainee/assignments/given/${assignmentId}`,
      programId: submission.assignment.programId,
      batchId: submission.assignment.batchId,
      authorId: user.id,
      traineeIds: [submission.traineeId],
    });
    return this.getForTrainer(user, assignmentId);
  },

  async listForTrainee(user: AuthUser) {
    await this.ensureFutureTargets(user.id);
    await this.sendDueReminders(user.id);
    const rows = await prisma.trainerAssignment.findMany({
      where: {
        status: { in: ["PUBLISHED", "CLOSED"] },
        targets: { some: { traineeId: user.id } },
      },
      include: {
        batch: { select: { id: true, name: true } },
        program: { select: { id: true, title: true } },
        submissions: { where: { traineeId: user.id } },
      },
      orderBy: [{ dueAt: "asc" }, { createdAt: "desc" }],
    });
    return {
      assignments: rows.map((row) => {
        const submission = row.submissions[0] ?? null;
        const overdue = Boolean(row.dueAt && row.dueAt.getTime() < Date.now() && !submission);
        return {
          id: row.id,
          source: "TRAINER" as const,
          title: row.title,
          status: row.status,
          dueAt: row.dueAt?.toISOString() ?? null,
          overdue,
          dueToday: Boolean(row.dueAt && sameKathmanduDay(row.dueAt, new Date())),
          batch: row.batch,
          program: row.program,
          submission: submission
            ? { id: submission.id, status: submission.status, isLate: submission.isLate, marks: submission.marks, submittedAt: submission.submittedAt.toISOString() }
            : null,
        };
      }),
    };
  },

  async getForTrainee(user: AuthUser, id: string) {
    await this.ensureFutureTargets(user.id);
    const row = await prisma.trainerAssignment.findFirst({
      where: { id, status: { in: ["PUBLISHED", "CLOSED"] }, targets: { some: { traineeId: user.id } } },
      include: {
        batch: { select: { id: true, name: true } },
        program: { select: { id: true, title: true } },
        submissions: { where: { traineeId: user.id } },
      },
    });
    if (!row) {
      throw ApiError.forbidden("You are not assigned this work");
    }
    const submission = row.submissions[0] ?? null;
    return {
      assignment: {
        id: row.id,
        source: "TRAINER" as const,
        title: row.title,
        instructions: row.instructions,
        status: row.status,
        dueAt: row.dueAt?.toISOString() ?? null,
        maxMarks: row.maxMarks,
        allowLate: row.allowLate,
        submissionType: row.submissionType,
        attachments: asAttachments(row.attachments),
        batch: row.batch,
        program: row.program,
      },
      submission: submission
        ? {
            id: submission.id,
            text: submission.text,
            fileUrls: submission.fileUrls,
            linkUrl: submission.linkUrl,
            submittedAt: submission.submittedAt.toISOString(),
            isLate: submission.isLate,
            status: submission.status,
            marks: submission.marks,
            feedback: submission.feedback,
            gradedAt: submission.gradedAt?.toISOString() ?? null,
            versions: submission.versions,
          }
        : null,
    };
  },

  async uploadFile(user: AuthUser, assignmentId: string, file: Express.Multer.File) {
    if (!isLearner(user.role)) {
      throw ApiError.forbidden();
    }
    const view = await this.getForTrainee(user, assignmentId);
    if (view.assignment.status !== "PUBLISHED") {
      throw ApiError.badRequest("This assignment is closed.");
    }
    if (view.submission && view.submission.status !== "RETURNED_FOR_CHANGES") {
      throw ApiError.badRequest("This assignment is already submitted.");
    }
    if (view.assignment.submissionType === "TEXT" || view.assignment.submissionType === "LINK") {
      throw ApiError.badRequest("This assignment does not accept file uploads.");
    }
    const typeError = assertUploadFile({
      fileName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      purpose: "SUBMISSION",
    });
    if (typeError) {
      throw ApiError.badRequest(typeError);
    }
    const stored = await fileStorage.save(
      {
        buffer: file.buffer,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        folder: `given-submissions/${assignmentId}/${user.id}`,
        visibility: "private",
      },
      "",
    );
    return {
      file: {
        url: fileRefFromKey(stored.key, file.originalname),
        fileName: file.originalname,
        mimeType: file.mimetype,
        fileSize: file.size,
      },
    };
  },

  async openFile(user: AuthUser, assignmentId: string, fileRef: string) {
    if (!isStoredFileRef(fileRef)) {
      throw ApiError.badRequest("Not an uploaded assignment file.");
    }
    const { key, fileName } = parseStoredFileRef(fileRef);
    if (!key.startsWith(`given-submissions/${assignmentId}/`)) {
      throw ApiError.forbidden();
    }

    if (isLearner(user.role)) {
      await this.getForTrainee(user, assignmentId);
    } else if (user.role === "TRAINER" || user.role === "ADMIN") {
      await this.getForTrainer(user, assignmentId);
    } else {
      throw ApiError.forbidden();
    }

    const mimeType = mimeFromExtension(fileExtension(fileRef));
    const signed = await fileStorage.signedDownloadUrl(key, {
      fileName,
      mimeType,
    });
    if (signed) {
      return {
        strategy: "signed" as const,
        url: signed,
        fileName,
        mimeType,
      };
    }

    const buffer = await fileStorage.get(key);
    if (!buffer) {
      throw ApiError.notFound("File not found");
    }
    return {
      strategy: "stream" as const,
      buffer,
      fileName,
      mimeType,
    };
  },

  async submit(user: AuthUser, id: string, input: SubmitGivenAssignmentInput) {
    const view = await this.getForTrainee(user, id);
    if (view.assignment.status !== "PUBLISHED") {
      throw ApiError.badRequest("This assignment is closed.");
    }
    const dueAt = view.assignment.dueAt ? new Date(view.assignment.dueAt) : null;
    const late = Boolean(dueAt && dueAt.getTime() < Date.now());
    if (late && !view.assignment.allowLate) {
      throw ApiError.badRequest("Late submissions are closed for this assignment.");
    }
    assertSubmissionContent(view.assignment.submissionType, input);
    const existing = view.submission;
    if (existing && existing.status !== "RETURNED_FOR_CHANGES") {
      throw ApiError.badRequest("This assignment is already submitted. Wait for your trainer to return it if you need to change it.");
    }
    const versions = Array.isArray(existing?.versions) ? [...existing.versions] : [];
    if (existing) {
      versions.push({
        text: existing.text,
        fileUrls: existing.fileUrls,
        linkUrl: existing.linkUrl,
        submittedAt: existing.submittedAt,
        status: existing.status,
        feedback: existing.feedback,
        marks: existing.marks,
      });
    }
    const saved = existing
      ? await prisma.trainerAssignmentSubmission.update({
          where: { id: existing.id },
          data: {
            text: input.text,
            fileUrls: input.fileUrls,
            linkUrl: input.linkUrl,
            submittedAt: new Date(),
            isLate: late,
            status: "SUBMITTED",
            versions: versions as Prisma.InputJsonValue,
          },
        })
      : await prisma.trainerAssignmentSubmission.create({
          data: {
            assignmentId: id,
            traineeId: user.id,
            text: input.text,
            fileUrls: input.fileUrls,
            linkUrl: input.linkUrl,
            isLate: late,
            status: "SUBMITTED",
          },
        });
    await this.touchTrainerDigest(id, { id: user.id, name: user.name });
    return { submission: { id: saved.id, status: saved.status, isLate: saved.isLate } };
  },

  async ensureFutureTargets(traineeId: string) {
    const enrollments = await prisma.enrollment.findMany({
      where: {
        userId: traineeId,
        status: { notIn: [EnrollmentStatus.REMOVED, EnrollmentStatus.WITHDRAWN, EnrollmentStatus.TERMINATED] },
      },
      select: { batchId: true },
    });
    const batchIds = enrollments.map((row) => row.batchId).filter((id): id is string => Boolean(id));
    if (batchIds.length === 0) {
      return;
    }
    const open = await prisma.trainerAssignment.findMany({
      where: { includeFuture: true, status: "PUBLISHED", batchId: { in: batchIds }, targets: { none: { traineeId } } },
      select: { id: true },
    });
    if (open.length === 0) {
      return;
    }
    await prisma.trainerAssignmentTarget.createMany({
      data: open.map((row) => ({ assignmentId: row.id, traineeId })),
      skipDuplicates: true,
    });
  },

  async sendDueReminders(traineeId: string) {
    const soon = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const rows = await prisma.trainerAssignment.findMany({
      where: {
        status: "PUBLISHED",
        dueReminderSentAt: null,
        dueAt: { gt: new Date(), lte: soon },
        targets: { some: { traineeId } },
      },
      include: { targets: { select: { traineeId: true } }, submissions: { select: { traineeId: true, status: true } } },
    });
    for (const row of rows) {
      const done = new Set(row.submissions.filter((item) => item.status !== "RETURNED_FOR_CHANGES").map((item) => item.traineeId));
      const pending = row.targets.map((item) => item.traineeId).filter((id) => !done.has(id));
      await prisma.trainerAssignment.update({ where: { id: row.id }, data: { dueReminderSentAt: new Date() } });
      await notifyTrainees({
        title: `Due soon: ${row.title}`,
        body: `This trainer assignment is due ${kathmandu(row.dueAt)}.\nOpen it now so you can submit on time.`,
        href: `/trainee/assignments/given/${row.id}`,
        programId: row.programId,
        batchId: row.batchId,
        authorId: row.createdById,
        traineeIds: pending,
      });
    }
  },

  async touchTrainerDigest(assignmentId: string, submittedBy?: { id: string; name: string }) {
    const assignment = await prisma.trainerAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        submissions: { where: { status: "SUBMITTED" }, select: { id: true } },
        batch: { select: { id: true, name: true, trainers: { select: { userId: true } } } },
        program: { select: { title: true } },
      },
    });
    if (!assignment) {
      return;
    }
    const waiting = assignment.submissions.length;
    const recipientIds = new Set<string>([
      assignment.createdById,
      ...(assignment.batch?.trainers.map((row) => row.userId) ?? []),
    ]);
    const traineeLabel = submittedBy?.name?.trim() || "A trainee";
    const title =
      waiting === 1
        ? `${traineeLabel} submitted: ${assignment.title}`
        : `${waiting} submissions waiting: ${assignment.title}`;
    const body =
      waiting === 1
        ? `${traineeLabel} sent work for review.`
        : `${waiting} submissions are waiting for review on this assignment.`;
    const href = submittedBy?.id
      ? `/trainer/given-assignments/${assignment.id}?open=${encodeURIComponent(submittedBy.id)}`
      : `/trainer/given-assignments/${assignment.id}`;
    const batchName = assignment.batch?.name ?? "Sales Executives";
    const programTitle = assignment.program?.title ?? null;

    await prisma.userNotice.createMany({
      data: [...recipientIds].map((userId) => ({
        userId,
        title,
        body,
        href,
        batchName,
        programTitle,
      })),
    });
  },

  async calendarEvents(user: AuthUser) {
    if (isLearner(user.role)) {
      await this.ensureFutureTargets(user.id);
      const rows = await prisma.trainerAssignment.findMany({
        where: { status: { in: ["PUBLISHED", "CLOSED"] }, dueAt: { not: null }, targets: { some: { traineeId: user.id } } },
        include: { program: { select: { id: true, title: true } }, batch: { select: { program: { select: { id: true, title: true } } } } },
      });
      return rows.flatMap((row) => {
        const program = row.program ?? row.batch?.program;
        if (!row.dueAt || !program) {
          return [];
        }
        return [{
          id: `assignment:given:${row.id}`,
          type: "ASSIGNMENT" as const,
          title: row.title,
          startsAt: row.dueAt.toISOString(),
          endsAt: null,
          program,
          sourceId: `given:${row.id}`,
          batchIds: row.batchId ? [row.batchId] : [],
        }];
      });
    }
    const scoped =
      user.role === "TRAINER"
        ? { createdById: user.id }
        : {};
    const rows = await prisma.trainerAssignment.findMany({
      where: { ...scoped, status: { in: ["PUBLISHED", "CLOSED"] }, dueAt: { not: null } },
      include: { program: { select: { id: true, title: true } }, batch: { select: { program: { select: { id: true, title: true } } } } },
    });
    return rows.flatMap((row) => {
      const program = row.program ?? row.batch?.program;
      if (!row.dueAt || !program) {
        return [];
      }
      return [{
        id: `assignment:given:${row.id}`,
        type: "ASSIGNMENT" as const,
        title: row.title,
        startsAt: row.dueAt.toISOString(),
        endsAt: null,
        program,
        sourceId: `given:${row.id}`,
        batchIds: row.batchId ? [row.batchId] : [],
      }];
    });
  },
};

function sameKathmanduDay(left: Date, right: Date) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: KATHMANDU, year: "numeric", month: "2-digit", day: "2-digit" });
  return format.format(left) === format.format(right);
}
