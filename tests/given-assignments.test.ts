import { Role } from "../src/generated/prisma";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/config/prisma";
import { hashPassword } from "../src/utils/password";
import { cookieFrom } from "./helpers";

const app = createApp();
const suffix = `${Date.now()}-given`;
const password = "TestPass123!";

const accounts = {
  trainer: { name: "Given Trainer", email: `given.trainer.${suffix}@lms.local`, role: Role.TRAINER },
  other: { name: "Given Other", email: `given.other.${suffix}@lms.local`, role: Role.TRAINER },
  trainee: { name: "Given Trainee", email: `given.trainee.${suffix}@lms.local`, role: Role.TRAINEE },
  outsider: { name: "Given Outsider", email: `given.out.${suffix}@lms.local`, role: Role.TRAINEE },
};

async function login(email: string) {
  const response = await request(app).post("/api/v1/auth/login").send({ email, password });
  expect(response.status).toBe(200);
  return cookieFrom(response);
}

describe("trainer-created assignments", () => {
  let trainerId = "";
  let traineeId = "";
  let batchId = "";
  let otherBatchId = "";

  beforeAll(async () => {
    const passwordHash = await hashPassword(password);
    await prisma.user.createMany({ data: Object.values(accounts).map((account) => ({ ...account, passwordHash })) });
    const trainer = await prisma.user.findUniqueOrThrow({ where: { email: accounts.trainer.email } });
    const other = await prisma.user.findUniqueOrThrow({ where: { email: accounts.other.email } });
    const trainee = await prisma.user.findUniqueOrThrow({ where: { email: accounts.trainee.email } });
    trainerId = trainer.id;
    traineeId = trainee.id;
    const program = await prisma.program.create({
      data: {
        title: `Given ${suffix}`,
        description: "Given assignment test",
        category: "General",
        difficulty: "BEGINNER",
        durationWeeks: 1,
        trainingMode: "PROGRESSION",
        status: "PUBLISHED",
        createdByUserId: trainerId,
      },
    });
    const batch = await prisma.programBatch.create({ data: { programId: program.id, name: "Given batch", createdByUserId: trainerId } });
    const otherBatch = await prisma.programBatch.create({ data: { programId: program.id, name: "Other given batch", createdByUserId: other.id } });
    batchId = batch.id;
    otherBatchId = otherBatch.id;
    await prisma.batchTrainer.createMany({
      data: [
        { batchId, userId: trainerId, role: "SALES" },
        { batchId: otherBatchId, userId: other.id, role: "SALES" },
      ],
    });
    await prisma.enrollment.create({ data: { programId: program.id, userId: traineeId, batchId, enrolledByUserId: trainerId } });
  });

  afterAll(async () => {
    const emails = Object.values(accounts).map((account) => account.email);
    await prisma.trainerAssignment.deleteMany({ where: { createdBy: { email: { in: emails } } } });
    await prisma.announcement.deleteMany({ where: { createdBy: { email: { in: emails } } } });
    await prisma.enrollment.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.program.deleteMany({ where: { createdBy: { email: { in: emails } } } });
    await prisma.session.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
  });

  it("blocks another batch trainer, flags late work, keeps versions, and refuses delete after a submission", async () => {
    const trainerCookie = await login(accounts.trainer.email);
    const otherCookie = await login(accounts.other.email);
    const traineeCookie = await login(accounts.trainee.email);
    const outsiderCookie = await login(accounts.outsider.email);

    const denied = await request(app)
      .post("/api/v1/trainer/given-assignments")
      .set("Cookie", otherCookie)
      .send({
        title: "Nope",
        batchId,
        status: "PUBLISHED",
        target: { type: "BATCH" },
      });
    expect(denied.status).toBe(403);

    const wrongBatch = await request(app)
      .post("/api/v1/trainer/given-assignments")
      .set("Cookie", trainerCookie)
      .send({ title: "Wrong batch", batchId: otherBatchId, status: "PUBLISHED", target: { type: "BATCH" } });
    expect(wrongBatch.status).toBe(403);

    const created = await request(app)
      .post("/api/v1/trainer/given-assignments")
      .set("Cookie", trainerCookie)
      .send({
        title: "Call review",
        instructions: "Write three lines.",
        batchId,
        dueAt: new Date(Date.now() - 60_000).toISOString(),
        allowLate: true,
        maxMarks: 10,
        submissionType: "TEXT",
        status: "PUBLISHED",
        target: { type: "TRAINEES", traineeIds: [traineeId] },
      });
    expect(created.status).toBe(201);
    const assignmentId = created.body.data.assignment.id as string;

    const hidden = await request(app).get(`/api/v1/trainee/given-assignments/${assignmentId}`).set("Cookie", outsiderCookie);
    expect(hidden.status).toBe(403);

    const submitted = await request(app)
      .post(`/api/v1/trainee/given-assignments/${assignmentId}/submit`)
      .set("Cookie", traineeCookie)
      .send({ text: "First try" });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.submission.isLate).toBe(true);

    const again = await request(app)
      .post(`/api/v1/trainee/given-assignments/${assignmentId}/submit`)
      .set("Cookie", traineeCookie)
      .send({ text: "Too soon" });
    expect(again.status).toBe(400);

    const detail = await request(app).get(`/api/v1/trainer/given-assignments/${assignmentId}`).set("Cookie", trainerCookie);
    const submissionId = detail.body.data.trainees[0].submission.id as string;
    const returned = await request(app)
      .post(`/api/v1/trainer/given-assignments/${assignmentId}/submissions/${submissionId}/grade`)
      .set("Cookie", trainerCookie)
      .send({ action: "RETURN", feedback: "Add one more example." });
    expect(returned.status).toBe(200);

    const resubmitted = await request(app)
      .post(`/api/v1/trainee/given-assignments/${assignmentId}/submit`)
      .set("Cookie", traineeCookie)
      .send({ text: "Second try" });
    expect(resubmitted.status).toBe(200);

    const after = await request(app).get(`/api/v1/trainee/given-assignments/${assignmentId}`).set("Cookie", traineeCookie);
    expect(after.body.data.submission.text).toBe("Second try");
    expect(after.body.data.submission.versions).toHaveLength(1);

    const blocked = await request(app).delete(`/api/v1/trainer/given-assignments/${assignmentId}`).set("Cookie", trainerCookie);
    expect(blocked.status).toBe(200);
    expect(blocked.body.data.deleted).toBe(false);
    expect(blocked.body.data.closed).toBe(true);

    const closedSubmit = await request(app)
      .post(`/api/v1/trainee/given-assignments/${assignmentId}/submit`)
      .set("Cookie", traineeCookie)
      .send({ text: "After close" });
    expect(closedSubmit.status).toBe(400);
  });

  it("rejects a late submission when late work is closed", async () => {
    const trainerCookie = await login(accounts.trainer.email);
    const traineeCookie = await login(accounts.trainee.email);
    const created = await request(app)
      .post("/api/v1/trainer/given-assignments")
      .set("Cookie", trainerCookie)
      .send({
        title: "Closed late",
        batchId,
        dueAt: new Date(Date.now() - 60_000).toISOString(),
        allowLate: false,
        submissionType: "TEXT",
        status: "PUBLISHED",
        target: { type: "TRAINEES", traineeIds: [traineeId] },
      });
    expect(created.status).toBe(201);
    const assignmentId = created.body.data.assignment.id as string;
    const submitted = await request(app)
      .post(`/api/v1/trainee/given-assignments/${assignmentId}/submit`)
      .set("Cookie", traineeCookie)
      .send({ text: "Too late" });
    expect(submitted.status).toBe(400);
  });
});
