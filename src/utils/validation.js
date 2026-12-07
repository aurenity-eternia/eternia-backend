const { z } = require("zod");

const usernameSchema = z
  .string()
  .trim()
  .min(3, "Username must be at least 3 characters.")
  .max(50, "Username must be at most 50 characters.");

const passwordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters.")
  .max(128, "Password must be at most 128 characters.");

const recoveryAnswerSchema = z.object({
  questionId: z.coerce.number().int().min(1).max(10),
  answer: z.string().trim().min(1, "Answer is required.").max(255),
});

const signupSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  method: z.enum(["INDIVIDUAL", "CODE", "QR"]).optional().default("INDIVIDUAL"),
  credential: z.string().trim().optional(),
});

const loginSchema = z.object({
  username: usernameSchema,
  password: z.string().min(1, "Password is required."),
});

const recoverySetupSchema = z.object({
  profileId: z.string().uuid("Invalid profile ID."),
  answers: z
    .array(recoveryAnswerSchema)
    .length(3, "You must select and answer exactly 3 recovery questions.")
    .refine(
      (items) => new Set(items.map((i) => i.questionId)).size === 3,
      "All 3 recovery questions must be unique."
    ),
});

const recoveryResetSchema = z.object({
  username: usernameSchema,
  newPassword: passwordSchema,
  answers: z
    .array(recoveryAnswerSchema)
    .length(3, "Please answer all 3 recovery questions."),
});

module.exports = {
  usernameSchema,
  passwordSchema,
  signupSchema,
  loginSchema,
  recoverySetupSchema,
  recoveryResetSchema,
};