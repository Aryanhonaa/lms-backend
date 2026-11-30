/**
 * Find quiz attempts / content completions / assignment submissions whose
 * enrollment.programId does not match the item's program (legacy batch-scoped
 * enrollment bugs), then reassign them to the correct enrollment when unique.
 *
 * Dry-run by default. Apply with: --apply
 *
 * Usage (from lms-backend):
 *   npm run cleanup:misattached
 *   npm run cleanup:misattached -- --apply
 *   npm run cleanup:misattached -- --user <userId>
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "../src/generated/prisma/index.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(root, "../.env");

function loadDatabaseUrl() {
  if (!fs.existsSync(envPath)) {
    throw new Error(`Missing ${envPath}`);
  }
  const text = fs.readFileSync(envPath, "utf8").replace(/^\uFEFF/, "");
  const parsed = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const separator = trimmed.indexOf("=");
    if (separator === -1) {
      continue;
    }
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && value) {
      parsed[key] = value;
    }
  }
  const databaseUrl = parsed.LMS_DATABASE_URL || parsed.DATABASE_URL || "";
  if (!databaseUrl) {
    throw new Error(`No LMS_DATABASE_URL in ${envPath}`);
  }
  process.env.LMS_DATABASE_URL = databaseUrl;
  process.env.DATABASE_URL = databaseUrl;
  return databaseUrl;
}

const prisma = new PrismaClient({
  datasources: { db: { url: loadDatabaseUrl() } },
});
const APPLY = process.argv.includes("--apply");
const userFlag = process.argv.indexOf("--user");
const ONLY_USER = userFlag >= 0 ? process.argv[userFlag + 1] : null;

function quizProgramId(quiz) {
  return quiz.programId ?? quiz.week?.programId ?? quiz.day?.week?.programId ?? null;
}

function dayProgramId(day) {
  return day?.week?.programId ?? null;
}

async function familyBatchIds(batchId) {
  const batch = await prisma.programBatch.findUnique({
    where: { id: batchId },
    select: {
      id: true,
      linkedFromBatchId: true,
      linkedBatches: { select: { id: true } },
    },
  });
  if (!batch) {
    return [batchId];
  }
  const rootId = batch.linkedFromBatchId ?? batch.id;
  if (rootId === batch.id) {
    return [batch.id, ...batch.linkedBatches.map((row) => row.id)];
  }
  const root = await prisma.programBatch.findUnique({
    where: { id: rootId },
    select: { id: true, linkedBatches: { select: { id: true } } },
  });
  if (!root) {
    return [batchId];
  }
  return [root.id, ...root.linkedBatches.map((row) => row.id)];
}

async function findTargetEnrollment({ userId, programId, fromBatchId }) {
  const familyIds = fromBatchId ? await familyBatchIds(fromBatchId) : [];
  const candidates = await prisma.enrollment.findMany({
    where: {
      userId,
      programId,
      status: { not: "REMOVED" },
    },
    select: {
      id: true,
      batchId: true,
      programId: true,
      status: true,
      program: { select: { title: true } },
      batch: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  if (candidates.length === 0) {
    return { target: null, reason: "no_enrollment_in_correct_program" };
  }
  const inFamily = familyIds.length
    ? candidates.filter((row) => familyIds.includes(row.batchId))
    : [];
  if (inFamily.length === 1) {
    return { target: inFamily[0], reason: "unique_family_match" };
  }
  if (inFamily.length > 1) {
    return { target: null, reason: "ambiguous_family_matches", candidates: inFamily };
  }
  if (candidates.length === 1) {
    return { target: candidates[0], reason: "unique_program_enrollment" };
  }
  return { target: null, reason: "ambiguous_program_enrollments", candidates };
}

function printAction(kind, row) {
  console.log(
    JSON.stringify({
      kind,
      mode: APPLY ? "apply" : "dry-run",
      ...row,
    }),
  );
}

async function reassignAttempts() {
  const attempts = await prisma.assessmentAttempt.findMany({
    where: ONLY_USER ? { enrollment: { userId: ONLY_USER } } : undefined,
    select: {
      id: true,
      enrollmentId: true,
      quizId: true,
      attemptNumber: true,
      enrollment: {
        select: {
          id: true,
          userId: true,
          programId: true,
          batchId: true,
          user: { select: { email: true, name: true } },
          program: { select: { title: true } },
          batch: { select: { name: true } },
        },
      },
      quiz: {
        select: {
          id: true,
          title: true,
          programId: true,
          week: { select: { programId: true } },
          day: { select: { week: { select: { programId: true } } } },
        },
      },
    },
  });

  let moved = 0;
  let reported = 0;
  for (const attempt of attempts) {
    const correctProgramId = quizProgramId(attempt.quiz);
    if (!correctProgramId || correctProgramId === attempt.enrollment.programId) {
      continue;
    }
    reported += 1;
    const resolved = await findTargetEnrollment({
      userId: attempt.enrollment.userId,
      programId: correctProgramId,
      fromBatchId: attempt.enrollment.batchId,
    });
    const base = {
      attemptId: attempt.id,
      quizId: attempt.quizId,
      quizTitle: attempt.quiz.title,
      trainee: attempt.enrollment.user.email,
      fromEnrollmentId: attempt.enrollmentId,
      fromProgram: attempt.enrollment.program.title,
      fromBatch: attempt.enrollment.batch?.name ?? null,
      correctProgramId,
      resolution: resolved.reason,
      toEnrollmentId: resolved.target?.id ?? null,
      toProgram: resolved.target?.program.title ?? null,
      toBatch: resolved.target?.batch?.name ?? null,
    };

    if (!resolved.target) {
      printAction("assessment_attempt_report", { ...base, action: "skip" });
      continue;
    }

    const clash = await prisma.assessmentAttempt.findFirst({
      where: {
        enrollmentId: resolved.target.id,
        quizId: attempt.quizId,
        attemptNumber: attempt.attemptNumber,
      },
      select: { id: true },
    });
    if (clash) {
      printAction("assessment_attempt_report", {
        ...base,
        action: "skip",
        resolution: "target_has_same_attempt_number",
        clashAttemptId: clash.id,
      });
      continue;
    }

    printAction("assessment_attempt_reassign", { ...base, action: APPLY ? "update" : "would_update" });
    if (APPLY) {
      await prisma.assessmentAttempt.update({
        where: { id: attempt.id },
        data: { enrollmentId: resolved.target.id },
      });
      moved += 1;
    }
  }
  return { reported, moved };
}

async function resolveContentProgramId(itemType, itemId) {
  const include = { day: { select: { week: { select: { programId: true } } } } };
  if (itemType === "LESSON") {
    const row = await prisma.lesson.findUnique({ where: { id: itemId }, select: include });
    return dayProgramId(row?.day);
  }
  if (itemType === "VIDEO") {
    const row = await prisma.video.findUnique({ where: { id: itemId }, select: include });
    return dayProgramId(row?.day);
  }
  if (itemType === "RESOURCE") {
    const row = await prisma.resource.findUnique({ where: { id: itemId }, select: include });
    return dayProgramId(row?.day);
  }
  if (itemType === "REEL") {
    const row = await prisma.reel.findUnique({ where: { id: itemId }, select: include });
    return dayProgramId(row?.day);
  }
  return null;
}

async function reassignCompletions() {
  const completions = await prisma.contentCompletion.findMany({
    where: ONLY_USER ? { enrollment: { userId: ONLY_USER } } : undefined,
    select: {
      id: true,
      enrollmentId: true,
      itemType: true,
      itemId: true,
      enrollment: {
        select: {
          id: true,
          userId: true,
          programId: true,
          batchId: true,
          user: { select: { email: true } },
          program: { select: { title: true } },
          batch: { select: { name: true } },
        },
      },
    },
  });

  let moved = 0;
  let reported = 0;
  for (const completion of completions) {
    const correctProgramId = await resolveContentProgramId(completion.itemType, completion.itemId);
    if (!correctProgramId || correctProgramId === completion.enrollment.programId) {
      continue;
    }
    reported += 1;
    const resolved = await findTargetEnrollment({
      userId: completion.enrollment.userId,
      programId: correctProgramId,
      fromBatchId: completion.enrollment.batchId,
    });
    const base = {
      completionId: completion.id,
      itemType: completion.itemType,
      itemId: completion.itemId,
      trainee: completion.enrollment.user.email,
      fromEnrollmentId: completion.enrollmentId,
      fromProgram: completion.enrollment.program.title,
      fromBatch: completion.enrollment.batch?.name ?? null,
      correctProgramId,
      resolution: resolved.reason,
      toEnrollmentId: resolved.target?.id ?? null,
      toProgram: resolved.target?.program.title ?? null,
      toBatch: resolved.target?.batch?.name ?? null,
    };

    if (!resolved.target) {
      printAction("content_completion_report", { ...base, action: "skip" });
      continue;
    }

    const clash = await prisma.contentCompletion.findFirst({
      where: {
        enrollmentId: resolved.target.id,
        itemType: completion.itemType,
        itemId: completion.itemId,
      },
      select: { id: true },
    });
    if (clash) {
      printAction("content_completion_report", {
        ...base,
        action: APPLY ? "delete_duplicate_source" : "would_delete_duplicate_source",
        resolution: "target_already_has_completion",
        clashCompletionId: clash.id,
      });
      if (APPLY) {
        await prisma.contentCompletion.delete({ where: { id: completion.id } });
        moved += 1;
      }
      continue;
    }

    printAction("content_completion_reassign", { ...base, action: APPLY ? "update" : "would_update" });
    if (APPLY) {
      await prisma.contentCompletion.update({
        where: { id: completion.id },
        data: { enrollmentId: resolved.target.id },
      });
      moved += 1;
    }
  }
  return { reported, moved };
}

async function reassignSubmissions() {
  const submissions = await prisma.assignmentSubmission.findMany({
    where: ONLY_USER ? { enrollment: { userId: ONLY_USER } } : undefined,
    select: {
      id: true,
      enrollmentId: true,
      assignmentId: true,
      revision: true,
      enrollment: {
        select: {
          id: true,
          userId: true,
          programId: true,
          batchId: true,
          user: { select: { email: true } },
          program: { select: { title: true } },
          batch: { select: { name: true } },
        },
      },
      assignment: {
        select: {
          id: true,
          title: true,
          day: { select: { week: { select: { programId: true } } } },
        },
      },
    },
  });

  let moved = 0;
  let reported = 0;
  for (const submission of submissions) {
    const correctProgramId = dayProgramId(submission.assignment.day);
    if (!correctProgramId || correctProgramId === submission.enrollment.programId) {
      continue;
    }
    reported += 1;
    const resolved = await findTargetEnrollment({
      userId: submission.enrollment.userId,
      programId: correctProgramId,
      fromBatchId: submission.enrollment.batchId,
    });
    const base = {
      submissionId: submission.id,
      assignmentId: submission.assignmentId,
      assignmentTitle: submission.assignment.title,
      trainee: submission.enrollment.user.email,
      fromEnrollmentId: submission.enrollmentId,
      fromProgram: submission.enrollment.program.title,
      fromBatch: submission.enrollment.batch?.name ?? null,
      correctProgramId,
      resolution: resolved.reason,
      toEnrollmentId: resolved.target?.id ?? null,
      toProgram: resolved.target?.program.title ?? null,
      toBatch: resolved.target?.batch?.name ?? null,
    };

    if (!resolved.target) {
      printAction("assignment_submission_report", { ...base, action: "skip" });
      continue;
    }

    const clash = await prisma.assignmentSubmission.findFirst({
      where: {
        enrollmentId: resolved.target.id,
        assignmentId: submission.assignmentId,
        revision: submission.revision,
      },
      select: { id: true },
    });
    if (clash) {
      printAction("assignment_submission_report", {
        ...base,
        action: "skip",
        resolution: "target_has_same_revision",
        clashSubmissionId: clash.id,
      });
      continue;
    }

    printAction("assignment_submission_reassign", { ...base, action: APPLY ? "update" : "would_update" });
    if (APPLY) {
      await prisma.assignmentSubmission.update({
        where: { id: submission.id },
        data: { enrollmentId: resolved.target.id },
      });
      moved += 1;
    }
  }
  return { reported, moved };
}

const AUTO_NOTICE = /^(Graded|Grade updated|Answers available):\s*/;

async function fixNotifications() {
  const rows = await prisma.announcement.findMany({
    where: {
      batchId: { not: null },
      OR: [
        { title: { startsWith: "Graded:" } },
        { title: { startsWith: "Grade updated:" } },
        { title: { startsWith: "Answers available:" } },
      ],
    },
    include: {
      recipients: { select: { userId: true } },
      batch: { select: { id: true, name: true } },
    },
  });

  let reported = 0;
  let fixed = 0;
  for (const row of rows) {
    const quizTitle = row.title.replace(AUTO_NOTICE, "");
    const attempts = await prisma.assessmentAttempt.findMany({
      where: {
        quiz: { title: quizTitle },
        ...(ONLY_USER ? { enrollment: { userId: ONLY_USER } } : {}),
      },
      select: { enrollment: { select: { userId: true, batchId: true, batch: { select: { name: true } } } } },
    });
    const recipientIds = new Set(row.recipients.map((item) => item.userId));
    const relevant =
      recipientIds.size > 0
        ? attempts.filter((attempt) => recipientIds.has(attempt.enrollment.userId))
        : attempts;
    if (relevant.length === 0) {
      continue;
    }
    if (relevant.some((attempt) => attempt.enrollment.batchId === row.batchId)) {
      continue;
    }
    const targetIds = [...new Set(relevant.map((attempt) => attempt.enrollment.batchId))];
    reported += 1;
    const action = targetIds.length === 1 ? (APPLY ? "retarget" : "would_retarget") : APPLY ? "delete" : "would_delete";
    printAction("notification_wrong_batch", {
      announcementId: row.id,
      title: row.title,
      fromBatch: row.batch?.name ?? null,
      toBatchId: targetIds.length === 1 ? targetIds[0] : null,
      action,
    });
    if (!APPLY) {
      continue;
    }
    if (targetIds.length === 1) {
      await prisma.announcement.update({ where: { id: row.id }, data: { batchId: targetIds[0] } });
    } else {
      await prisma.announcement.delete({ where: { id: row.id } });
    }
    fixed += 1;
  }

  const groups = new Map();
  for (const row of rows) {
    const people = row.recipients.length
      ? row.recipients.map((item) => item.userId).sort().join(",")
      : "broadcast";
    const key = `${row.title.trim().toLowerCase()}|${people}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    if (list.length < 2) {
      continue;
    }
    const quizTitle = list[0].title.replace(AUTO_NOTICE, "").trim();
    const attempts = await prisma.assessmentAttempt.findMany({
      where: { quiz: { title: quizTitle } },
      orderBy: { createdAt: "desc" },
      select: { enrollment: { select: { userId: true, batchId: true } } },
    });
    const recipientIds = new Set(list[0].recipients.map((item) => item.userId));
    const relevant =
      recipientIds.size > 0
        ? attempts.filter((attempt) => recipientIds.has(attempt.enrollment.userId))
        : attempts;
    const keepBatch = relevant[0]?.enrollment.batchId ?? list[0].batchId;
    const keep = list.find((row) => row.batchId === keepBatch) ?? list[0];
    for (const row of list) {
      if (row.id === keep.id) {
        continue;
      }
      reported += 1;
      printAction("notification_duplicate", {
        announcementId: row.id,
        title: row.title,
        fromBatch: row.batch?.name ?? null,
        keepAnnouncementId: keep.id,
        action: APPLY ? "delete" : "would_delete",
      });
      if (APPLY) {
        await prisma.announcement.delete({ where: { id: row.id } });
        fixed += 1;
      }
    }
  }
  return { reported, fixed };
}

async function main() {
  console.error(`Mode: ${APPLY ? "APPLY (writes enabled)" : "DRY-RUN (no writes)"}`);
  if (ONLY_USER) {
    console.error(`Scoped to user: ${ONLY_USER}`);
  }

  const attempts = await reassignAttempts();
  const completions = await reassignCompletions();
  const submissions = await reassignSubmissions();
  const notifications = await fixNotifications();

  console.error(
    JSON.stringify(
      {
        summary: {
          mode: APPLY ? "apply" : "dry-run",
          attempts,
          completions,
          submissions,
          notifications,
        },
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
