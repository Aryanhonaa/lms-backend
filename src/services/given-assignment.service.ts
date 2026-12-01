import {
  AnnouncementAudience,
  EnrollmentStatus,
  Prisma,
  TrainerAssignmentStatus,
  TrainerSubmissionStatus,
  TrainerSubmissionType,
} from "../generated/prisma";
import { prisma } from "../config/prisma";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import type {
  CreateGivenAssignmentInput,
  GradeGivenSubmissionInput,
  SubmitGivenAssignmentInput,
  UpdateGivenAssignmentInput,
} from "../validators/given-assignment.validators";
import { batchService } from "./batch.service";

const FILE_EXTENSIONS = ["pdf", "doc", "docx", "png", "jpg", "jpeg", "zip", "txt"];
const KATHMANDU = "Asia/Kathmandu";

type Attachment = { label: string; url: string };

function kathmandu(value: Date | null): string {
  if (!value) {
    return "no due date";
  }
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: KATHMANDU,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value);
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

function fileExtension(url: string): string {
  const path = url.split("?")[0] ?? url;
  const part = path.split(".").pop()?.toLowerCase() ?? "";
  return part;
}

function assertSubmissionContent(type: TrainerSubmissionType, input: SubmitGivenAssignmentInput) {
  const text = input.text.trim();
  const link = input.linkUrl.trim();
  const files = input.fileUrls;
  if (link && !/^https?:\/\//i.test(link)) {
    throw ApiError.badRequest("Link must start with http:// or https://");
  }
  for (const url of files) {
    if (!/^https?:\/\//i.test(url)) {
      throw ApiError.badRequest("File links must start with http:// or https://");
    }
    if (!FILE_EXTENSIONS.includes(fileExtension(url))) {
      throw ApiError.badRequest(`Files must be one of: ${FILE_EXTENSIONS.join(", ")}`);
    }
  }
  if (type === "TEXT" && !text) {
    throw ApiError.badRequest("Add a written response before submitting.");
  }
  if (type === "FILE" && files.length === 0) {
    throw ApiError.badRequest("Add at least one file link before submitting.");
  }
  if (type === "LINK" && !link) {
    throw ApiError.badRequest("Add a link before submitting.");
  }
  if (type === "ANY" && !text && !link && files.length === 0) {
    throw ApiError.badRequest("Add a response, a file link, or a URL before submitting.");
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

async function resolveTargets(batchId: string, target: CreateGivenAssignmentInput["target"]) {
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
  batchId: string;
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
  batch: { id: string; name: string };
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
    const batch = await batchForTrainer(user, input.batchId);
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
    const publishing = input.status === "PUBLISHED";
    const traineeIds = publishing || input.target.type === "TRAINEES" ? await resolveTargets(input.batchId, input.target) : await resolveTargets(input.batchId, input.target).catch((error) => {
      if (!publishing && error instanceof ApiError && input.target.type === "BATCH") {
        return [] as string[];
      }
      throw error;
    });
    const created = await prisma.trainerAssignment.create({
      data: {
        title: input.title.trim(),
        instructions: input.instructions,
        batchId: input.batchId,
        programId: input.programId ?? batch.programId,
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
        title: `New assignment: ${created.title}`,
        body: `Due ${kathmandu(created.dueAt)}.`,
        href: `/trainee/assignments/given/${created.id}`,
        programId: created.programId,
        batchId: created.batchId,
        authorId: user.id,
        traineeIds,
      });
    }
    return this.getForTrainer(user, created.id);
  },

  async roster(user: AuthUser, batchId: string) {
    await batchForTrainer(user, batchId);
    const rows = await prisma.enrollment.findMany({
      where: {
        batchId,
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
            ? { batchId: { in: allowedBatchIds } }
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
        ...(mine ? { createdById: user.id } : {}),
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
      where: { status: "SUBMITTED", assignment: { createdById: trainerId, status: "PUBLISHED" } },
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
    await batchForTrainer(user, row.batchId);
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
        const state = !submission
          ? row.dueAt && row.dueAt.getTime() < Date.now()
            ? "LATE"
            : "NOT_SUBMITTED"
          : submission.isLate && submission.status === "SUBMITTED"
            ? "LATE"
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
    await batchForTrainer(user, current.batchId);
    const nextStatus = input.status ?? current.status;
    const publishing = current.status === "DRAFT" && nextStatus === "PUBLISHED";
    let extraIds: string[] = [];
    if (input.target) {
      extraIds = await resolveTargets(current.batchId, input.target);
    } else if (input.addTraineeIds?.length) {
      extraIds = await enrolledIds(current.batchId, input.addTraineeIds);
      if (extraIds.length !== new Set(input.addTraineeIds).size) {
        throw ApiError.badRequest("Every trainee must be enrolled in this batch.");
      }
    } else if (publishing && current.includeFuture) {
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
      await notifyTrainees({
        title: `New assignment: ${updated.title}`,
        body: `Due ${kathmandu(updated.dueAt)}.`,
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
    await batchForTrainer(user, current.batchId);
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
    await batchForTrainer(user, submission.assignment.batchId);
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
    await notifyTrainees({
      title: input.action === "GRADE" ? `Graded: ${submission.assignment.title}` : `Returned: ${submission.assignment.title}`,
      body: input.action === "GRADE" ? `Your mark is ${saved.marks ?? "—"}.` : "Your trainer asked you to update this assignment.",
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
    await this.touchTrainerDigest(id);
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
    const batchIds = enrollments.map((row) => row.batchId);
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
        body: `Due ${kathmandu(row.dueAt)}.`,
        href: `/trainee/assignments/given/${row.id}`,
        programId: row.programId,
        batchId: row.batchId,
        authorId: row.createdById,
        traineeIds: pending,
      });
    }
  },

  async touchTrainerDigest(assignmentId: string) {
    const assignment = await prisma.trainerAssignment.findUnique({
      where: { id: assignmentId },
      include: { submissions: { where: { status: "SUBMITTED" }, select: { id: true } }, createdBy: { select: { id: true } } },
    });
    if (!assignment) {
      return;
    }
    const waiting = assignment.submissions.length;
    const body = `${waiting} submission${waiting === 1 ? "" : "s"} waiting for review.\n\n[[action:/trainer/given-assignments/${assignment.id}]]`;
    if (assignment.digestAnnouncementId) {
      await prisma.announcement.update({
        where: { id: assignment.digestAnnouncementId },
        data: { title: `Submissions: ${assignment.title}`, body, updatedAt: new Date() },
      }).catch(() => undefined);
      return;
    }
    const notice = await prisma.announcement.create({
      data: {
        title: `Submissions: ${assignment.title}`,
        body,
        audience: AnnouncementAudience.TRAINEES_SELECTED,
        programId: assignment.programId,
        batchId: assignment.batchId,
        createdByUserId: assignment.createdById,
        recipients: { create: [{ userId: assignment.createdById }] },
      },
    });
    await prisma.trainerAssignment.update({ where: { id: assignment.id }, data: { digestAnnouncementId: notice.id } });
  },

  async calendarEvents(user: AuthUser) {
    if (user.role === "TRAINEE") {
      await this.ensureFutureTargets(user.id);
      const rows = await prisma.trainerAssignment.findMany({
        where: { status: { in: ["PUBLISHED", "CLOSED"] }, dueAt: { not: null }, targets: { some: { traineeId: user.id } } },
        include: { program: { select: { id: true, title: true } }, batch: { select: { program: { select: { id: true, title: true } } } } },
      });
      return rows.flatMap((row) => {
        const program = row.program ?? row.batch.program;
        if (!row.dueAt) {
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
          batchIds: [row.batchId],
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
      const program = row.program ?? row.batch.program;
      if (!row.dueAt) {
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
        batchIds: [row.batchId],
      }];
    });
  },
};

function sameKathmanduDay(left: Date, right: Date) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: KATHMANDU, year: "numeric", month: "2-digit", day: "2-digit" });
  return format.format(left) === format.format(right);
}
