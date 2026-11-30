import { z } from "zod";

const decimalString = z
  .union([z.number(), z.string()])
  .transform((value, ctx) => {
    const n = typeof value === "number" ? value : Number(String(value).trim());
    if (!Number.isFinite(n)) {
      ctx.addIssue({ code: "custom", message: "Enter a valid number." });
      return z.NEVER;
    }
    return n;
  });

export const createAuditSchema = z
  .object({
    traineeId: z.string().uuid("Pick a trainee."),
    batchId: z.string().uuid("Pick a batch."),
    auditType: z.enum(["CALL", "CHAT"], { error: "Choose Call or Chat." }),
    auditDate: z.string().min(1, "Pick the audit date.").optional(),
    callDurationSeconds: z
      .union([z.number(), z.string()])
      .optional()
      .nullable()
      .transform((value, ctx) => {
        if (value === undefined || value === null || value === "") {
          return null;
        }
        const n = typeof value === "number" ? value : Number(String(value).trim());
        if (!Number.isInteger(n) || n <= 0) {
          ctx.addIssue({ code: "custom", message: "Call duration must be greater than 0 seconds." });
          return z.NEVER;
        }
        return n;
      }),
    score: decimalString,
    maxScore: decimalString.optional().default(100),
    feedback: z
      .string()
      .trim()
      .min(1, "Feedback is required.")
      .max(5000, "Feedback must be 5000 characters or fewer."),
  })
  .superRefine((value, ctx) => {
    if (value.score < 0) {
      ctx.addIssue({ code: "custom", path: ["score"], message: "Score cannot be negative." });
    }
    if (value.maxScore <= 0) {
      ctx.addIssue({ code: "custom", path: ["maxScore"], message: "Max score must be greater than 0." });
    }
    if (value.score > value.maxScore) {
      ctx.addIssue({ code: "custom", path: ["score"], message: "Score cannot be higher than the max score." });
    }
    if (value.auditType === "CALL" && (value.callDurationSeconds == null || value.callDurationSeconds <= 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["callDurationSeconds"],
        message: "Call duration is required for Call audits.",
      });
    }
    if (value.auditType === "CHAT" && value.callDurationSeconds != null) {
      ctx.addIssue({
        code: "custom",
        path: ["callDurationSeconds"],
        message: "Chat audits cannot include call duration.",
      });
    }
  });

export const updateAuditSchema = z
  .object({
    auditDate: z.string().min(1, "Pick the audit date.").optional(),
    callDurationSeconds: z
      .union([z.number(), z.string()])
      .optional()
      .nullable()
      .transform((value, ctx) => {
        if (value === undefined) {
          return undefined;
        }
        if (value === null || value === "") {
          return null;
        }
        const n = typeof value === "number" ? value : Number(String(value).trim());
        if (!Number.isInteger(n) || n <= 0) {
          ctx.addIssue({ code: "custom", message: "Call duration must be greater than 0 seconds." });
          return z.NEVER;
        }
        return n;
      }),
    score: decimalString.optional(),
    maxScore: decimalString.optional(),
    feedback: z
      .string()
      .trim()
      .min(1, "Feedback is required.")
      .max(5000, "Feedback must be 5000 characters or fewer.")
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.score !== undefined && value.score < 0) {
      ctx.addIssue({ code: "custom", path: ["score"], message: "Score cannot be negative." });
    }
    if (value.maxScore !== undefined && value.maxScore <= 0) {
      ctx.addIssue({ code: "custom", path: ["maxScore"], message: "Max score must be greater than 0." });
    }
    if (value.score !== undefined && value.maxScore !== undefined && value.score > value.maxScore) {
      ctx.addIssue({ code: "custom", path: ["score"], message: "Score cannot be higher than the max score." });
    }
  });

export const listAuditsQuerySchema = z.object({
  batchId: z.string().uuid().optional(),
  traineeId: z.string().uuid().optional(),
  type: z.enum(["CALL", "CHAT"]).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export type CreateAuditInput = z.infer<typeof createAuditSchema>;
export type UpdateAuditInput = z.infer<typeof updateAuditSchema>;
export type ListAuditsQuery = z.infer<typeof listAuditsQuerySchema>;
