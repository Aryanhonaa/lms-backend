import { CourseOutcome, HandoverAuditAction, HandoverStatus, Role } from "../generated/prisma";
import { prisma } from "../config/prisma";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import { isExitedEnrollment } from "../utils/enrollment-status";
import { mayHandOver } from "../utils/roles";

async function actorRecord(user: AuthUser) {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { id: true, role: true, canHandOver: true },
  });
  if (!row || !mayHandOver(row)) {
    throw ApiError.forbidden("You don't have permission to hand trainees over.");
  }
  return row;
}

async function requireTeamLead(teamLeadId: string) {
  const lead = await prisma.user.findUnique({
    where: { id: teamLeadId },
    select: { id: true, name: true, email: true, role: true, isActive: true },
  });
  if (!lead || lead.role !== Role.TEAM_LEAD || !lead.isActive) {
    throw ApiError.badRequest("Choose an active Team Lead.");
  }
  return lead;
}

export async function handoverEligibility(traineeId: string, batchId: string) {
  const batch = await prisma.programBatch.findUnique({
    where: { id: batchId },
    select: {
      id: true,
      name: true,
      actualCompletionDate: true,
      linkedBatches: { select: { id: true } },
    },
  });
  if (!batch) {
    throw ApiError.notFound("Batch not found");
  }
  const memberIds = [batch.id, ...batch.linkedBatches.map((row) => row.id)];
  const enrollments = await prisma.enrollment.findMany({
    where: { userId: traineeId, batchId: { in: memberIds } },
    select: { id: true, batchId: true, status: true, courseOutcome: true, handedOverAt: true, overallProgress: true },
  });
  const active = enrollments.filter((row) => !isExitedEnrollment(row.status));
  if (active.length === 0) {
    return { eligible: false, reason: "This trainee is not enrolled in the batch.", batch, enrollments };
  }
  const coursesComplete = memberIds.every((id) =>
    active.some((row) => row.batchId === id && row.courseOutcome === CourseOutcome.PASSED),
  );
  const batchComplete = Boolean(batch.actualCompletionDate);
  const alreadyHandedInTracker = active.some((row) => row.handedOverAt);
  const eligible = coursesComplete || batchComplete || alreadyHandedInTracker;
  const reason = eligible
    ? coursesComplete
      ? "Completed every assigned course."
      : batchComplete
        ? "Batch is marked completed."
        : "Already handed over in the batch tracker."
    : "Training is not complete for every assigned course.";
  return { eligible, reason, batch, enrollments };
}

async function writeAudit(input: {
  action: HandoverAuditAction;
  actorId: string;
  traineeId: string;
  batchId: string;
  teamLeadId?: string | null;
  previousTeamLeadId?: string | null;
  notes?: string;
  reason?: string;
}) {
  await prisma.handoverAuditLog.create({
    data: {
      action: input.action,
      actorId: input.actorId,
      traineeId: input.traineeId,
      batchId: input.batchId,
      teamLeadId: input.teamLeadId ?? null,
      previousTeamLeadId: input.previousTeamLeadId ?? null,
      notes: input.notes ?? "",
      reason: input.reason ?? "",
    },
  });
}

async function notifyTeamLead(teamLeadId: string, traineeName: string, batchName: string, traineeId: string) {
  await prisma.userNotice.create({
    data: {
      userId: teamLeadId,
      title: `New trainee handed over: ${traineeName} from ${batchName}`,
      body: `${traineeName} is now on your team.`,
      href: `/team-lead/trainees/${traineeId}`,
      batchName,
      programTitle: traineeName,
    },
  });
}

export const handoverService = {
  async listTeamLeads() {
    const leads = await prisma.user.findMany({
      where: { role: Role.TEAM_LEAD, isActive: true },
      select: { id: true, name: true, email: true },
      orderBy: { name: "asc" },
    });
    const teams = await prisma.team.findMany({
      where: { isActive: true, teamLeadId: { in: leads.map((row) => row.id) } },
      select: { id: true, teamLeadId: true, name: true },
    });
    const teamByLead = new Map(teams.map((row) => [row.teamLeadId, row]));
    const counts = await prisma.traineeHandover.groupBy({
      by: ["teamLeadId"],
      where: { status: HandoverStatus.ACTIVE, teamLeadId: { in: leads.map((row) => row.id) } },
      _count: { _all: true },
    });
    const byLead = new Map(counts.map((row) => [row.teamLeadId, row._count._all]));
    return {
      teamLeads: leads.map((row) => ({
        ...row,
        teamId: teamByLead.get(row.id)?.id ?? null,
        teamName: teamByLead.get(row.id)?.name ?? null,
        traineeCount: byLead.get(row.id) ?? 0,
      })),
    };
  },

  async deliverWithTeam(
    actor: AuthUser,
    input: { traineeIds: string[]; batchId: string; teamLeadId: string; overrideReason?: string },
  ) {
    const lead = await prisma.user.findUnique({
      where: { id: input.teamLeadId },
      select: { id: true, role: true, isActive: true },
    });
    if (!lead || lead.role !== Role.TEAM_LEAD || !lead.isActive) {
      return { delivered: 0 };
    }
    const batch = await prisma.programBatch.findUnique({
      where: { id: input.batchId },
      select: { id: true, name: true },
    });
    if (!batch) {
      return { delivered: 0 };
    }
    const trainees = await prisma.user.findMany({
      where: { id: { in: input.traineeIds }, role: Role.TRAINEE },
      select: { id: true, name: true },
    });
    let delivered = 0;
    for (const trainee of trainees) {
      const existing = await prisma.traineeHandover.findFirst({
        where: { traineeId: trainee.id, batchId: batch.id, status: HandoverStatus.ACTIVE },
      });
      if (existing) {
        continue;
      }
      await prisma.traineeHandover.create({
        data: {
          traineeId: trainee.id,
          batchId: batch.id,
          teamLeadId: lead.id,
          handedOverById: actor.id,
            notes: "Handed over with the sales team.",
            overrideReason: input.overrideReason?.trim() ?? "",
          },
        });
      await writeAudit({
        action: HandoverAuditAction.HANDOVER,
        actorId: actor.id,
        traineeId: trainee.id,
        batchId: batch.id,
        teamLeadId: lead.id,
        notes: "Handed over with the sales team.",
        reason: input.overrideReason?.trim() ?? "",
      });
      await notifyTeamLead(lead.id, trainee.name, batch.name, trainee.id);
      delivered += 1;
    }
    return { delivered };
  },

  async history(traineeId: string) {
    const rows = await prisma.traineeHandover.findMany({
      where: { traineeId },
      include: {
        teamLead: { select: { id: true, name: true, email: true } },
        handedOverBy: { select: { id: true, name: true } },
        revokedBy: { select: { id: true, name: true } },
        batch: { select: { id: true, name: true, code: true } },
      },
      orderBy: { handedOverAt: "desc" },
    });
    return { handovers: rows };
  },

  async handOver(
    actor: AuthUser,
    input: { traineeIds: string[]; batchId: string; teamLeadId: string; notes?: string; overrideReason?: string },
  ) {
    const record = await actorRecord(actor);
    const lead = await requireTeamLead(input.teamLeadId);
    const notes = input.notes?.trim() ?? "";
    const overrideReason = input.overrideReason?.trim() ?? "";
    const created = [];
    const skipped: Array<{ traineeId: string; reason: string }> = [];

    for (const traineeId of [...new Set(input.traineeIds)]) {
      const trainee = await prisma.user.findUnique({
        where: { id: traineeId },
        select: { id: true, name: true, role: true },
      });
      if (!trainee || trainee.role !== Role.TRAINEE) {
        skipped.push({ traineeId, reason: "Not a trainee." });
        continue;
      }
      const check = await handoverEligibility(traineeId, input.batchId);
      if (!check.eligible) {
        if (record.role !== Role.SUPER_ADMIN || overrideReason.length < 8) {
          skipped.push({ traineeId, reason: check.reason });
          continue;
        }
      }
      const existing = await prisma.traineeHandover.findFirst({
        where: { traineeId, batchId: input.batchId, status: HandoverStatus.ACTIVE },
      });
      if (existing) {
        if (existing.teamLeadId === lead.id) {
          skipped.push({ traineeId, reason: "Already handed to this Team Lead." });
          continue;
        }
        if (record.role !== Role.SUPER_ADMIN) {
          skipped.push({ traineeId, reason: "Only a Super Admin can reassign a Team Lead." });
          continue;
        }
        await prisma.traineeHandover.update({
          where: { id: existing.id },
          data: { status: HandoverStatus.REVOKED, revokedAt: new Date(), revokedById: actor.id },
        });
        const row = await prisma.traineeHandover.create({
          data: {
            traineeId,
            batchId: input.batchId,
            teamLeadId: lead.id,
            handedOverById: actor.id,
            notes,
            overrideReason: check.eligible ? "" : overrideReason,
          },
        });
        await writeAudit({
          action: HandoverAuditAction.REASSIGN,
          actorId: actor.id,
          traineeId,
          batchId: input.batchId,
          teamLeadId: lead.id,
          previousTeamLeadId: existing.teamLeadId,
          notes,
          reason: overrideReason,
        });
        await notifyTeamLead(lead.id, trainee.name, check.batch.name, traineeId);
        created.push(row);
        continue;
      }
      const before = await prisma.enrollment.findMany({
        where: { userId: traineeId, batchId: input.batchId },
        select: { id: true, overallProgress: true, courseOutcome: true, updatedAt: true },
      });
      const row = await prisma.traineeHandover.create({
        data: {
          traineeId,
          batchId: input.batchId,
          teamLeadId: lead.id,
          handedOverById: actor.id,
          notes,
          overrideReason: check.eligible ? "" : overrideReason,
        },
      });
      const after = await prisma.enrollment.findMany({
        where: { id: { in: before.map((item) => item.id) } },
        select: { id: true, overallProgress: true, courseOutcome: true, updatedAt: true },
      });
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await prisma.traineeHandover.delete({ where: { id: row.id } });
        throw ApiError.conflict("Handover tried to change enrollment data and was stopped.");
      }
      await writeAudit({
        action: HandoverAuditAction.HANDOVER,
        actorId: actor.id,
        traineeId,
        batchId: input.batchId,
        teamLeadId: lead.id,
        notes,
        reason: check.eligible ? "" : overrideReason,
      });
      await notifyTeamLead(lead.id, trainee.name, check.batch.name, traineeId);
      const team = await prisma.team.findFirst({
        where: { teamLeadId: lead.id, isActive: true },
        select: { id: true },
      });
      if (team) {
        await prisma.enrollment.updateMany({
          where: { userId: traineeId, batchId: input.batchId, handedOverAt: { not: null } },
          data: { teamId: team.id },
        });
      }
      created.push(row);
    }

    if (created.length === 0) {
      throw ApiError.badRequest(skipped[0]?.reason ?? "No trainees could be handed over.");
    }
    return { handedOver: created.length, skipped };
  },

  async reassign(actor: AuthUser, handoverId: string, teamLeadId: string, notes?: string) {
    if (actor.role !== Role.SUPER_ADMIN) {
      throw ApiError.forbidden("Only a Super Admin can reassign a Team Lead.");
    }
    const current = await prisma.traineeHandover.findUnique({ where: { id: handoverId } });
    if (!current || current.status !== HandoverStatus.ACTIVE) {
      throw ApiError.notFound("Active handover not found.");
    }
    return this.handOver(actor, {
      traineeIds: [current.traineeId],
      batchId: current.batchId,
      teamLeadId,
      notes,
    });
  },

  async revokeAccessForBatch(actor: AuthUser, traineeId: string, batchId: string) {
    const active = await prisma.traineeHandover.findMany({
      where: { traineeId, batchId, status: HandoverStatus.ACTIVE },
    });
    for (const current of active) {
      await prisma.traineeHandover.update({
        where: { id: current.id },
        data: { status: HandoverStatus.REVOKED, revokedAt: new Date(), revokedById: actor.id },
      });
      await writeAudit({
        action: HandoverAuditAction.REVOKE,
        actorId: actor.id,
        traineeId,
        batchId,
        previousTeamLeadId: current.teamLeadId,
        reason: "Handover undone",
      });
    }
    return { revoked: active.length };
  },

  async revoke(actor: AuthUser, handoverId: string, reason?: string) {
    if (actor.role !== Role.SUPER_ADMIN) {
      throw ApiError.forbidden("Only a Super Admin can revoke a handover.");
    }
    const current = await prisma.traineeHandover.findUnique({
      where: { id: handoverId },
      include: { trainee: { select: { name: true } }, batch: { select: { name: true } } },
    });
    if (!current || current.status !== HandoverStatus.ACTIVE) {
      throw ApiError.notFound("Active handover not found.");
    }
    const row = await prisma.traineeHandover.update({
      where: { id: current.id },
      data: { status: HandoverStatus.REVOKED, revokedAt: new Date(), revokedById: actor.id },
    });
    await writeAudit({
      action: HandoverAuditAction.REVOKE,
      actorId: actor.id,
      traineeId: current.traineeId,
      batchId: current.batchId,
      previousTeamLeadId: current.teamLeadId,
      reason: reason?.trim() ?? "",
    });
    await prisma.userNotice.create({
      data: {
        userId: current.teamLeadId,
        title: `Handover revoked: ${current.trainee.name}`,
        body: `${current.trainee.name} from ${current.batch.name} is no longer on your team.`,
        href: "/team-lead/trainees",
        batchName: current.batch.name,
      },
    });
    return { handover: row };
  },
};
