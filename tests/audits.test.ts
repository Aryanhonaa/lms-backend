import { Role } from "../src/generated/prisma";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/config/prisma";
import { hashPassword } from "../src/utils/password";
import { cookieFrom } from "./helpers";

const app = createApp();
const suffix = `${Date.now()}-audit`;
const password = "TestPass123!";

const accounts = {
  admin: { name: "Audit Admin", email: `audit.admin.${suffix}@lms.local`, role: Role.SUPER_ADMIN },
  trainer: { name: "Audit Trainer", email: `audit.trainer.${suffix}@lms.local`, role: Role.TRAINER },
  other: { name: "Audit Other", email: `audit.other.${suffix}@lms.local`, role: Role.TRAINER },
  trainee: { name: "Audit Trainee", email: `audit.trainee.${suffix}@lms.local`, role: Role.TRAINEE },
};

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const tinyMp3 = Buffer.from("ID3", "utf8");

async function login(email: string) {
  const response = await request(app).post("/api/v1/auth/login").send({ email, password });
  expect(response.status).toBe(200);
  return cookieFrom(response);
}

describe("trainee audits", () => {
  let trainerId = "";
  let otherId = "";
  let traineeId = "";
  let batchId = "";
  let otherBatchId = "";
  let trainerCookie = "";
  let otherCookie = "";
  let traineeCookie = "";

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
        title: `Audit ${suffix}`,
        description: "Audit test course",
        category: "General",
        difficulty: "BEGINNER",
        durationWeeks: 1,
        trainingMode: "PROGRESSION",
        status: "PUBLISHED",
        createdByUserId: trainerId,
      },
    });
    const batch = await prisma.programBatch.create({
      data: { programId: program.id, name: "Audit batch", createdByUserId: trainerId },
    });
    const otherBatch = await prisma.programBatch.create({
      data: { programId: program.id, name: "Other audit batch", createdByUserId: otherId },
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

    trainerCookie = await login(accounts.trainer.email);
    otherCookie = await login(accounts.other.email);
    traineeCookie = await login(accounts.trainee.email);
  });

  afterAll(async () => {
    const emails = Object.values(accounts).map((account) => account.email);
    await prisma.traineeAuditAttachment.deleteMany({
      where: { audit: { trainee: { email: { in: emails } } } },
    });
    await prisma.traineeAudit.deleteMany({ where: { trainee: { email: { in: emails } } } });
    await prisma.enrollment.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.program.deleteMany({ where: { createdBy: { email: { in: emails } } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
  });

  it("lets an assigned trainer create and list call and chat audits", async () => {
    const call = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", trainerCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CALL")
      .field("auditDate", "2026-11-30")
      .field("callDurationSeconds", "125")
      .field("score", "88")
      .field("maxScore", "100")
      .field("feedback", "Solid discovery call.")
      .attach("files", tinyMp3, { filename: "call.mp3", contentType: "audio/mpeg" });
    expect(call.status).toBe(201);
    expect(call.body.data.audit.auditType).toBe("CALL");
    expect(call.body.data.audit.callDurationSeconds).toBe(125);
    expect(call.body.data.audit.attachments).toHaveLength(1);

    const chat = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", trainerCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CHAT")
      .field("auditDate", "2026-11-30")
      .field("score", "91")
      .field("maxScore", "100")
      .field("feedback", "Clear chat answers.")
      .attach("files", tinyPng, { filename: "shot.png", contentType: "image/png" });
    expect(chat.status).toBe(201);
    expect(chat.body.data.audit.auditType).toBe("CHAT");

    const listed = await request(app)
      .get(`/api/v1/trainer/audits?batchId=${batchId}&traineeId=${traineeId}`)
      .set("Cookie", trainerCookie);
    expect(listed.status).toBe(200);
    expect(listed.body.data.audits.length).toBeGreaterThanOrEqual(2);

    const roster = await request(app)
      .get(`/api/v1/trainer/audits/batches/${batchId}/trainees`)
      .set("Cookie", trainerCookie);
    expect(roster.status).toBe(200);
    const row = roster.body.data.trainees.find((item: { id: string }) => item.id === traineeId);
    expect(row.auditCount).toBeGreaterThanOrEqual(2);
  });

  it("forbids trainers of another batch and trainees", async () => {
    const forbidden = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", otherCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CHAT")
      .field("score", "70")
      .field("feedback", "Should fail")
      .attach("files", tinyPng, { filename: "shot.png", contentType: "image/png" });
    expect(forbidden.status).toBe(403);

    const traineeDenied = await request(app)
      .get(`/api/v1/trainer/audits?batchId=${batchId}`)
      .set("Cookie", traineeCookie);
    expect(traineeDenied.status).toBe(403);
  });

  it("validates call/chat requirements and score bounds", async () => {
    const missingRecording = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", trainerCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CALL")
      .field("callDurationSeconds", "30")
      .field("score", "50")
      .field("feedback", "Missing recording");
    expect(missingRecording.status).toBe(400);

    const missingDuration = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", trainerCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CALL")
      .field("score", "50")
      .field("feedback", "Missing duration")
      .attach("files", tinyMp3, { filename: "call.mp3", contentType: "audio/mpeg" });
    expect(missingDuration.status).toBe(400);

    const chatWithDuration = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", trainerCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CHAT")
      .field("callDurationSeconds", "40")
      .field("score", "50")
      .field("feedback", "Chat should not have duration")
      .attach("files", tinyPng, { filename: "shot.png", contentType: "image/png" });
    expect(chatWithDuration.status).toBe(400);

    const scoreTooHigh = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", trainerCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CHAT")
      .field("score", "120")
      .field("maxScore", "100")
      .field("feedback", "Score too high")
      .attach("files", tinyPng, { filename: "shot.png", contentType: "image/png" });
    expect(scoreTooHigh.status).toBe(400);

    const badType = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", trainerCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CHAT")
      .field("score", "50")
      .field("feedback", "Wrong file type")
      .attach("files", Buffer.from("%PDF"), { filename: "doc.pdf", contentType: "application/pdf" });
    expect(badType.status).toBe(400);
  });

  it("soft-deletes audits and hides them from lists", async () => {
    const created = await request(app)
      .post("/api/v1/trainer/audits")
      .set("Cookie", trainerCookie)
      .field("traineeId", traineeId)
      .field("batchId", batchId)
      .field("auditType", "CHAT")
      .field("score", "77")
      .field("feedback", "To delete")
      .attach("files", tinyPng, { filename: "shot.png", contentType: "image/png" });
    expect(created.status).toBe(201);
    const auditId = created.body.data.audit.id as string;

    const removed = await request(app).delete(`/api/v1/trainer/audits/${auditId}`).set("Cookie", trainerCookie);
    expect(removed.status).toBe(200);

    const listed = await request(app)
      .get(`/api/v1/trainer/audits?batchId=${batchId}&traineeId=${traineeId}`)
      .set("Cookie", trainerCookie);
    expect(listed.status).toBe(200);
    expect(listed.body.data.audits.some((row: { id: string }) => row.id === auditId)).toBe(false);

    const detail = await request(app).get(`/api/v1/trainer/audits/${auditId}`).set("Cookie", trainerCookie);
    expect(detail.status).toBe(404);
  });
});
