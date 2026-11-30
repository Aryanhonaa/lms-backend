import { z } from "zod";

const text = z.string().trim().max(2000, "Must be 2000 characters or fewer");

export const saveSwotSchema = z
  .object({
    batchId: z.string().uuid("Choose a batch"),
    strengths: text.optional().default(""),
    weaknesses: text.optional().default(""),
    opportunities: text.optional().default(""),
    threats: text.optional().default(""),
    notes: text.optional().default(""),
    sharedWithTrainee: z.boolean().optional().default(false),
  })
  .superRefine((value, ctx) => {
    const filled = [value.strengths, value.weaknesses, value.opportunities, value.threats].some(
      (field) => field.trim().length > 0,
    );
    if (!filled) {
      ctx.addIssue({
        code: "custom",
        path: ["strengths"],
        message: "Fill in at least one of Strengths, Weaknesses, Opportunities, or Threats.",
      });
    }
  });

export type SaveSwotInput = z.infer<typeof saveSwotSchema>;
