import { z } from "zod";

export const createUserSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().toLowerCase().pipe(z.email()),
    role: z.enum(["SUPER_ADMIN", "ADMIN", "TRAINER", "TRAINEE", "TEAM_LEAD", "SALES_EXECUTIVE"]),
    password: z.string().min(8).max(128),
    teamName: z.string().trim().max(80).optional(),
    managedByTeamLeadId: z.string().uuid().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.role === "TEAM_LEAD" && !value.teamName?.trim()) {
      ctx.addIssue({ code: "custom", path: ["teamName"], message: "Team name is required." });
    }
  });

export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateUserSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.union([z.string().min(8).max(128), z.literal("")]).optional(),
  isActive: z.boolean().optional(),
  canHandOver: z.boolean().optional(),
  teamName: z.string().trim().min(1).max(80).optional(),
});

export type UpdateUserInput = z.infer<typeof updateUserSchema>;
