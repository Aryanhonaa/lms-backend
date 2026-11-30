import { CourseOutcome, ProgramStatus, Role, TrainingMode, Difficulty } from "../src/generated/prisma";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/config/prisma";
import { hashPassword } from "../src/utils/password";
import { cookieFrom } from "./helpers";

const app = createApp();
const suffix = `${Date.now()}-lead`;
const password = "TestPass123!";

const emails = {
  super: `lead.super.${suffix}@lms.local`,
  admin: `lead.admin.${suffix}@lms.local`,
  blockedAdmin: `lead.blocked.${suffix}@lms.local`,
  trainer: `lead.trainer.${suffix}@lms.local`,
  otherTrainer: `lead.other.${suffix}@lms.local`,
  trainee: `lead.trainee.${suffix}@lms.local`,
  stranger: `lead.stranger.${suffix}@lms.local`,
  teamLead: `lead.team.${suffix}@lms.local`,
};

let cookies: Record<keyof typeof emails, string>;
let programId = "";
let draftId = "";
let batchId = "";
let traineeId = "";
let strangerId = "";
let teamLeadId = "";
let handoverId = "";

async function login(email: string) {
  const response = await request(app).post("/api/v1/auth/login").send({ email, password });
  expect(response.status).toBe(200);
  return cookieFrom(response);
}

beforeAll(async () => {
  const passwordHash = await hashPassword(password);
  const rows = [
    { email: emails.super, role: Role.SUPER_ADMIN, name: "Lead Super" },
    { email: emails.admin, role: Role.ADMIN, name: "Lead Admin" },
    { email: emails.blockedAdmin, role: Role.ADMIN, name: "Blocked Admin", canHandOver: false },
    { email: emails.trainer, role: Role.TRAINER, name: "Lead Trainer" },
    { email: emails.otherTrainer, role: Role.TRAINER, name: "Other Trainer" },
    { email: emails.trainee, role: Role.TRAINEE, name: "Nina Example" },
    { email: emails.stranger, role: Role.TRAINEE, name: "Other Trainee" },
    { email: emails.teamLead, role: Role.TEAM_LEAD, name: "Team Lead" },
  ];
  for (const row of rows) {
    await prisma.user.create({
      data: { name: row.name, email: row.email, role: row.role, passwordHash, canHandOver: row.canHandOver ?? true },
    });
  }
  const trainer = await prisma.user.findUniqueOrThrow({ where: { email: emails.trainer } });
  const trainee = await prisma.user.findUniqueOrThrow({ where: { email: emails.trainee } });
  const stranger = await prisma.user.findUniqueOrThrow({ where: { email: emails.stranger } });
  const lead = await prisma.user.findUniqueOrThrow({ where: { email: emails.teamLead } });
  traineeId = trainee.id;
  strangerId = stranger.id;
  teamLeadId = lead.id;
  const published = await prisma.program.create({
    data: {
      title: `TEST-lead-course-${suffix}`,
      description: "Published",
      category: "General",
      difficulty: Difficulty.BEGINNER,
      durationWeeks: 1,
      trainingMode: TrainingMode.PROGRESSION,
      status: ProgramStatus.PUBLISHED,
      createdByUserId: trainer.id,
    },
  });
  const draft = await prisma.program.create({
    data: {
      title: `TEST-lead-draft-${suffix}`,
      description: "Draft",
      category: "General",
      difficulty: Difficulty.BEGINNER,
      durationWeeks: 1,
      trainingMode: TrainingMode.PROGRESSION,
      status: ProgramStatus.DRAFT,
      createdByUserId: trainer.id,
    },
  });
  programId = published.id;
  draftId = draft.id;
  const batch = await prisma.programBatch.create({
    data: { programId, name: `TEST-lead-batch-${suffix}`, createdByUserId: trainer.id },
  });
  batchId = batch.id;
  await prisma.enrollment.create({
    data: { programId, userId: trainee.id, batchId, enrolledByUserId: trainer.id, overallProgress: 40 },
  });
  cookies = {
    super: await login(emails.super),
    admin: await login(emails.admin),
    blockedAdmin: await login(emails.blockedAdmin),
    trainer: await login(emails.trainer),
    otherTrainer: await login(emails.otherTrainer),
    trainee: await login(emails.trainee),
    stranger: await login(emails.stranger),
    teamLead: await login(emails.teamLead),
  };
});

afterAll(async () => {
  await prisma.courseFeedbackFromTeamLead.deleteMany({ where: { courseId: { in: [programId, draftId] } } });
  await prisma.handoverAuditLog.deleteMany({ where: { batchId } });
  await prisma.traineeHandover.deleteMany({ where: { batchId } });
  await prisma.userNotice.deleteMany({ where: { userId: { in: [teamLeadId] } } });
  await prisma.enrollment.deleteMany({ where: { batchId } });
  await prisma.programBatch.deleteMany({ where: { id: batchId } });
  await prisma.program.deleteMany({ where: { id: { in: [programId, draftId] } } });
  await prisma.user.deleteMany({ where: { email: { in: Object.values(emails) } } });
  await prisma.$disconnect();
});

describe("team lead access", () => {
  it("blocks non-super-admins from creating a Team Lead", async () => {
    const response = await request(app).post("/api/v1/admin/users").set("Cookie", cookies.admin).send({
      name: "Nope",
      email: `nope.${suffix}@lms.local`,
      role: "TEAM_LEAD",
      password: "TestPass123!",
    });
    expect(response.status).toBe(403);
  });

  it("lets a Super Admin create a Team Lead and refuses handover until training is complete", async () => {
    const created = await request(app).post("/api/v1/admin/users").set("Cookie", cookies.super).send({
      name: "Extra Lead",
      email: `extra.lead.${suffix}@lms.local`,
      role: "TEAM_LEAD",
      password: "TestPass123!",
    });
    expect(created.status).toBe(201);
    await prisma.user.delete({ where: { email: `extra.lead.${suffix}@lms.local` } });

    const denied = await request(app).post("/api/v1/admin/handovers").set("Cookie", cookies.blockedAdmin).send({
      traineeIds: [traineeId],
      batchId,
      teamLeadId,
    });
    expect(denied.status).toBe(403);

    const early = await request(app).post("/api/v1/admin/handovers").set("Cookie", cookies.admin).send({
      traineeIds: [traineeId],
      batchId,
      teamLeadId,
    });
    expect(early.status).toBe(400);
  });

  it("hands over without changing enrollment data and scopes the Team Lead", async () => {
    await prisma.enrollment.updateMany({
      where: { userId: traineeId, batchId },
      data: { courseOutcome: CourseOutcome.PASSED, overallProgress: 40 },
    });
    const before = await prisma.enrollment.findFirstOrThrow({ where: { userId: traineeId, batchId } });
    const attemptsBefore = await prisma.assessmentAttempt.count({ where: { enrollmentId: before.id } });

    const response = await request(app).post("/api/v1/admin/handovers").set("Cookie", cookies.admin).send({
      traineeIds: [traineeId],
      batchId,
      teamLeadId,
      notes: "Ready for the floor",
    });
    expect(response.status).toBe(201);

    const after = await prisma.enrollment.findFirstOrThrow({ where: { userId: traineeId, batchId } });
    expect(after.overallProgress.toString()).toBe(before.overallProgress.toString());
    expect(after.courseOutcome).toBe(before.courseOutcome);
    expect(after.updatedAt.toISOString()).toBe(before.updatedAt.toISOString());
    expect(await prisma.assessmentAttempt.count({ where: { enrollmentId: before.id } })).toBe(attemptsBefore);

    const list = await request(app).get("/api/v1/team-lead/trainees").set("Cookie", cookies.teamLead);
    expect(list.status).toBe(200);
    expect(list.body.data.trainees.some((row: { trainee: { id: string } }) => row.trainee.id === traineeId)).toBe(true);

    const journey = await request(app).get(`/api/v1/team-lead/trainees/${traineeId}`).set("Cookie", cookies.teamLead);
    expect(journey.status).toBe(200);
    const strangerJourney = await request(app)
      .get(`/api/v1/team-lead/trainees/${strangerId}`)
      .set("Cookie", cookies.teamLead);
    expect(strangerJourney.status).toBe(403);
    expect((await request(app).get("/api/v1/admin/users").set("Cookie", cookies.teamLead)).status).toBe(403);

    handoverId = (
      await prisma.traineeHandover.findFirstOrThrow({
        where: { traineeId, batchId, status: "ACTIVE" },
      })
    ).id;
  });

  it("removes access when the handover is revoked", async () => {
    const revoked = await request(app)
      .post(`/api/v1/admin/handovers/${handoverId}/revoke`)
      .set("Cookie", cookies.super)
      .send({ reason: "Moved teams" });
    expect(revoked.status).toBe(200);
    const journey = await request(app).get(`/api/v1/team-lead/trainees/${traineeId}`).set("Cookie", cookies.teamLead);
    expect(journey.status).toBe(403);
  });

  it("shows approved courses only and keeps feedback with the course owner and admins", async () => {
    const courses = await request(app).get("/api/v1/team-lead/courses").set("Cookie", cookies.teamLead);
    expect(courses.status).toBe(200);
    const ids = courses.body.data.courses.map((row: { id: string }) => row.id);
    expect(ids).toContain(programId);
    expect(ids).not.toContain(draftId);
    expect((await request(app).get(`/api/v1/team-lead/courses/${draftId}`).set("Cookie", cookies.teamLead)).status).toBe(404);

    const feedback = await request(app)
      .post(`/api/v1/team-lead/courses/${programId}/feedback`)
      .set("Cookie", cookies.teamLead)
      .send({ comment: "The scenarios match the floor.", rating: 4 });
    expect(feedback.status).toBe(201);
    const feedbackId = feedback.body.data.feedback.id as string;

    expect(
      (await request(app).get(`/api/v1/trainer/programs/${programId}/team-lead-feedback`).set("Cookie", cookies.trainer)).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/trainer/programs/${programId}/team-lead-feedback`).set("Cookie", cookies.otherTrainer))
        .status,
    ).toBe(403);
    expect((await request(app).get("/api/v1/admin/team-lead-feedback").set("Cookie", cookies.admin)).status).toBe(200);
    expect(
      (await request(app).get(`/api/v1/trainer/programs/${programId}/team-lead-feedback`).set("Cookie", cookies.trainee)).status,
    ).toBe(403);
    expect((await request(app).get("/api/v1/team-lead/feedback").set("Cookie", cookies.teamLead)).status).toBe(200);
    expect(feedbackId).toBeTruthy();
  });
});
