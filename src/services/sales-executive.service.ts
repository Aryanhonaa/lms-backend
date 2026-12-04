import {
  CourseEnrollmentRequestStatus,
  EnrollmentStatus,
  Prisma,
  ProgramStatus,
  Role,
} from "../generated/prisma";
import { prisma } from "../config/prisma";
import { programRepository } from "../repositories/program.repository";
import { progressService } from "./progress.service";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import { hashPassword } from "../utils/password";
import { isExitedEnrollment } from "../utils/enrollment-status";

const BATCHABLE: ProgramStatus[] = [ProgramStatus.APPROVED, ProgramStatus.PUBLISHED];

function assertTeamLead(user: AuthUser) {
  if (user.role !== Role.TEAM_LEAD) {
    throw ApiError.forbidden("Only Team Leads can manage Sales Executives.");
  }
}

function assertSuperAdmin(user: AuthUser) {
  if (user.role !== Role.SUPER_ADMIN) {
    throw ApiError.forbidden("Only a Super Admin can review course requests.");
  }
}

async function ownedExecutive(leadId: string, salesExecutiveId: string) {
  const person = await prisma.user.findUnique({ where: { id: salesExecutiveId } });
  if (!person || person.role !== Role.SALES_EXECUTIVE || person.managedByTeamLeadId !== leadId) {
    throw ApiError.notFound("Sales Executive not found on your team.");
  }
  return person;
}

/** Self-added SE or actively handed-over trainee on this Team Lead's roster. */
async function teamPerson(leadId: string, personId: string) {
  const person = await prisma.user.findUnique({
    where: { id: personId },
    select: { id: true, name: true, email: true, role: true, isActive: true, managedByTeamLeadId: true },
  });
  if (!person || !person.isActive) {
    throw ApiError.notFound("Person not found on your team.");
  }
  if (person.role === Role.SALES_EXECUTIVE && person.managedByTeamLeadId === leadId) {
    return person;
  }
  const handover = await prisma.traineeHandover.findFirst({
    where: { teamLeadId: leadId, traineeId: personId, status: "ACTIVE" },
    select: { id: true },
  });
  if (handover) {
    return person;
  }
  throw ApiError.notFound("Person not found on your team.");
}

const trainerSelect = { id: true, name: true, email: true } as const;

async function resolveActiveTrainers(trainerIds: string[]) {
  const unique = [...new Set(trainerIds.filter(Boolean))];
  if (unique.length === 0) {
    throw ApiError.badRequest("Select at least one trainer.");
  }
  const trainers = await prisma.user.findMany({
    where: { id: { in: unique }, role: Role.TRAINER, isActive: true },
    select: trainerSelect,
  });
  if (trainers.length !== unique.length) {
    throw ApiError.badRequest("Every selected person must be an active trainer.");
  }
  return trainers;
}

async function replaceDirectTrainers(
  tx: Prisma.TransactionClient,
  enrollmentId: string,
  programId: string,
  trainers: Array<{ id: string }>,
) {
  await tx.directEnrollmentTrainer.deleteMany({ where: { enrollmentId } });
  if (trainers.length === 0) {
    return;
  }
  await tx.directEnrollmentTrainer.createMany({
    data: trainers.map((trainer) => ({ enrollmentId, trainerId: trainer.id })),
    skipDuplicates: true,
  });
  for (const trainer of trainers) {
    await tx.programTrainer.upsert({
      where: { programId_userId: { programId, userId: trainer.id } },
      create: { programId, userId: trainer.id, role: "CO_TRAINER" },
      update: {},
    });
  }
}

export const salesExecutiveService = {
  async listForLead(user: AuthUser, query: { q?: string; status?: string; source?: string }) {
    assertTeamLead(user);
    const needle = query.q?.trim().toLowerCase() ?? "";
    const status = query.status === "active" || query.status === "inactive" ? query.status : "all";
    const source = query.source === "SELF_ADDED" || query.source === "HANDOVER" ? query.source : "all";

    const [people, handovers] = await Promise.all([
      prisma.user.findMany({
        where: {
          role: Role.SALES_EXECUTIVE,
          managedByTeamLeadId: user.id,
        },
        select: {
          id: true,
          name: true,
          email: true,
          isActive: true,
          createdAt: true,
        },
        orderBy: { name: "asc" },
      }),
      prisma.traineeHandover.findMany({
        where: { teamLeadId: user.id, status: "ACTIVE" },
        include: {
          trainee: { select: { id: true, name: true, email: true, isActive: true, createdAt: true } },
        },
        orderBy: { handedOverAt: "desc" },
      }),
    ]);

    const selfAdded = people.map((person) => ({
      id: person.id,
      kind: "SALES_EXECUTIVE" as const,
      source: "SELF_ADDED" as const,
      name: person.name,
      email: person.email,
      isActive: person.isActive,
      createdAt: person.createdAt.toISOString(),
      tags: ["Self added"],
      handoverId: null as string | null,
      batchId: null as string | null,
      href: `/team-lead/sales-executives/${person.id}`,
    }));

    const handoverRows = handovers.map((row) => ({
      id: row.trainee.id,
      kind: "HANDOVER" as const,
      source: "HANDOVER" as const,
      name: row.trainee.name,
      email: row.trainee.email,
      isActive: row.trainee.isActive,
      createdAt: row.trainee.createdAt.toISOString(),
      tags: ["Handed over"],
      handoverId: row.id,
      batchId: row.batchId,
      href: `/team-lead/sales-executives/${row.trainee.id}?batchId=${encodeURIComponent(row.batchId)}`,
    }));

    let rows = [...selfAdded, ...handoverRows];
    if (source === "SELF_ADDED") rows = rows.filter((row) => row.source === "SELF_ADDED");
    if (source === "HANDOVER") rows = rows.filter((row) => row.source === "HANDOVER");
    if (status === "active") rows = rows.filter((row) => row.isActive);
    if (status === "inactive") rows = rows.filter((row) => !row.isActive);
    if (needle) {
      rows = rows.filter((row) => `${row.name} ${row.email}`.toLowerCase().includes(needle));
    }
    rows.sort((a, b) => a.name.localeCompare(b.name));

    return {
      salesExecutives: rows,
      counts: {
        all: selfAdded.length + handoverRows.length,
        selfAdded: selfAdded.length,
        handover: handoverRows.length,
      },
    };
  },

  async create(user: AuthUser, input: { name: string; email: string; password: string; courseIds?: string[]; notes?: string }) {
    assertTeamLead(user);
    const email = input.email.trim().toLowerCase();
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw ApiError.conflict("An account with this email already exists.");
    }
    const passwordHash = await hashPassword(input.password);
    const created = await prisma.user.create({
      data: {
        name: input.name.trim(),
        email,
        passwordHash,
        role: Role.SALES_EXECUTIVE,
        managedByTeamLeadId: user.id,
      },
      select: { id: true, name: true, email: true, isActive: true },
    });
    const courseIds = [...new Set((input.courseIds ?? []).filter(Boolean))];
    const requests = courseIds.length
      ? await this.requestCourses(user, { salesExecutiveId: created.id, courseIds, notes: input.notes })
      : { created: [], skipped: [] };
    return { salesExecutive: created, requests };
  },

  async update(
    user: AuthUser,
    salesExecutiveId: string,
    input: { name?: string; email?: string; password?: string; isActive?: boolean },
  ) {
    assertTeamLead(user);
    let person: { id: string; email: string };
    try {
      person = await ownedExecutive(user.id, salesExecutiveId);
    } catch {
      const handover = await prisma.traineeHandover.findFirst({
        where: { teamLeadId: user.id, traineeId: salesExecutiveId, status: "ACTIVE" },
        select: { trainee: { select: { id: true, email: true } } },
      });
      if (!handover) {
        throw ApiError.notFound("Person not found on your team.");
      }
      person = handover.trainee;
    }
    const email = input.email?.trim().toLowerCase();
    if (email && email !== person.email) {
      const taken = await prisma.user.findUnique({ where: { email } });
      if (taken && taken.id !== person.id) {
        throw ApiError.conflict("An account with this email already exists.");
      }
    }
    const password = input.password?.trim();
    const saved = await prisma.user.update({
      where: { id: person.id },
      data: {
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(email ? { email } : {}),
        ...(password ? { passwordHash: await hashPassword(password) } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
      select: { id: true, name: true, email: true, isActive: true },
    });
    if (input.isActive === false) {
      await prisma.session.deleteMany({ where: { userId: person.id } });
    }
    return { salesExecutive: saved };
  },

  async catalog(user: AuthUser, salesExecutiveId?: string) {
    assertTeamLead(user);
    if (salesExecutiveId) {
      await teamPerson(user.id, salesExecutiveId);
    }
    const [programs, enrolled, pending] = await Promise.all([
      prisma.program.findMany({
        where: { status: { in: BATCHABLE } },
        select: { id: true, title: true, category: true, status: true },
        orderBy: { title: "asc" },
      }),
      salesExecutiveId
        ? prisma.enrollment.findMany({
            where: {
              userId: salesExecutiveId,
              status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
            },
            select: { programId: true },
          })
        : Promise.resolve([]),
      salesExecutiveId
        ? prisma.courseEnrollmentRequest.findMany({
            where: { salesExecutiveId, status: CourseEnrollmentRequestStatus.PENDING },
            select: { courseId: true },
          })
        : Promise.resolve([]),
    ]);
    const enrolledIds = new Set(enrolled.map((row) => row.programId));
    const pendingIds = new Set(pending.map((row) => row.courseId));
    return {
      courses: programs.map((program) => ({
        id: program.id,
        title: program.title,
        category: program.category,
        unavailableReason: enrolledIds.has(program.id) ? "Enrolled" : pendingIds.has(program.id) ? "Pending approval" : null,
      })),
    };
  },

  async requestCourses(
    user: AuthUser,
    input: { salesExecutiveId: string; courseIds: string[]; notes?: string },
  ) {
    assertTeamLead(user);
    await teamPerson(user.id, input.salesExecutiveId);
    const courseIds = [...new Set(input.courseIds.filter(Boolean))];
    if (courseIds.length === 0) {
      throw ApiError.badRequest("Choose at least one course.");
    }
    const created: Array<{ id: string; courseId: string; title: string }> = [];
    const skipped: Array<{ courseId: string; reason: string }> = [];
    for (const courseId of courseIds) {
      const program = await prisma.program.findUnique({ where: { id: courseId }, select: { id: true, title: true, status: true } });
      if (!program || !BATCHABLE.includes(program.status)) {
        skipped.push({ courseId, reason: "Course is not approved." });
        continue;
      }
      const enrollment = await prisma.enrollment.findFirst({
        where: {
          userId: input.salesExecutiveId,
          programId: courseId,
          status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
        },
        select: { id: true },
      });
      if (enrollment) {
        skipped.push({ courseId, reason: "Enrolled" });
        continue;
      }
      const open = await prisma.courseEnrollmentRequest.findFirst({
        where: { salesExecutiveId: input.salesExecutiveId, courseId, status: CourseEnrollmentRequestStatus.PENDING },
        select: { id: true },
      });
      if (open) {
        skipped.push({ courseId, reason: "Pending approval" });
        continue;
      }
      try {
        const request = await prisma.courseEnrollmentRequest.create({
          data: {
            salesExecutiveId: input.salesExecutiveId,
            courseId,
            requestedByTeamLeadId: user.id,
            notes: input.notes?.trim() ?? "",
          },
        });
        created.push({ id: request.id, courseId, title: program.title });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          skipped.push({ courseId, reason: "Pending approval" });
          continue;
        }
        throw error;
      }
    }
    if (created.length === 0) {
      throw ApiError.badRequest(skipped[0]?.reason ?? "No courses could be requested.");
    }
    return { created, skipped };
  },

  async journey(user: AuthUser, salesExecutiveId: string, batchId?: string) {
    assertTeamLead(user);

    const owned = await prisma.user.findUnique({ where: { id: salesExecutiveId } });
    if (owned && owned.role === Role.SALES_EXECUTIVE && owned.managedByTeamLeadId === user.id) {
      return this.selfAddedProfile(user, owned);
    }

    const handover = await prisma.traineeHandover.findFirst({
      where: {
        teamLeadId: user.id,
        traineeId: salesExecutiveId,
        status: "ACTIVE",
        ...(batchId ? { batchId } : {}),
      },
      select: { traineeId: true, batchId: true },
      orderBy: { handedOverAt: "desc" },
    });
    if (!handover) {
      throw ApiError.notFound("Person not found on your team.");
    }

    const { teamLeadService } = await import("./team-lead.service");
    const journey = await teamLeadService.journey(user, handover.traineeId, handover.batchId);
    return {
      source: "HANDOVER" as const,
      readOnly: true as const,
      person: {
        id: journey.trainee.id,
        name: journey.trainee.name,
        email: journey.trainee.email,
        isActive: true,
      },
      summary: {
        enrolledCourses: journey.courses.length,
        overallProgress:
          journey.courses.length === 0
            ? 0
            : Math.round(journey.courses.reduce((sum, course) => sum + course.progress, 0) / journey.courses.length),
        avgScore: (() => {
          const scores = journey.quizzes.map((row) => row.score).filter((score): score is number => score !== null);
          return scores.length === 0 ? null : Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length);
        })(),
        assignmentsSubmitted: journey.assignments.filter((row) => row.submittedAt).length,
        pendingRequests: 0,
        audits: journey.audits.length,
        swots: journey.swot.length,
      },
      handover: journey.handover,
      batches: journey.batches,
      batch: journey.batch,
      courses: journey.courses.map((course) => ({
        enrollmentId: course.enrollmentId,
        programId: course.program.id,
        title: course.program.title,
        progress: course.progress,
        outcome: course.outcome,
        status: course.status,
        joinedAt: course.joinedAt,
        completedItems: course.completedItems,
        certificate: course.certificate,
        trainers: [] as Array<{ id: string; name: string; email: string }>,
        lessons: [] as Array<{ title: string; status: string }>,
        quizzes: [] as Array<{ title: string; status: string; score: number | null }>,
        assignments: [] as Array<{ title: string; status: string; score: number | null }>,
      })),
      quizzes: journey.quizzes,
      assignments: journey.assignments,
      attendance: journey.attendance,
      swot: journey.swot.map((row) => ({
        id: row.id,
        strengths: row.strengths,
        weaknesses: row.weaknesses,
        opportunities: row.opportunities,
        threats: row.threats,
        createdAt: row.createdAt.toISOString(),
        author: { name: row.author.name },
      })),
      audits: journey.audits,
      timeline: journey.timeline,
      requests: [] as Array<{
        id: string;
        status: string;
        notes: string;
        createdAt: string;
        course: { id: string; title: string };
      }>,
    };
  },

  async selfAddedProfile(user: AuthUser, person: { id: string; name: string; email: string; isActive: boolean }) {
    const [enrollments, pendingRequests, requests, swots, audits, usage, given] = await Promise.all([
      prisma.enrollment.findMany({
        where: {
          userId: person.id,
          batchId: null,
          status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
        },
        include: {
          completions: { select: { itemType: true, itemId: true, completedAt: true } },
          certificate: true,
          assessmentAttempts: {
            where: { status: { not: "IN_PROGRESS" } },
            include: {
              quiz: { select: { id: true, title: true, kind: true } },
              answers: {
                include: {
                  question: {
                    select: {
                      id: true,
                      prompt: true,
                      type: true,
                      points: true,
                      options: { select: { id: true, label: true } },
                    },
                  },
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
          program: { select: { id: true, title: true } },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.courseEnrollmentRequest.count({
        where: { salesExecutiveId: person.id, status: CourseEnrollmentRequestStatus.PENDING },
      }),
      prisma.courseEnrollmentRequest.findMany({
        where: { salesExecutiveId: person.id },
        include: { course: { select: { id: true, title: true } } },
        orderBy: { createdAt: "desc" },
        take: 20,
      }),
      prisma.traineeSwot.findMany({
        where: { traineeId: person.id },
        include: { author: { select: { name: true } } },
        orderBy: { createdAt: "desc" },
      }),
      prisma.traineeAudit.findMany({
        where: { traineeId: person.id, deletedAt: null },
        include: { trainer: { select: { name: true } } },
        orderBy: { auditDate: "desc" },
      }),
      prisma.appUsageSession.findMany({
        where: { userId: person.id },
        orderBy: { startedAt: "desc" },
        take: 30,
        select: { id: true, startedAt: true, endedAt: true, durationSeconds: true },
      }),
      prisma.trainerAssignmentSubmission.findMany({
        where: { traineeId: person.id },
        include: { assignment: { select: { id: true, title: true, dueAt: true, maxMarks: true } } },
        orderBy: { submittedAt: "asc" },
        take: 50,
      }),
    ]);

    const activeEnrollments = enrollments.filter((row) => !isExitedEnrollment(row.status));
    const courses = [];
    const scores: number[] = [];
    let assignmentsSubmitted = 0;

    for (const enrollment of activeEnrollments) {
      const program = await programRepository.findTreeById(enrollment.programId);
      if (!program) continue;
      const view = progressService.compute(program, enrollment.id, progressService.factsFromEnrollment(enrollment));
      const lessons: Array<{ title: string; status: string }> = [];
      const courseQuizzes: Array<{ title: string; status: string; score: number | null }> = [];
      const courseAssignments: Array<{ title: string; status: string; score: number | null }> = [];
      for (const week of view.weeks) {
        for (const day of week.days) {
          for (const item of day.items) lessons.push({ title: item.title, status: item.status });
          for (const quiz of day.quizzes) {
            const score = "score" in quiz && typeof quiz.score === "number" ? quiz.score : null;
            if (score !== null) scores.push(score);
            courseQuizzes.push({ title: quiz.title, status: quiz.status, score });
          }
          for (const assignment of day.assignments) {
            const submission = enrollment.assignmentSubmissions.find((row) => row.assignmentId === assignment.id);
            if (submission && submission.status !== "IN_PROGRESS") assignmentsSubmitted += 1;
            courseAssignments.push({
              title: assignment.title,
              status: submission?.status ?? assignment.status,
              score: submission?.score ?? null,
            });
          }
        }
      }
      const trainers = await prisma.directEnrollmentTrainer.findMany({
        where: { enrollmentId: enrollment.id },
        select: { trainer: { select: trainerSelect } },
        orderBy: { createdAt: "asc" },
      });
      courses.push({
        enrollmentId: enrollment.id,
        programId: enrollment.programId,
        title: enrollment.program.title,
        progress: view.progress.percent,
        outcome: view.course.outcome,
        status: enrollment.status,
        joinedAt: enrollment.joinedAt.toISOString(),
        completedItems: enrollment.completions.length,
        certificate: enrollment.certificate
          ? {
              certificateId: enrollment.certificate.certificateId,
              status: enrollment.certificate.status,
              finalScore: Number(enrollment.certificate.finalScore),
              issuedAt: enrollment.certificate.issuedAt.toISOString(),
            }
          : null,
        trainers: trainers.map((row) => row.trainer),
        lessons,
        quizzes: courseQuizzes,
        assignments: courseAssignments,
      });
    }

    const quizzes = activeEnrollments.flatMap((row) =>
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
    );

    const assignments = [
      ...activeEnrollments.flatMap((row) =>
        row.assignmentSubmissions.map((item) => ({
          kind: "course" as const,
          id: item.id,
          title: item.assignment.title,
          body: item.body,
          link: "",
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
        isLate: item.isLate,
        score: item.marks,
        feedback: item.feedback,
        status: item.status,
        submittedAt: item.submittedAt.toISOString(),
      })),
    ];

    const timeline = [
      ...activeEnrollments.map((row) => ({
        at: row.joinedAt.toISOString(),
        kind: "enrollment",
        label: `Joined ${row.program.title}`,
      })),
      ...quizzes
        .filter((row) => row.submittedAt)
        .map((row) => ({
          at: row.submittedAt!,
          kind: "quiz",
          label: `${row.quiz.title}: ${row.score ?? "ungraded"}`,
        })),
      ...assignments
        .filter((row) => row.submittedAt)
        .map((row) => ({
          at: row.submittedAt!,
          kind: "assignment",
          label: row.title,
        })),
      ...requests.map((row) => ({
        at: row.createdAt.toISOString(),
        kind: "request",
        label: `Course request: ${row.course.title} (${row.status.toLowerCase()})`,
      })),
    ].sort((left, right) => left.at.localeCompare(right.at));

    const overallProgress =
      courses.length === 0 ? 0 : Math.round(courses.reduce((sum, course) => sum + course.progress, 0) / courses.length);
    const avgScore = scores.length === 0 ? null : Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length);

    return {
      source: "SELF_ADDED" as const,
      readOnly: true as const,
      person: { id: person.id, name: person.name, email: person.email, isActive: person.isActive },
      summary: {
        enrolledCourses: courses.length,
        overallProgress,
        avgScore,
        assignmentsSubmitted,
        pendingRequests,
        audits: audits.length,
        swots: swots.length,
      },
      handover: null,
      batches: [] as Array<{ id: string; name: string }>,
      batch: null,
      courses,
      quizzes,
      assignments,
      attendance: {
        tracked: activeEnrollments.some((row) => row.attendances.length > 0),
        records: activeEnrollments.flatMap((row) =>
          row.attendances.map((item) => ({
            status: item.status,
            title: item.trainingSession.title,
            startsAt: item.trainingSession.startsAt.toISOString(),
          })),
        ),
        activities: [] as Array<{ id: string; title: string; startsAt: string }>,
        usage: usage.map((row) => ({
          id: row.id,
          startedAt: row.startedAt.toISOString(),
          durationSeconds: row.durationSeconds,
        })),
      },
      swot: swots.map((row) => ({
        id: row.id,
        strengths: row.strengths,
        weaknesses: row.weaknesses,
        opportunities: row.opportunities,
        threats: row.threats,
        createdAt: row.createdAt.toISOString(),
        author: { name: row.author.name },
      })),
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
      requests: requests.map((row) => ({
        id: row.id,
        status: row.status,
        notes: row.notes,
        createdAt: row.createdAt.toISOString(),
        course: row.course,
      })),
    };
  },

  async listRequests(user: AuthUser, status?: string) {
    assertSuperAdmin(user);
    const filter =
      status === "PENDING" || status === "APPROVED" || status === "REJECTED"
        ? (status as CourseEnrollmentRequestStatus)
        : undefined;
    const rows = await prisma.courseEnrollmentRequest.findMany({
      where: filter ? { status: filter } : {},
      include: {
        salesExecutive: { select: { id: true, name: true, email: true } },
        course: { select: { id: true, title: true, createdByUserId: true } },
        requestedByTeamLead: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    const enrollmentLookups = await Promise.all(
      rows.map(async (row) => {
        if (row.enrollmentId) {
          return { requestId: row.id, enrollmentId: row.enrollmentId };
        }
        if (row.status !== CourseEnrollmentRequestStatus.APPROVED) {
          return { requestId: row.id, enrollmentId: null as string | null };
        }
        const enrollment = await prisma.enrollment.findFirst({
          where: {
            userId: row.salesExecutiveId,
            programId: row.courseId,
            batchId: null,
            status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
          },
          select: { id: true },
        });
        return { requestId: row.id, enrollmentId: enrollment?.id ?? null };
      }),
    );
    const enrollmentByRequest = new Map(enrollmentLookups.map((row) => [row.requestId, row.enrollmentId]));
    const enrollmentIds = enrollmentLookups.map((row) => row.enrollmentId).filter((id): id is string => Boolean(id));
    const trainerRows =
      enrollmentIds.length === 0
        ? []
        : await prisma.directEnrollmentTrainer.findMany({
            where: { enrollmentId: { in: enrollmentIds } },
            select: { enrollmentId: true, trainer: { select: trainerSelect } },
            orderBy: { createdAt: "asc" },
          });
    const trainersByEnrollment = new Map<string, Array<{ id: string; name: string; email: string }>>();
    for (const row of trainerRows) {
      const list = trainersByEnrollment.get(row.enrollmentId) ?? [];
      list.push(row.trainer);
      trainersByEnrollment.set(row.enrollmentId, list);
    }
    return {
      requests: rows.map((row) => {
        const enrollmentId = enrollmentByRequest.get(row.id) ?? null;
        return {
          id: row.id,
          status: row.status,
          notes: row.notes,
          reviewNotes: row.reviewNotes,
          createdAt: row.createdAt.toISOString(),
          reviewedAt: row.reviewedAt?.toISOString() ?? null,
          enrollmentId,
          suggestedTrainerId: row.course.createdByUserId,
          salesExecutive: row.salesExecutive,
          course: { id: row.course.id, title: row.course.title },
          teamLead: row.requestedByTeamLead,
          trainers: enrollmentId ? trainersByEnrollment.get(enrollmentId) ?? [] : [],
        };
      }),
    };
  },

  async pendingCount(user: AuthUser) {
    assertSuperAdmin(user);
    const count = await prisma.courseEnrollmentRequest.count({
      where: { status: CourseEnrollmentRequestStatus.PENDING },
    });
    return { count };
  },

  async approve(
    user: AuthUser,
    requestId: string,
    input: { trainerIds: string[]; reviewNotes?: string },
  ) {
    assertSuperAdmin(user);
    const trainers = await resolveActiveTrainers(input.trainerIds);
    const request = await prisma.courseEnrollmentRequest.findUnique({
      where: { id: requestId },
      include: { course: { select: { status: true, title: true } }, salesExecutive: { select: { id: true, role: true, isActive: true } } },
    });
    if (!request) {
      throw ApiError.notFound("Course request not found.");
    }
    if (request.status !== CourseEnrollmentRequestStatus.PENDING) {
      throw ApiError.badRequest("This request has already been reviewed.");
    }
    if (!BATCHABLE.includes(request.course.status)) {
      throw ApiError.badRequest("This course is no longer approved.");
    }
    if (
      !request.salesExecutive.isActive ||
      (request.salesExecutive.role !== Role.SALES_EXECUTIVE && request.salesExecutive.role !== Role.TRAINEE)
    ) {
      throw ApiError.badRequest("This person cannot be enrolled.");
    }

    const existing = await prisma.enrollment.findFirst({
      where: {
        userId: request.salesExecutiveId,
        programId: request.courseId,
        batchId: null,
        status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
      },
    });

    const enrollmentId = await prisma.$transaction(async (tx) => {
      const enrollment =
        existing ??
        (await tx.enrollment.create({
          data: {
            programId: request.courseId,
            userId: request.salesExecutiveId,
            enrolledByUserId: user.id,
            batchId: null,
            status: EnrollmentStatus.ACTIVE,
          },
        }));
      await replaceDirectTrainers(tx, enrollment.id, request.courseId, trainers);
      await tx.courseEnrollmentRequest.update({
        where: { id: request.id },
        data: {
          status: CourseEnrollmentRequestStatus.APPROVED,
          reviewedByAdminId: user.id,
          reviewedAt: new Date(),
          reviewNotes: input.reviewNotes?.trim() ?? "",
          enrollmentId: enrollment.id,
        },
      });
      return enrollment.id;
    });

    return {
      approved: true,
      courseTitle: request.course.title,
      enrollmentId,
      trainers,
      trainerCount: trainers.length,
    };
  },

  async updateEnrollmentTrainers(user: AuthUser, enrollmentId: string, trainerIds: string[]) {
    assertSuperAdmin(user);
    const trainers = await resolveActiveTrainers(trainerIds);
    const enrollment = await prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      select: { id: true, programId: true, batchId: true, user: { select: { role: true } } },
    });
    if (!enrollment || enrollment.batchId !== null || enrollment.user.role !== Role.SALES_EXECUTIVE) {
      throw ApiError.notFound("Direct Sales Executive enrollment not found.");
    }
    await prisma.$transaction(async (tx) => {
      await replaceDirectTrainers(tx, enrollment.id, enrollment.programId, trainers);
    });
    return { enrollmentId: enrollment.id, trainers };
  },

  async reject(user: AuthUser, requestId: string, reviewNotes: string) {
    assertSuperAdmin(user);
    const request = await prisma.courseEnrollmentRequest.findUnique({ where: { id: requestId } });
    if (!request) {
      throw ApiError.notFound("Course request not found.");
    }
    if (request.status !== CourseEnrollmentRequestStatus.PENDING) {
      throw ApiError.badRequest("This request has already been reviewed.");
    }
    await prisma.courseEnrollmentRequest.update({
      where: { id: request.id },
      data: {
        status: CourseEnrollmentRequestStatus.REJECTED,
        reviewNotes: reviewNotes.trim(),
        reviewedByAdminId: user.id,
        reviewedAt: new Date(),
      },
    });
    return { rejected: true };
  },
};
