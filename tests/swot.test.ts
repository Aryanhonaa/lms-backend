import { Role } from "../src/generated/prisma";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/config/prisma";
import { hashPassword } from "../src/utils/password";
import { cookieFrom } from "./helpers";

const app = createApp();
const suffix = `${Date.now()}-swot`;
const password = "TestPass123!";

const accounts = {
  admin: { name: "Swot Admin", email: `swot.admin.${suffix}@lms.local`, role: Role.SUPER_ADMIN },
  trainer: { name: "Swot Trainer", email: `swot.trainer.${suffix}@lms.local`, role: Role.TRAINER },
  other: { name: "Swot Other", email: `swot.other.${suffix}@lms.local`, role: Role.TRAINER },
  trainee: { name: "Swot Trainee", email: `swot.trainee.${suffix}@lms.local`, role: Role.TRAINEE },
};

async function login(email: string) {
  const response = await request(app).post("/api/v1/auth/login").send({ email, password });
  expect(response.status).toBe(200);
  return cookieFrom(response);
}

describe("trainee SWOT", () => {
  let trainerId = "";
  let otherId = "";
  let traineeId = "";
  let batchId = "";
  let otherBatchId = "";

  beforeAll(async () => {
    const passwordHash = await hashPassword(password);
    await prisma.user.createMany({
      data: Object.values(accounts).map((account) => ({ ...account, passwordHash })),
    });
    const trainer = await prisma.user.findUniqueOrThrow({ where: { email: accounts.trainer.email } });
    const other = await prisma.user.findUniqueOrThrow({ where: { email: accounts.other.email } });
    const trainee = await prisma.user.findUniqueOrThrow({ where: { email: accounts.trainee.email } });
    trainerId = trainer.id;
    otherId = other.id;
    traineeId = trainee.id;

    const program = await prisma.program.create({
      data: {
        title: `SWOT ${suffix}`,
        description: "SWOT test course",
        category: "General",
        difficulty: "BEGINNER",
        durationWeeks: 1,
        trainingMode: "PROGRESSION",
        status: "PUBLISHED",
        createdByUserId: trainerId,
      },
    });
    const batch = await prisma.programBatch.create({
      data: { programId: program.id, name: "SWOT batch", createdByUserId: trainerId },
    });
    const otherBatch = await prisma.programBatch.create({
      data: { programId: program.id, name: "Other SWOT batch", createdByUserId: otherId },
    });
    batchId = batch.id;
    otherBatchId = otherBatch.id;
    await prisma.batchTrainer.createMany({
      data: [
        { batchId, userId: trainerId, role: "SALES" },
        { batchId: otherBatchId, userId: otherId, role: "SALES" },
      ],
    });
    await prisma.enrollment.create({
      data: { programId: program.id, userId: traineeId, batchId, enrolledByUserId: trainerId },
    });
  });

  afterAll(async () => {
    const emails = Object.values(accounts).map((account) => account.email);
    await prisma.traineeSwot.deleteMany({ where: { trainee: { email: { in: emails } } } });
    await prisma.enrollment.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.program.deleteMany({ where: { createdBy: { email: { in: emails } } } });
    await prisma.session.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
  });

  it("lets an assigned trainer save versions and blocks everyone else", async () => {
    const trainerCookie = await login(accounts.trainer.email);
    const otherCookie = await login(accounts.other.email);
    const traineeCookie = await login(accounts.trainee.email);
    const adminCookie = await login(accounts.admin.email);

    const invalid = await request(app)
      .post(`/api/v1/trainer/trainees/${traineeId}/swot`)
      .set("Cookie", trainerCookie)
      .send({ batchId, strengths: "", weaknesses: "", opportunities: "", threats: "" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.fields.strengths).toMatch(/at least one/i);

    const tooLong = await request(app)
      .post(`/api/v1/trainer/trainees/${traineeId}/swot`)
      .set("Cookie", trainerCookie)
      .send({ batchId, strengths: "x".repeat(2001) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.fields.strengths).toMatch(/2000/);

    const created = await request(app)
      .post(`/api/v1/trainer/trainees/${traineeId}/swot`)
      .set("Cookie", trainerCookie)
      .send({
        batchId,
        strengths: " Clear explanations ",
        weaknesses: "Timing",
        sharedWithTrainee: false,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.swot.strengths).toBe("Clear explanations");

    const second = await request(app)
      .post(`/api/v1/trainer/trainees/${traineeId}/swot`)
      .set("Cookie", trainerCookie)
      .send({ opportunities: "More practice", sharedWithTrainee: true });
    expect(second.status).toBe(201);

    const listed = await request(app)
      .get(`/api/v1/trainer/trainees/${traineeId}/swot?batchId=${batchId}`)
      .set("Cookie", trainerCookie);
    expect(listed.status).toBe(200);
    expect(listed.body.data.latest.opportunities).toBe("More practice");
    expect(listed.body.data.history).toHaveLength(2);

    const status = await request(app).get(`/api/v1/trainer/batches/${batchId}/swot-status`).set("Cookie", trainerCookie);
    expect(status.status).toBe(200);
    expect(status.body.data.trainees.find((row: { traineeId: string }) => row.traineeId === traineeId)?.hasSwot).toBe(true);

    const forbidden = await request(app)
      .get(`/api/v1/trainer/trainees/${traineeId}/swot?batchId=${batchId}`)
      .set("Cookie", otherCookie);
    expect(forbidden.status).toBe(403);

    const otherWrite = await request(app)
      .post(`/api/v1/trainer/trainees/${traineeId}/swot`)
      .set("Cookie", otherCookie)
      .send({ batchId, strengths: "Nope" });
    expect(otherWrite.status).toBe(403);

    const traineeWrite = await request(app)
      .post(`/api/v1/trainer/trainees/${traineeId}/swot`)
      .set("Cookie", traineeCookie)
      .send({ batchId, strengths: "Self" });
    expect(traineeWrite.status).toBe(403);

    const hidden = await request(app).get("/api/v1/trainee/swot").set("Cookie", traineeCookie);
    expect(hidden.status).toBe(404);

    const admin = await request(app).get(`/api/v1/admin/trainees/${traineeId}/swot`).set("Cookie", adminCookie);
    expect(admin.status).toBe(200);
    expect(admin.body.data.history).toHaveLength(2);  });

  it("lets a DirectEnrollmentTrainer view and save SWOT for a Sales Executive", async () => {
    const se = await prisma.user.create({
      data: {
        name: "Swot SE",
        email: `swot.se.${suffix}@lms.local`,
        role: Role.SALES_EXECUTIVE,
        passwordHash: await hashPassword(password),
      },
    });
    const program = await prisma.program.create({
      data: {
        title: `SE SWOT ${suffix}`,
        description: "Direct enrollment SWOT",
        category: "General",
        difficulty: "BEGINNER",
        durationWeeks: 1,
        trainingMode: "PROGRESSION",
        status: "PUBLISHED",
        createdByUserId: trainerId,
      },
    });
    const enrollment = await prisma.enrollment.create({
      data: {
        programId: program.id,
        userId: se.id,
        batchId: null,
        enrolledByUserId: trainerId,
      },
    });
    await prisma.directEnrollmentTrainer.create({
      data: { enrollmentId: enrollment.id, trainerId },
    });

    const trainerCookie = await login(accounts.trainer.email);
    const otherCookie = await login(accounts.other.email);

    const listed = await request(app)
      .get(`/api/v1/trainer/trainees/${se.id}/swot`)
      .set("Cookie", trainerCookie);
    expect(listed.status).toBe(200);
    expect(listed.body.data.batches).toHaveLength(1);
    expect(listed.body.data.batches[0].kind).toBe("direct");
    expect(listed.body.data.batchId).toBe(enrollment.id);

    const created = await request(app)
      .post(`/api/v1/trainer/trainees/${se.id}/swot`)
      .set("Cookie", trainerCookie)
      .send({
        batchId: enrollment.id,
        strengths: "Handles objections well",
        sharedWithTrainee: false,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.swot.batchId).toBe(enrollment.id);
    expect(created.body.data.swot.strengths).toBe("Handles objections well");

    const forbidden = await request(app)
      .get(`/api/v1/trainer/trainees/${se.id}/swot`)
      .set("Cookie", otherCookie);
    expect(forbidden.status).toBe(403);

    await prisma.traineeSwot.deleteMany({ where: { traineeId: se.id } });
    await prisma.directEnrollmentTrainer.deleteMany({ where: { enrollmentId: enrollment.id } });
    await prisma.enrollment.delete({ where: { id: enrollment.id } });
    await prisma.program.delete({ where: { id: program.id } });
    await prisma.session.deleteMany({ where: { userId: se.id } });
    await prisma.user.delete({ where: { id: se.id } });
  });
});
