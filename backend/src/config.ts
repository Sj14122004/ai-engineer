import { z } from "zod";

const intFromEnv = (fallback: number) =>
  z.coerce.number().int().positive().default(fallback);

const boolFromEnv = (fallback: boolean) =>
  z
    .enum(["true", "false"])
    .default(fallback ? "true" : "false")
    .transform((v) => v === "true");

const envSchema = z.object({
  PORT: intFromEnv(3000),
  LOG_LEVEL: z.string().default("info"),
  LOG_PRETTY: boolFromEnv(false),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  // true for hosted databases such as Supabase (encrypted connection).
  DATABASE_SSL: boolFromEnv(false),

  // 32 random bytes, base64-encoded. Generate with: npm run gen:key
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .refine(
      (v) => Buffer.from(v, "base64").length === 32,
      "TOKEN_ENCRYPTION_KEY must be 32 bytes encoded as base64",
    ),

  LINKEDIN_CLIENT_ID: z.string().min(1, "LINKEDIN_CLIENT_ID is required"),
  LINKEDIN_CLIENT_SECRET: z.string().min(1, "LINKEDIN_CLIENT_SECRET is required"),
  LINKEDIN_REDIRECT_URI: z.url("LINKEDIN_REDIRECT_URI must be a full URL"),
  LINKEDIN_SCOPES: z.string().default("openid profile w_member_social"),
  // LinkedIn retires API versions about a year after release; keep this recent.
  LINKEDIN_API_VERSION: z.string().regex(/^\d{6}$/).default("202606"),
  LINKEDIN_REQUEST_TIMEOUT_MS: intFromEnv(15_000),

  // Run the publishing worker inside the web server process.
  // Set to false when running `npm run worker` as a separate process.
  WORKER_ENABLED: boolFromEnv(true),
  WORKER_POLL_INTERVAL_MS: intFromEnv(5_000),
  MAX_ATTEMPTS: intFromEnv(5),
  RETRY_BASE_DELAY_MS: intFromEnv(60_000),
  RETRY_MAX_DELAY_MS: intFromEnv(3_600_000),
  // A post left in "processing" longer than this is treated as interrupted.
  PROCESSING_TIMEOUT_MS: intFromEnv(600_000),

  // Optional. Turns on "Write with AI". Without it the button explains how to set it up.
  ANTHROPIC_API_KEY: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  return result.data;
}
