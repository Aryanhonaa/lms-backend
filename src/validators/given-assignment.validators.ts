import { z } from "zod";

const attachmentSchema = z.object({
  label: z.string().trim().min(1).max(120),
  url: z.string().trim().url().max(500),
});

const targetSchema = z.object({
  type: z.enum(["BATCH", "TRAINEES", "SALES_EXECUTIVES"]),
  traineeIds: z.array(z.string().uuid()).max(200).optional(),
  includeFuture: z.boolean().optional(),
  /** When true with SALES_EXECUTIVES, assign every Sales Executive linked to this trainer. */
  all: z.boolean().optional(),
});

export const createGivenAssignmentSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    instructions: z.string().trim().max(20000).optional().default(""),
    batchId: z.string().uuid().nullable().optional(),
    programId: z.string().uuid().nullable().optional(),
    dueAt: z.string().datetime().nullable().optional(),
    maxMarks: z.number().int().min(1).max(1000).nullable().optional(),
    allowLate: z.boolean().optional().default(true),
    includeFuture: z.boolean().optional().default(false),
    submissionType: z.enum(["TEXT", "FILE", "LINK", "ANY"]).optional().default("TEXT"),
    attachments: z.array(attachmentSchema).max(8).optional().default([]),
    status: z.enum(["DRAFT", "PUBLISHED"]).optional().default("DRAFT"),
    target: targetSchema,
  })
  .superRefine((value, ctx) => {
    if (value.target.type !== "SALES_EXECUTIVES" && !value.batchId) {
      ctx.addIssue({ code: "custom", path: ["batchId"], message: "Choose a batch." });
    }
  });

export const updateGivenAssignmentSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  instructions: z.string().trim().max(20000).optional(),
  programId: z.string().uuid().nullable().optional(),
  dueAt: z.string().datetime().nullable().optional(),
  maxMarks: z.number().int().min(1).max(1000).nullable().optional(),
  allowLate: z.boolean().optional(),
  includeFuture: z.boolean().optional(),
  submissionType: z.enum(["TEXT", "FILE", "LINK", "ANY"]).optional(),
  attachments: z.array(attachmentSchema).max(8).optional(),
  status: z.enum(["DRAFT", "PUBLISHED", "CLOSED"]).optional(),
  target: targetSchema.optional(),
  addTraineeIds: z.array(z.string().uuid()).max(200).optional(),
});

export const gradeGivenSubmissionSchema = z.object({
  action: z.enum(["GRADE", "RETURN"]),
  marks: z.number().int().min(0).max(1000).nullable().optional(),
  feedback: z.string().trim().max(8000).optional().default(""),
});

const givenFileRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(800)
  .refine(
    (value) => /^https?:\/\//i.test(value) || value.startsWith("storage:"),
    "File must be an uploaded document or an https link",
  );

export const submitGivenAssignmentSchema = z.object({
  text: z.string().trim().max(20000).optional().default(""),
  fileUrls: z.array(givenFileRefSchema).max(5).optional().default([]),
  linkUrl: z.string().trim().max(500).optional().default(""),
});

export type CreateGivenAssignmentInput = z.infer<typeof createGivenAssignmentSchema>;
export type UpdateGivenAssignmentInput = z.infer<typeof updateGivenAssignmentSchema>;
export type GradeGivenSubmissionInput = z.infer<typeof gradeGivenSubmissionSchema>;
export type SubmitGivenAssignmentInput = z.infer<typeof submitGivenAssignmentSchema>;
