import { prisma } from "../config/prisma";
import { enrollmentRepository } from "../repositories/enrollment.repository";
import { programRepository } from "../repositories/program.repository";
import { userRepository } from "../repositories/user.repository";
import { serializePublicUsers } from "../utils/avatar-url";

export const adminService = {
  async listUsers() {
    const [users, teams] = await Promise.all([
      serializePublicUsers(await userRepository.listPublic()),
      prisma.team.findMany({
        where: { teamLeadId: { not: null } },
        select: { name: true, teamLeadId: true },
      }),
    ]);
    const teamName = new Map(teams.map((team) => [team.teamLeadId, team.name]));
    return users.map((user) => ({ ...user, teamName: teamName.get(user.id) ?? null }));
  },
};

export const trainerService = {
  listPrograms(userId: string) {
    return programRepository.findByTrainerUserId(userId);
  },
};

export const traineeService = {
  listEnrollments(userId: string) {
    return enrollmentRepository.findByUser(userId);
  },
};
