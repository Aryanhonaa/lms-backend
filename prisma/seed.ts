/// <reference types="node" />
import { loadBackendEnv } from "../src/config/load-env";
import { Difficulty, PrismaClient, ProgramStatus, Role, TrainingMode, BatchTrainerRole } from "../src/generated/prisma";
import bcrypt from "bcryptjs";

const databaseUrl = loadBackendEnv();

const prisma = new PrismaClient({
  datasources: { db: { url: databaseUrl } },
});

const DEV_PASSWORD = "DevPass123!";

const users: Array<{ name: string; email: string; role: Role }> = [
  { name: "Ava Admin", email: "admin@lms.local", role: Role.SUPER_ADMIN },
  { name: "Iris Ops", email: "ops@lms.local", role: Role.ADMIN },
  { name: "Theo Trainer", email: "trainer@lms.local", role: Role.TRAINER },
  { name: "Nina Trainee", email: "trainee1@lms.local", role: Role.TRAINEE },
  { name: "Omar Trainee", email: "trainee2@lms.local", role: Role.TRAINEE },
  { name: "Priya Trainee", email: "trainee3@lms.local", role: Role.TRAINEE },
  { name: "Leo Trainee", email: "trainee4@lms.local", role: Role.TRAINEE },
];

async function main(): Promise<void> {
  const passwordHash = await bcrypt.hash(DEV_PASSWORD, 12);

  for (const user of users) {
    await prisma.user.upsert({
      where: { email: user.email },
      update: {
        name: user.name,
        role: user.role,
        passwordHash,
        isActive: true,
      },
      create: {
        name: user.name,
        email: user.email,
        role: user.role,
        passwordHash,
      },
    });
  }

  const trainer = await prisma.user.findUnique({ where: { email: "trainer@lms.local" } });
  const trainee = await prisma.user.findUnique({ where: { email: "trainee1@lms.local" } });
  if (trainer && trainee) {
    let batch = await prisma.programBatch.findFirst({ where: { name: "TEST-Batch-A" } });
    if (!batch) {
      const program = await prisma.program.create({
        data: {
          title: "TEST SWOT Course",
          description: "Seed course for the example SWOT.",
          category: "General",
          difficulty: Difficulty.BEGINNER,
          durationWeeks: 1,
          trainingMode: TrainingMode.PROGRESSION,
          status: ProgramStatus.PUBLISHED,
          createdByUserId: trainer.id,
        },
      });
      batch = await prisma.programBatch.create({
        data: {
          programId: program.id,
          name: "TEST-Batch-A",
          createdByUserId: trainer.id,
        },
      });
      await prisma.batchTrainer.create({
        data: { batchId: batch.id, userId: trainer.id, role: BatchTrainerRole.SALES },
      });
    }
    await prisma.enrollment.upsert({
      where: { batchId_userId: { batchId: batch.id, userId: trainee.id } },
      update: {},
      create: {
        programId: batch.programId,
        userId: trainee.id,
        batchId: batch.id,
        enrolledByUserId: trainer.id,
      },
    });
    const existing = await prisma.traineeSwot.findFirst({
      where: { traineeId: trainee.id, batchId: batch.id },
    });
    if (!existing) {
      await prisma.traineeSwot.create({
        data: {
          traineeId: trainee.id,
          batchId: batch.id,
          authorId: trainer.id,
          strengths: "Picks up new call flows quickly.",
          weaknesses: "Rushes the close when the customer hesitates.",
          opportunities: "A short role-play on objections would help.",
          threats: "Low confidence on pricing questions could stall certification.",
          notes: "Example SWOT from seed. Not shared with the trainee.",
          sharedWithTrainee: false,
        },
      });
    }
    const whole = await prisma.trainerAssignment.findFirst({ where: { title: "TEST-Assignment-1", batchId: batch.id } });
    if (!whole) {
      await prisma.trainerAssignment.create({
        data: {
          title: "TEST-Assignment-1",
          instructions: "Seed assignment for the whole TEST-Batch-A.",
          batchId: batch.id,
          programId: batch.programId,
          createdById: trainer.id,
          dueAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          maxMarks: 20,
          includeFuture: true,
          status: "PUBLISHED",
          submissionType: "ANY",
          targets: { create: [{ traineeId: trainee.id }] },
        },
      });
    }
    const onlyTrainee = await prisma.trainerAssignment.findFirst({ where: { title: "TEST-Assignment-trainee1", batchId: batch.id } });
    if (!onlyTrainee) {
      await prisma.trainerAssignment.create({
        data: {
          title: "TEST-Assignment-trainee1",
          instructions: "Seed assignment for trainee1 only.",
          batchId: batch.id,
          programId: batch.programId,
          createdById: trainer.id,
          includeFuture: false,
          status: "PUBLISHED",
          submissionType: "TEXT",
          targets: { create: [{ traineeId: trainee.id }] },
        },
      });
    }

    const existingCallAudit = await prisma.traineeAudit.findFirst({
      where: { traineeId: trainee.id, batchId: batch.id, auditType: "CALL", feedback: { startsWith: "TEST-" } },
    });
    if (!existingCallAudit) {
      const callAudit = await prisma.traineeAudit.create({
        data: {
          traineeId: trainee.id,
          batchId: batch.id,
          trainerId: trainer.id,
          auditType: "CALL",
          auditDate: new Date(),
          callDurationSeconds: 185,
          score: 82,
          maxScore: 100,
          feedback: "TEST- Call audit: Clear greeting and good discovery, wrap-up could be tighter.",
        },
      });
      await prisma.traineeAuditAttachment.create({
        data: {
          auditId: callAudit.id,
          kind: "RECORDING",
          fileKey: `audits/${callAudit.id}/seed-call.mp3`,
          fileName: "TEST-call-recording.mp3",
          mimeType: "audio/mpeg",
          sizeBytes: 1024,
          storageProvider: "local",
        },
      });
    }

    const existingChatAudit = await prisma.traineeAudit.findFirst({
      where: { traineeId: trainee.id, batchId: batch.id, auditType: "CHAT", feedback: { startsWith: "TEST-" } },
    });
    if (!existingChatAudit) {
      const chatAudit = await prisma.traineeAudit.create({
        data: {
          traineeId: trainee.id,
          batchId: batch.id,
          trainerId: trainer.id,
          auditType: "CHAT",
          auditDate: new Date(),
          score: 91,
          maxScore: 100,
          feedback: "TEST- Chat audit: Empathetic tone and correct policy answers throughout.",
        },
      });
      await prisma.traineeAuditAttachment.create({
        data: {
          auditId: chatAudit.id,
          kind: "SCREENSHOT",
          fileKey: `audits/${chatAudit.id}/seed-chat.png`,
          fileName: "TEST-chat-screenshot.png",
          mimeType: "image/png",
          sizeBytes: 2048,
          storageProvider: "local",
        },
      });
    }
  }

  const teamLeadHash = await bcrypt.hash("12345678", 12);
  const teamLead = await prisma.user.upsert({
    where: { email: "teamlead@lms.local" },
    update: { name: "Tara Team Lead", role: Role.TEAM_LEAD, passwordHash: teamLeadHash, isActive: true },
    create: { name: "Tara Team Lead", email: "teamlead@lms.local", role: Role.TEAM_LEAD, passwordHash: teamLeadHash },
  });
  const nina = await prisma.user.findUnique({ where: { email: "trainee1@lms.local" } });
  const batchA = await prisma.programBatch.findFirst({ where: { name: "TEST-Batch-A" } });
  const admin = await prisma.user.findUnique({ where: { email: "admin@lms.local" } });
  if (nina && batchA && admin) {
    const existingHandover = await prisma.traineeHandover.findFirst({
      where: { traineeId: nina.id, batchId: batchA.id, teamLeadId: teamLead.id, status: "ACTIVE" },
    });
    if (!existingHandover) {
      await prisma.traineeHandover.create({
        data: {
          traineeId: nina.id,
          batchId: batchA.id,
          teamLeadId: teamLead.id,
          handedOverById: admin.id,
          notes: "Seed handover from TEST-Batch-A.",
        },
      });
    }
    const noticeTitle = `New trainee handed over: ${nina.name} from ${batchA.name}`;
    const existingNotice = await prisma.userNotice.findFirst({
      where: { userId: teamLead.id, title: noticeTitle },
    });
    if (!existingNotice) {
      await prisma.userNotice.create({
        data: {
          userId: teamLead.id,
          title: noticeTitle,
          body: `${nina.name} is now on your team.`,
          href: `/team-lead/trainees/${nina.id}`,
          batchName: batchA.name,
          programTitle: nina.name,
        },
      });
    }
  }
  const dsawq = await prisma.program.findFirst({ where: { title: { equals: "dsawq", mode: "insensitive" } } });
  const feedbackCourse =
    dsawq ??
    (await prisma.program.create({
      data: {
        title: "dsawq",
        description: "Seed course for Team Lead feedback.",
        category: "General",
        difficulty: Difficulty.BEGINNER,
        durationWeeks: 1,
        trainingMode: TrainingMode.PROGRESSION,
        status: ProgramStatus.PUBLISHED,
        createdByUserId: (await prisma.user.findUnique({ where: { email: "trainer@lms.local" } }))!.id,
      },
    }));
  const existingFeedback = await prisma.courseFeedbackFromTeamLead.findFirst({
    where: { courseId: feedbackCourse.id, authorId: teamLead.id, comment: { startsWith: "TEST-" } },
  });
  if (!existingFeedback) {
    await prisma.courseFeedbackFromTeamLead.create({
      data: {
        courseId: feedbackCourse.id,
        authorId: teamLead.id,
        rating: 4,
        comment: "TEST- Team Lead feedback on dsawq: the practice scenarios match the live floor.",
      },
    });
  }
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });

  