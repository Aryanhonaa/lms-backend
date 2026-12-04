import { HandoverStatus, ProgramStatus, Role, TeamLeadFeedbackStatus } from "../generated/prisma";
import { prisma } from "../config/prisma";
import { programRepository } from "../repositories/program.repository";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import { isExitedEnrollment } from "../utils/enrollment-status";

const person = { select: { id: true, name: true, email: true } };

function assertTeamLead(user: AuthUser) {
  if (user.role !== Role.TEAM_LEAD) {
    throw ApiError.forbidden();
  }
}

async function activeHandover(teamLeadId: string, traineeId: string, batchId?: string) {
  const row = await prisma.traineeHandover.findFirst({
    where: {
      teamLeadId,
      traineeId,
      status: HandoverStatus.ACTIVE,
      ...(batchId ? { batchId } : {}),
    },
    include: {
      batch: {
        select: {
          id: true,
          name: true,
          code: true,
          startDate: true,
          endDate: true,
          actualCompletionDate: true,
          program: { select: { id: true, title: true } },
          trainers: { include: { user: person } },
          linkedBatches: { select: { id: true, programId: true, program: { select: { id: true, title: true } } } },
        },
      },
      trainee: person,
    },
    orderBy: { handedOverAt: "desc" },
  });
  if (!row) {
    throw ApiError.forbidden("This trainee is not handed over to you.");
  }
  return row;
}

function familyBatchIds(handover: Awaited<ReturnType<typeof activeHandover>>) {
  return [handover.batch.id, ...handover.batch.linkedBatches.map((row) => row.id)];
}

async function courseOwners(courseId: string) {
  const program = await prisma.program.findUnique({
    where: { id: courseId },
    select: {
      id: true,
      title: true,
      createdByUserId: true,
      status: true,
      trainers: { select: { userId: true } },
    },
  });
  if (!program) {
    return null;
  }
  const userIds = new Set<string>([program.createdByUserId, ...program.trainers.map((row) => row.userId)]);
  return { program, userIds };
}

export const teamLeadService = {
  async listTrainees(user: AuthUser, query: { q?: string; batchId?: string; page?: number; pageSize?: number }) {
    assertTeamLead(user);
    const page = Math.max(query.page ?? 1, 1);
    const pageSize = Math.min(Math.max(query.pageSize ?? 20, 1), 50);
    const needle = query.q?.trim().toLowerCase() ?? "";
    const rows = await prisma.traineeHandover.findMany({
      where: {
        teamLeadId: user.id,
        status: HandoverStatus.ACTIVE,
        ...(query.batchId ? { batchId: query.batchId } : {}),
      },
      include: {
        trainee: person,
        batch: {
          select: {
            id: true,
            name: true,
            code: true,
            program: { select: { id: true, title: true } },
            linkedBatches: { select: { program: { select: { title: true } } } },
          },
        },
      },
      orderBy: { handedOverAt: "desc" },
    });
    const filtered = needle
      ? rows.filter((row) => `${row.trainee.name} ${row.trainee.email} ${row.batch.name}`.toLowerCase().includes(needle))
      : rows;
    const slice = filtered.slice((page - 1) * pageSize, page * pageSize);
    const traineeIds = slice.map((row) => row.trainee.id);
    const batchIds = [...new Set(slice.flatMap((row) => [row.batch.id]))];
    const enrollments = await prisma.enrollment.findMany({
      where: { userId: { in: traineeIds }, batchId: { in: batchIds } },
      select: { userId: true, batchId: true, overallProgress: true, courseOutcome: true },
    });
    return {
      page,
      pageSize,
      total: filtered.length,
      batches: [...new Map(rows.map((row) => [row.batch.id, { id: row.batch.id, name: row.batch.name }])).values()],
      trainees: slice.map((row) => {
        const enrollment = enrollments.find((item) => item.userId === row.trainee.id && item.batchId === row.batch.id);
        return {
          handoverId: row.id,
          handedOverAt: row.handedOverAt.toISOString(),
          trainee: row.trainee,
          batch: { id: row.batch.id, name: row.batch.name, code: row.batch.code },
          programs: [row.batch.program.title, ...row.batch.linkedBatches.map((item) => item.program.title)],
          completion: enrollment ? Number(enrollment.overallProgress) : 0,
          outcome: enrollment?.courseOutcome ?? null,
        };
      }),
    };
  },

  async journey(user: AuthUser, traineeId: string, batchId?: string) {
    assertTeamLead(user);
    const handover = await activeHandover(user.id, traineeId, batchId);
    const batchIds = familyBatchIds(handover);
    const other = await prisma.traineeHandover.findMany({
      where: { teamLeadId: user.id, traineeId, status: HandoverStatus.ACTIVE },
      select: { batch: { select: { id: true, name: true } } },
    });
    const enrollments = await prisma.enrollment.findMany({
      where: { userId: traineeId, batchId: { in: batchIds }, status: { not: "REMOVED" } },
      include: {
        program: { select: { id: true, title: true } },
        certificate: true,
        completions: { select: { itemType: true, itemId: true, completedAt: true } },
        assessmentAttempts: {
          where: { status: { not: "IN_PROGRESS" } },
          include: {
            quiz: { select: { id: true, title: true, kind: true } },
            answers: {
              include: {
                question: { select: { id: true, prompt: true, type: true, points: true, options: { select: { id: true, label: true } } } },
              },
            },
          },
          orderBy: { submittedAt: "asc" },
        },
        assignmentSubmissions: {
          include: {
            assignment: { select: { id: true, title: true, dueDate: true } },
            files: { select: { id: true, fileName: true, mimeType: true } },
          },
          orderBy: { submittedAt: "asc" },
        },
        attendances: {
          include: { trainingSession: { select: { id: true, title: true, startsAt: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    const [activities, swots, audits, given, usage] = await Promise.all([
      prisma.calendarActivity.findMany({
        where: { batchId: { in: batchIds }, OR: [{ traineeUserId: null }, { traineeUserId: traineeId }] },
        orderBy: { startsAt: "asc" },
        select: { id: true, title: true, description: true, startsAt: true, endsAt: true },
      }),
      prisma.traineeSwot.findMany({
        where: { traineeId, batchId: handover.batch.id },
        include: { author: person },
        orderBy: { createdAt: "desc" },
      }),
      prisma.traineeAudit.findMany({
        where: { traineeId, batchId: handover.batch.id, deletedAt: null },
        include: { trainer: person },
        orderBy: { auditDate: "desc" },
      }),
      prisma.trainerAssignmentSubmission.findMany({
        where: { traineeId, assignment: { batchId: handover.batch.id } },
        include: { assignment: { select: { id: true, title: true, dueAt: true, maxMarks: true } } },
        orderBy: { submittedAt: "asc" },
      }),
      prisma.appUsageSession.findMany({
        where: { userId: traineeId },
        orderBy: { startedAt: "desc" },
        take: 30,
        select: { id: true, startedAt: true, endedAt: true, durationSeconds: true },
      }),
    ]);

    const activeEnrollments = enrollments.filter((row) => !isExitedEnrollment(row.status));
    const timeline = [
      ...activeEnrollments.map((row) => ({
        at: row.joinedAt.toISOString(),
        kind: "enrollment",
        label: `Joined ${row.program.title}`,
      })),
      ...activeEnrollments.flatMap((row) =>
        row.assessmentAttempts
          .filter((attempt) => attempt.submittedAt)
          .map((attempt) => ({
            at: attempt.submittedAt!.toISOString(),
            kind: "quiz",
            label: `${attempt.quiz.title}: ${attempt.score ?? "ungraded"}`,
          })),
      ),
      ...activeEnrollments.flatMap((row) =>
        row.assignmentSubmissions
          .filter((item) => item.submittedAt)
          .map((item) => ({
            at: item.submittedAt!.toISOString(),
            kind: "assignment",
            label: item.assignment.title,
          })),
      ),
      {
        at: handover.handedOverAt.toISOString(),
        kind: "handover",
        label: `Handed over from ${handover.batch.name}`,
      },
    ].sort((left, right) => left.at.localeCompare(right.at));

    return {
      trainee: handover.trainee,
      handover: {
        id: handover.id,
        handedOverAt: handover.handedOverAt.toISOString(),
        notes:
          handover.notes === "Handed over with the sales team."
            ? `Handed over to ${(await prisma.team.findFirst({ where: { teamLeadId: user.id, isActive: true }, select: { name: true } }))?.name ?? "your team"}.`
            : handover.notes,
      },
      batches: other.map((row) => row.batch),
      batch: {
        id: handover.batch.id,
        name: handover.batch.name,
        code: handover.batch.code,
        startDate: handover.batch.startDate,
        endDate: handover.batch.endDate,
        actualCompletionDate: handover.batch.actualCompletionDate,
        trainers: handover.batch.trainers.map((row) => ({ ...row.user, role: row.role })),
      },
      courses: activeEnrollments.map((row) => ({
        enrollmentId: row.id,
        program: row.program,
        status: row.status,
        outcome: row.courseOutcome,
        progress: Number(row.overallProgress),
        joinedAt: row.joinedAt.toISOString(),
        completedItems: row.completions.length,
        certificate: row.certificate
          ? {
              certificateId: row.certificate.certificateId,
              status: row.certificate.status,
              finalScore: Number(row.certificate.finalScore),
              issuedAt: row.certificate.issuedAt.toISOString(),
            }
          : null,
      })),
      quizzes: activeEnrollments.flatMap((row) =>
        row.assessmentAttempts.map((attempt) => ({
          id: attempt.id,
          programTitle: row.program.title,
          quiz: attempt.quiz,
          score: attempt.score === null ? null : Number(attempt.score),
          passed: attempt.passed,
          needsReview: attempt.needsReview,
          submittedAt: attempt.submittedAt?.toISOString() ?? null,
          answers: attempt.answers.map((answer) => ({
            prompt: answer.question.prompt,
            type: answer.question.type,
            selected: answer.question.options
              .filter((option) => answer.selectedOptionIds.includes(option.id))
              .map((option) => option.label),
            textAnswer: answer.textAnswer,
            pointsAwarded: answer.pointsAwarded,
            points: answer.question.points,
            trainerComment: answer.trainerComment,
            isCorrect: answer.isCorrect,
          })),
        })),
      ),
      assignments: [
        ...activeEnrollments.flatMap((row) =>
          row.assignmentSubmissions.map((item) => ({
            kind: "course" as const,
            id: item.id,
            title: item.assignment.title,
            body: item.body,
            link: "",
            files: item.files,
            isLate: item.isLate,
            score: item.score,
            feedback: item.trainerComment,
            status: item.status,
            submittedAt: item.submittedAt?.toISOString() ?? null,
          })),
        ),
        ...given.map((item) => ({
          kind: "trainer" as const,
          id: item.id,
          title: item.assignment.title,
          body: item.text,
          link: item.linkUrl,
          files: item.fileUrls.map((url) => ({ fileName: url })),
          isLate: item.isLate,
          score: item.marks,
          feedback: item.feedback,
          status: item.status,
          submittedAt: item.submittedAt.toISOString(),
        })),
      ],
      attendance: {
        tracked: activeEnrollments.some((row) => row.attendances.length > 0),
        records: activeEnrollments.flatMap((row) =>
          row.attendances.map((item) => ({
            status: item.status,
            title: item.trainingSession.title,
            startsAt: item.trainingSession.startsAt.toISOString(),
          })),
        ),
        activities,
        usage,
      },
      swot: swots,
      audits: audits.map((row) => ({
        id: row.id,
        type: row.auditType,
        date: row.auditDate.toISOString(),
        score: row.score,
        maxScore: row.maxScore,
        feedback: row.feedback,
        trainer: row.trainer,
      })),
      timeline,
    };
  },

  async listCourses(user: AuthUser) {
    assertTeamLead(user);
    const courses = await prisma.program.findMany({
      where: { status: { in: [ProgramStatus.APPROVED, ProgramStatus.PUBLISHED] } },
      select: { id: true, title: true, description: true, category: true, status: true, difficulty: true, durationWeeks: true },
      orderBy: { title: "asc" },
    });
    return { courses };
  },

  async getCourse(user: AuthUser, courseId: string) {
    assertTeamLead(user);
    const program = await programRepository.findTreeById(courseId);
    if (!program || (program.status !== ProgramStatus.APPROVED && program.status !== ProgramStatus.PUBLISHED)) {
      throw ApiError.notFound("Course not found");
    }
    const feedback = await prisma.courseFeedbackFromTeamLead.findMany({
      where: { courseId, authorId: user.id },
      include: { lesson: { select: { title: true } }, quiz: { select: { title: true } } },
      orderBy: { createdAt: "desc" },
    });
    // Team Leads may review materials, but not quiz/exam content or questions.
    const withoutQuizzes = {
      ...program,
      quizzes: [],
      weeks: program.weeks.map((week) => ({
        ...week,
        quizzes: [],
        days: week.days.map((day) => ({
          ...day,
          quizzes: [],
        })),
      })),
    };
    return { program: withoutQuizzes, readOnly: true as const, feedback };
  },

  async addFeedback(
    user: AuthUser,
    courseId: string,
    input: { comment: string; rating?: number | null; lessonId?: string | null; quizId?: string | null },
  ) {
    assertTeamLead(user);
    const comment = input.comment.trim();
    if (!comment) {
      throw ApiError.badRequest("A comment is required.");
    }
    if (input.rating != null && (input.rating < 1 || input.rating > 5)) {
      throw ApiError.badRequest("Rating must be from 1 to 5.");
    }
    const owners = await courseOwners(courseId);
    if (!owners || (owners.program.status !== ProgramStatus.APPROVED && owners.program.status !== ProgramStatus.PUBLISHED)) {
      throw ApiError.notFound("Course not found");
    }
    const row = await prisma.courseFeedbackFromTeamLead.create({
      data: {
        courseId,
        authorId: user.id,
        comment,
        rating: input.rating ?? null,
        lessonId: input.lessonId || null,
        // Team Leads cannot attach feedback to quizzes/exams.
        quizId: null,
      },
      include: { lesson: { select: { title: true } }, quiz: { select: { title: true } } },
    });
    await prisma.userNotice.createMany({
      data: [...owners.userIds].map((userId) => ({
        userId,
        title: `Team Lead feedback on ${owners.program.title}`,
        body: comment,
        href: `/trainer/programs/${courseId}`,
        programTitle: owners.program.title,
      })),
    });
    return { feedback: row };
  },

  async myFeedback(user: AuthUser) {
    assertTeamLead(user);
    const rows = await prisma.courseFeedbackFromTeamLead.findMany({
      where: { authorId: user.id },
      include: {
        course: { select: { id: true, title: true } },
        lesson: { select: { id: true, title: true } },
        quiz: { select: { id: true, title: true } },
        repliedBy: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    return { feedback: rows };
  },

  async listFeedbackForAdmin(user: AuthUser, status?: TeamLeadFeedbackStatus) {
    if (user.role !== Role.SUPER_ADMIN && user.role !== Role.ADMIN) {
      throw ApiError.forbidden();
    }
    const rows = await prisma.courseFeedbackFromTeamLead.findMany({
      where: status ? { status } : {},
      include: {
        course: { select: { id: true, title: true } },
        author: person,
        lesson: { select: { title: true } },
        quiz: { select: { title: true } },
        repliedBy: { select: { name: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    return { feedback: rows };
  },

  async listFeedbackForTrainer(user: AuthUser, courseId: string) {
    if (user.role !== Role.TRAINER && user.role !== Role.ADMIN && user.role !== Role.SUPER_ADMIN) {
      throw ApiError.forbidden();
    }
    const owners = await courseOwners(courseId);
    if (!owners) {
      throw ApiError.notFound("Course not found");
    }
    if (user.role === Role.TRAINER && !owners.userIds.has(user.id)) {
      throw ApiError.forbidden();
    }
    const rows = await prisma.courseFeedbackFromTeamLead.findMany({
      where: { courseId },
      include: { author: person, lesson: { select: { title: true } }, quiz: { select: { title: true } } },
      orderBy: { createdAt: "desc" },
    });
    return { feedback: rows };
  },

  async updateFeedback(
    user: AuthUser,
    feedbackId: string,
    input: { status?: TeamLeadFeedbackStatus; reply?: string },
  ) {
    const row = await prisma.courseFeedbackFromTeamLead.findUnique({ where: { id: feedbackId } });
    if (!row) {
      throw ApiError.notFound("Feedback not found");
    }
    const owners = await courseOwners(row.courseId);
    const isAdmin = user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN;
    const isOwner = user.role === Role.TRAINER && owners?.userIds.has(user.id);
    if (!isAdmin && !isOwner) {
      throw ApiError.forbidden();
    }
    const reply = input.reply?.trim();
    const updated = await prisma.courseFeedbackFromTeamLead.update({
      where: { id: row.id },
      data: {
        ...(input.status ? { status: input.status } : {}),
        ...(reply ? { reply, repliedById: user.id, repliedAt: new Date() } : {}),
      },
    });
    if (reply || input.status) {
      await prisma.userNotice.create({
        data: {
          userId: row.authorId,
          title: "Your course feedback was updated",
          body: reply || `Status: ${input.status}`,
          href: "/team-lead/feedback",
          programTitle: owners?.program.title,
        },
      });
    }
    return { feedback: updated };
  },
};
