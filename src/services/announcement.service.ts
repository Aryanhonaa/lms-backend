import { AnnouncementAudience, Role } from "../generated/prisma";
import { prisma } from "../config/prisma";
import { announcementRepository } from "../repositories/engagement.repository";
import { enrollmentRepository } from "../repositories/enrollment.repository";
import { programBatchRepository } from "../repositories/program-batch.repository";
import { programService } from "./program.service";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import { ACTIVE_STATUS_FILTER } from "../utils/enrollment-status";
import { isProgramReviewer } from "../utils/roles";

type CreateInput = {
  title: string;
  body: string;
  audience: AnnouncementAudience;
  programId?: string | null;
  batchId?: string | null;
  traineeIds?: string[];
};

const ACTION_MARKER = /\n\n\[\[action:(\/[^\]\r\n]+)\]\]$/;

function announcementContent(body: string): { body: string; actionHref: string | null } {
  const match = body.match(ACTION_MARKER);
  return {
    body: match ? body.slice(0, match.index) : body,
    actionHref: match?.[1] ?? null,
  };
}

const AUTO_NOTICE = /^(Graded|Grade updated|Answers available):\s*/;

function noticeMatchesAttemptBatch(
  row: { title: string; batchId: string | null },
  attempts: Array<{ quiz: { title: string }; enrollment: { batchId: string } }>,
) {
  if (!row.batchId || !AUTO_NOTICE.test(row.title)) {
    return true;
  }
  const quizTitle = row.title.replace(AUTO_NOTICE, "");
  const matching = attempts.filter((attempt) => attempt.quiz.title === quizTitle);
  if (matching.length === 0) {
    return true;
  }
  return matching.some((attempt) => attempt.enrollment.batchId === row.batchId);
}

function dedupeAutoNotices<T extends { title: string; batchId: string | null; createdAt: Date }>(
  rows: T[],
  attempts: Array<{ quiz: { title: string }; enrollment: { batchId: string } }>,
): T[] {
  const plain: T[] = [];
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (!AUTO_NOTICE.test(row.title)) {
      plain.push(row);
      continue;
    }
    const key = row.title.replace(/\s+/g, " ").trim().toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const picked: T[] = [];
  for (const list of groups.values()) {
    const quizTitle = list[0].title.replace(AUTO_NOTICE, "").trim();
    const latest = attempts.find((attempt) => attempt.quiz.title === quizTitle);
    const match = latest ? list.find((row) => row.batchId === latest.enrollment.batchId) : undefined;
    const sorted = [...list].sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
    picked.push(match ?? sorted[0]);
  }
  return [...plain, ...picked].sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
}

function uniqueIds(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).map((id) => id.trim()).filter(Boolean))];
}

function toPayload(
  row: Awaited<ReturnType<typeof announcementRepository.create>>,
  options?: { includeRecipients?: boolean },
) {
  const includeRecipients = options?.includeRecipients !== false;
  const content = announcementContent(row.body);
  return {
    id: row.id,
    title: row.title,
    body: content.body,
    actionHref: content.actionHref,
    audience: row.audience,
    program: row.program,
    batch: row.batch,
    recipients: includeRecipients
      ? row.recipients.map((item) => ({ id: item.user.id, name: item.user.name }))
      : [],
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

export const announcementService = {
  async create(user: AuthUser, input: CreateInput) {
    if (user.role === Role.TRAINEE) {
      throw ApiError.forbidden();
    }

    if (user.role === Role.TRAINER) {
      if (
        (input.audience !== AnnouncementAudience.PROGRAM &&
          input.audience !== AnnouncementAudience.TRAINEES_SELECTED) ||
        !input.programId
      ) {
        throw ApiError.badRequest("Trainers can only announce to a program they operate");
      }
      await programService.requireTrainerOnProgram(user, input.programId);
    }

    let programId = input.programId ?? null;
    let batchId: string | null = null;
    let traineeIds: string[] = [];

    if (input.audience === AnnouncementAudience.PROGRAM) {
      if (!programId) {
        throw ApiError.badRequest("Program announcements need a program");
      }
      if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) {
        await programService.requireCanView(user, programId);
      }
    } else if (input.audience === AnnouncementAudience.TRAINEES_SELECTED) {
      traineeIds = uniqueIds(input.traineeIds);
      if (!programId || !input.batchId || traineeIds.length === 0) {
        throw ApiError.badRequest("Choose a batch and at least one trainee");
      }
      const batch = await programBatchRepository.findById(input.batchId);
      if (!batch || batch.programId !== programId) {
        throw ApiError.badRequest("That batch does not belong to this program");
      }
      if (isProgramReviewer(user.role)) {
        await programService.requireCanView(user, programId);
      } else {
        await programService.requireTrainerOnProgram(user, programId);
      }
      const enrolled = await prisma.enrollment.findMany({
        where: {
          batchId: batch.id,
          userId: { in: traineeIds },
          status: ACTIVE_STATUS_FILTER,
        },
        select: { userId: true },
      });
      if (enrolled.length !== traineeIds.length) {
        throw ApiError.badRequest("Every selected person must be in that batch");
      }
      batchId = batch.id;
    } else {
      programId = null;
    }

    const created = await announcementRepository.create({
      title: input.title.trim(),
      body: input.body.trim(),
      audience: input.audience,
      programId,
      batchId,
      createdByUserId: user.id,
      traineeIds,
    });
    return { announcement: toPayload(created) };
  },

  async listForUser(user: AuthUser) {
    const rows = await announcementRepository.listRecent(80);
    const trainerPrograms =
      user.role === Role.TRAINER ? (await programService.listForTrainer(user.id)).map((row) => row.id) : [];
    const traineeEnrollments =
      user.role === Role.TRAINEE ? await enrollmentRepository.findByUser(user.id) : [];
    const traineePrograms = traineeEnrollments.map((row) => row.programId);
    const traineeBatchIds = new Set(traineeEnrollments.map((row) => row.batchId));
    const attemptBatches =
      user.role === Role.TRAINEE
        ? await prisma.assessmentAttempt.findMany({
            where: { enrollment: { userId: user.id } },
            select: { quiz: { select: { title: true } }, enrollment: { select: { batchId: true } } },
            orderBy: { createdAt: "desc" },
          })
        : [];

    const announcements = rows.filter((row) => {
      if (isProgramReviewer(user.role)) {
        return true;
      }
      if (row.audience === AnnouncementAudience.EVERYONE) {
        return true;
      }
      if (row.audience === AnnouncementAudience.TRAINERS) {
        return user.role === Role.TRAINER;
      }
      if (row.audience === AnnouncementAudience.TRAINEES) {
        return user.role === Role.TRAINEE;
      }
      if (row.audience === AnnouncementAudience.PROGRAM && row.programId) {
        if (user.role === Role.TRAINER) {
          return trainerPrograms.includes(row.programId);
        }
        if (user.role === Role.TRAINEE) {
          if (!traineePrograms.includes(row.programId)) {
            return false;
          }
          if (row.batchId && !traineeBatchIds.has(row.batchId)) {
            return false;
          }
          return noticeMatchesAttemptBatch(row, attemptBatches);
        }
      }
      if (row.audience === AnnouncementAudience.TRAINEES_SELECTED) {
        if (user.role === Role.TRAINER) {
          return Boolean(row.programId && trainerPrograms.includes(row.programId));
        }
        if (user.role === Role.TRAINEE) {
          if (!row.recipients.some((item) => item.userId === user.id)) {
            return false;
          }
          return noticeMatchesAttemptBatch(row, attemptBatches);
        }
      }
      return false;
    });

    const includeRecipients = user.role !== Role.TRAINEE;
    const deduped = dedupeAutoNotices(announcements, attemptBatches);
    return { announcements: deduped.map((row) => toPayload(row, { includeRecipients })) };
  },

  async inbox(user: AuthUser) {
    const { announcements } = await this.listForUser(user);
    const ids = announcements.map((item) => item.id);
    const reads = await announcementRepository.listReadIds(user.id, ids);
    const readSet = new Set(reads.map((row) => row.announcementId));
    const href = user.role === Role.TRAINEE ? "/trainee/announcements" : "/trainer/announcements";

    const notifications = announcements.slice(0, 12).map((item) => {
      const createdAt = item.createdAt instanceof Date ? item.createdAt.toISOString() : String(item.createdAt);
      const isOwn = item.createdBy.id === user.id;
      return {
        id: item.id,
        title: item.title,
        body: item.body,
        programTitle: item.program?.title ?? null,
        batchName: item.batch?.name ?? null,
        createdAt,
        read: isOwn || readSet.has(item.id),
        href: item.actionHref ?? href,
      };
    });

    const notices = await prisma.userNotice.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: "desc" },
      take: 12,
    });
    for (const notice of notices) {
      notifications.push({
        id: notice.id,
        title: notice.title,
        body: notice.body,
        programTitle: notice.programTitle,
        batchName: notice.batchName,
        createdAt: notice.createdAt.toISOString(),
        read: Boolean(notice.readAt),
        href: notice.href || href,
      });
    }
    notifications.sort((left, right) => right.createdAt.localeCompare(left.createdAt));

    const unreadCount =
      announcements.filter((item) => item.createdBy.id !== user.id && !readSet.has(item.id)).length +
      notices.filter((item) => !item.readAt).length;
    return { unreadCount, notifications: notifications.slice(0, 12) };
  },

  async markRead(user: AuthUser, requestedIds?: string[]) {
    const { announcements } = await this.listForUser(user);
    const allowed = new Set(announcements.map((item) => item.id));
    const ids = (requestedIds?.length ? requestedIds : announcements.map((item) => item.id)).filter((id) => allowed.has(id));
    await announcementRepository.markRead(user.id, ids);
    const noticeIds = (requestedIds?.length ? requestedIds : []).filter((id) => !allowed.has(id));
    if (!requestedIds?.length || noticeIds.length) {
      await prisma.userNotice.updateMany({
        where: {
          userId: user.id,
          readAt: null,
          ...(requestedIds?.length ? { id: { in: noticeIds } } : {}),
        },
        data: { readAt: new Date() },
      });
    }
    return this.inbox(user);
  },
};
