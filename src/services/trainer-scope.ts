import { prisma } from "../config/prisma";
import { programService } from "./program.service";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import { ACTIVE_STATUS_FILTER } from "../utils/enrollment-status";
import { isUuid } from "../validators/common";

function optionalId(value: unknown, label: string): string | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  if (!isUuid(value)) {
    throw ApiError.badRequest(`Invalid ${label}`);
  }
  return value;
}

/** Sales Executives enrolled directly on courses this trainer is assigned to. */
export async function listAssignedDirectEnrollmentIds(trainerId: string, programIds?: string[]) {
  const owned = await programService.listProgramIdsForTrainer(trainerId);
  const scoped =
    programIds && programIds.length > 0 ? owned.filter((id) => programIds.includes(id)) : owned;
  const [courseRows, linkedRows] = await Promise.all([
    scoped.length === 0
      ? Promise.resolve([] as Array<{ id: string }>)
      : prisma.enrollment.findMany({
          where: {
            batchId: null,
            status: ACTIVE_STATUS_FILTER,
            programId: { in: scoped },
          },
          select: { id: true },
        }),
    prisma.directEnrollmentTrainer.findMany({
      where: {
        trainerId,
        enrollment: {
          batchId: null,
          status: ACTIVE_STATUS_FILTER,
          ...(programIds && programIds.length > 0 ? { programId: { in: programIds } } : {}),
        },
      },
      select: { enrollmentId: true },
    }),
  ]);
  return [...new Set([...courseRows.map((row) => row.id), ...linkedRows.map((row) => row.enrollmentId)])];
}

export async function resolveTrainerWorkScope(
  user: AuthUser,
  programIdRaw?: unknown,
  batchIdRaw?: unknown,
): Promise<{ programIds: string[]; programId?: string; batchId?: string; directEnrollmentIds: string[] }> {
  const ownedProgramIds = await programService.listProgramIdsForTrainer(user.id);
  const directRows = await prisma.enrollment.findMany({
    where: {
      batchId: null,
      status: ACTIVE_STATUS_FILTER,
      OR: [
        ...(ownedProgramIds.length > 0 ? [{ programId: { in: ownedProgramIds } }] : []),
        { directTrainers: { some: { trainerId: user.id } } },
      ],
    },
    select: { id: true, programId: true },
  });
  const directProgramIds = directRows.map((row) => row.programId);
  const programIds = [...new Set([...ownedProgramIds, ...directProgramIds])];
  const programId = optionalId(programIdRaw, "programId");
  const batchId = optionalId(batchIdRaw, "batchId");

  if (programId && !programIds.includes(programId)) {
    throw ApiError.forbidden();
  }

  const scopedProgramIds = programId ? [programId] : programIds;
  const directEnrollmentIds = directRows
    .filter((row) => scopedProgramIds.includes(row.programId))
    .map((row) => row.id);

  if (!batchId) {
    return { programIds: scopedProgramIds, programId, directEnrollmentIds };
  }

  const batch = await prisma.programBatch.findUnique({
    where: { id: batchId },
    select: { id: true, programId: true },
  });
  if (!batch || !programIds.includes(batch.programId)) {
    throw ApiError.forbidden();
  }
  if (programId && batch.programId !== programId) {
    throw ApiError.badRequest("Batch does not belong to that course");
  }

  return {
    programIds: [batch.programId],
    programId: batch.programId,
    batchId: batch.id,
    directEnrollmentIds: directRows.filter((row) => row.programId === batch.programId).map((row) => row.id),
  };
}
