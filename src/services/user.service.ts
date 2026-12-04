import { Prisma, Role } from "../generated/prisma";
import { prisma } from "../config/prisma";
import { userPublicSelect, userRepository } from "../repositories/user.repository";
import type { AuthUser } from "../types";
import { ApiError } from "../utils/api-error";
import { serializePublicUser } from "../utils/avatar-url";
import { hashPassword } from "../utils/password";
import { canCreateRole, canDeleteRole, canEditRole } from "../utils/roles";
import { isUuid, normalizeUuid } from "../validators/common";
import type { CreateUserInput, UpdateUserInput } from "../validators/user.validators";

function uniqueAccountConflict(error: Prisma.PrismaClientKnownRequestError): never {
  const target = error.meta?.target;
  const fields = Array.isArray(target) ? target.map(String) : typeof target === "string" ? [target] : [];
  const joined = fields.join(" ").toLowerCase();
  if (joined.includes("team") || (joined.includes("name") && !joined.includes("email"))) {
    throw ApiError.conflict("A team with that name already exists.");
  }
  throw ApiError.conflict("An account with this email already exists.");
}

async function linkTeamLead(userId: string, teamName: string) {
  try {
    const existing = await prisma.team.findUnique({ where: { name: teamName } });
    const owned = await prisma.team.findUnique({ where: { teamLeadId: userId } });
    if (existing?.teamLeadId && existing.teamLeadId !== userId) {
      throw ApiError.conflict("A team with that name already exists.");
    }
    if (existing && owned && existing.id !== owned.id) {
      await prisma.team.update({ where: { id: owned.id }, data: { teamLeadId: null } });
      await prisma.team.update({ where: { id: existing.id }, data: { teamLeadId: userId, isActive: true } });
      return existing.name;
    }
    if (existing) {
      await prisma.team.update({ where: { id: existing.id }, data: { teamLeadId: userId, isActive: true } });
      return existing.name;
    }
    if (owned) {
      const renamed = await prisma.team.update({ where: { id: owned.id }, data: { name: teamName } });
      return renamed.name;
    }
    const created = await prisma.team.create({ data: { name: teamName, teamLeadId: userId } });
    return created.name;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      uniqueAccountConflict(error);
    }
    throw error;
  }
}

export const userService = {
  async createAccount(actor: AuthUser, input: CreateUserInput) {
    if (!canCreateRole(actor.role, input.role)) {
      throw ApiError.forbidden("You don't have permission to create this account.");
    }

    const existing = await userRepository.findByEmail(input.email);
    if (existing) {
      throw ApiError.conflict("An account with this email already exists.");
    }

    const passwordHash = await hashPassword(input.password);
    const teamName = input.role === Role.TEAM_LEAD ? input.teamName?.trim() ?? "" : "";
    if (input.role === Role.TEAM_LEAD && !teamName) {
      throw ApiError.badRequest("A team name is required for a Team Lead.");
    }
    if (input.role === Role.SALES_EXECUTIVE) {
      if (!input.managedByTeamLeadId) {
        throw ApiError.badRequest("Choose the Team Lead who manages this Sales Executive.");
      }
      const lead = await prisma.user.findUnique({ where: { id: input.managedByTeamLeadId } });
      if (!lead || lead.role !== Role.TEAM_LEAD || !lead.isActive) {
        throw ApiError.badRequest("Choose an active Team Lead.");
      }
    }

    try {
      const created = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            name: input.name,
            email: input.email.toLowerCase(),
            passwordHash,
            role: input.role,
            canHandOver: input.role === Role.ADMIN,
            managedByTeamLeadId: input.role === Role.SALES_EXECUTIVE ? input.managedByTeamLeadId : null,
          },
          select: userPublicSelect,
        });
        if (user.role === Role.TEAM_LEAD) {
          const existing = await tx.team.findUnique({ where: { name: teamName } });
          if (existing?.teamLeadId && existing.teamLeadId !== user.id) {
            throw ApiError.conflict("A team with that name already exists.");
          }
          if (existing) {
            await tx.team.update({ where: { id: existing.id }, data: { teamLeadId: user.id, isActive: true } });
          } else {
            await tx.team.create({ data: { name: teamName, teamLeadId: user.id } });
          }
        }
        return user;
      });
      const saved = await serializePublicUser(created);
      return teamName ? { ...saved, teamName } : saved;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        uniqueAccountConflict(error);
      }
      throw error;
    }
  },

  async deleteAccount(actor: AuthUser, userId: string) {
    if (!isUuid(userId)) {
      throw ApiError.notFound("User not found.");
    }
    if (actor.id === userId) {
      throw ApiError.forbidden("You cannot delete your own account.");
    }

    const target = await userRepository.findById(userId);
    if (!target) {
      throw ApiError.notFound("User not found.");
    }
    if (!canDeleteRole(actor.role, target.role)) {
      throw ApiError.forbidden("You don't have permission to delete this account.");
    }
    if (target.role === Role.SUPER_ADMIN) {
      const remaining = await userRepository.countByRole(Role.SUPER_ADMIN);
      if (remaining <= 1) {
        throw ApiError.conflict("Cannot delete the last Super Admin account.");
      }
    }

    const blockers = await userRepository.deletionBlockers(userId);
    if (blockers.createdPrograms > 0) {
      throw ApiError.conflict("This user created programs and cannot be deleted.");
    }
    if (blockers.announcements > 0) {
      throw ApiError.conflict("This user posted announcements and cannot be deleted.");
    }
    if (blockers.issuedCertificates > 0) {
      throw ApiError.conflict("This user issued certificates and cannot be deleted.");
    }
    if (blockers.markedAttendances > 0) {
      throw ApiError.conflict("This user marked attendance records and cannot be deleted.");
    }
    if (blockers.assignedRequirements > 0) {
      throw ApiError.conflict("This user assigned individual requirements and cannot be deleted.");
    }

    try {
      await userRepository.deleteOwnedRecords(userId);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw ApiError.notFound("User not found.");
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
        throw ApiError.conflict("This user has records that must be preserved and cannot be deleted.");
      }
      throw error;
    }

    return { deleted: true };
  },

  async updateAccount(actor: AuthUser, userIdRaw: string, input: UpdateUserInput) {
    const userId = normalizeUuid(userIdRaw);
    if (!userId) {
      throw ApiError.notFound("User not found.");
    }

    const target = await userRepository.findById(userId);
    if (!target) {
      throw ApiError.notFound("User not found.");
    }
    if (!canEditRole(actor.role, target.role)) {
      throw ApiError.forbidden("You don't have permission to edit this account.");
    }

    const normalizedEmail = input.email.trim().toLowerCase();
    if (normalizedEmail !== target.email.toLowerCase()) {
      const existing = await userRepository.findByEmail(normalizedEmail);
      if (existing && existing.id !== userId) {
        throw ApiError.conflict("An account with this email already exists.");
      }
    }

    const password = input.password?.trim();
    const passwordHash = password ? await hashPassword(password) : undefined;
    const superAdmin = actor.role === Role.SUPER_ADMIN;
    const canSetActive =
      superAdmin ||
      (actor.role === Role.ADMIN && (target.role === Role.TRAINER || target.role === Role.TRAINEE));

    const teamName = target.role === Role.TEAM_LEAD ? input.teamName?.trim() ?? "" : "";
    if (target.role === Role.TEAM_LEAD && !teamName) {
      throw ApiError.badRequest("A team name is required for a Team Lead.");
    }

    try {
      const saved = await serializePublicUser(
        await userRepository.updateAccount(userId, {
          name: input.name.trim(),
          email: normalizedEmail,
          passwordHash,
          isActive: canSetActive && input.isActive !== undefined ? input.isActive : undefined,
          canHandOver: superAdmin && target.role === Role.ADMIN ? input.canHandOver : undefined,
        }),
      );
      if (canSetActive && input.isActive === false) {
        await prisma.session.deleteMany({ where: { userId } });
      }
      if (target.role === Role.TEAM_LEAD) {
        const linked = await linkTeamLead(userId, teamName);
        return { ...saved, teamName: linked };
      }
      return saved;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        uniqueAccountConflict(error);
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw ApiError.notFound("User not found.");
      }
      throw error;
    }
  },
};
