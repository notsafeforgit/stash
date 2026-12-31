import { z } from "zod";
import { accountUUIDSchema as uuid } from "./account-review-api";
import {
  createArchiveRequest,
  ingestAdminEndpoint,
  NativeArchiveError,
} from "./client";
import { runStateSchema } from "./activity-schema";

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = integer.positive();
const timestamp = z.string().datetime({ offset: true });
const errorCode = z
  .string()
  .max(128)
  .regex(/^[a-z0-9_.-]*$/);
const scopeSchema = z
  .string()
  .min(3)
  .max(256)
  .regex(/^(service|host|mirror):[a-z0-9._-]+$/);

export const sourceRunReviewActionSchema = z.enum(["retry", "cancel"]);
export type SourceRunReviewAction = z.infer<typeof sourceRunReviewActionSchema>;

export const sourceRunReviewInputSchema = z
  .strictObject({
    expected_revision: positive,
    action: sourceRunReviewActionSchema,
    credentials_repaired: z.boolean().optional(),
    retire_source: z.boolean().optional(),
    reason: z
      .string()
      .refine(
        (value) =>
          new TextEncoder().encode(value).length <= 4096 &&
          !/\p{Cc}/u.test(value),
      )
      .optional(),
  })
  .refine(
    (input) => !input.credentials_repaired || input.action === "retry",
    "credentials_repaired requires retry",
  )
  .refine(
    (input) => !input.retire_source || input.action === "cancel",
    "retire_source requires cancel",
  )
  .refine(
    (input) => !input.reason || input.retire_source,
    "reason requires retire_source",
  );
export type SourceRunReviewInput = z.infer<typeof sourceRunReviewInputSchema>;

const reviewedRunSchema = z.object({
  uuid,
  state: runStateSchema,
  revision: positive,
  error_code: errorCode.default(""),
  available_at: timestamp,
  updated_at: timestamp,
});
export type ReviewedSourceRun = z.infer<typeof reviewedRunSchema>;

export const sourcePacingStateSchema = z.strictObject({
  scope: scopeSchema,
  available_at: timestamp.optional(),
  last_started_at: timestamp.optional(),
  reason: errorCode.default(""),
  paused: z.boolean(),
});
export type SourcePacingState = z.infer<typeof sourcePacingStateSchema>;

export const sourcePacingResumeResultSchema = z.strictObject({
  scope: scopeSchema,
  pacing_cleared: z.boolean(),
  previous_reason: errorCode.optional(),
  previous_available_at: timestamp.optional(),
  requeued_runs: integer,
  skipped_runs: integer,
});
export type SourcePacingResumeResult = z.infer<
  typeof sourcePacingResumeResultSchema
>;

export function createSourceRunAdminAPI(
  endpoint = ingestAdminEndpoint(),
  transport: typeof fetch = fetch,
) {
  const request = createArchiveRequest(endpoint, transport);

  async function reviewRun(
    runUuid: string,
    input: SourceRunReviewInput,
    signal?: AbortSignal,
  ): Promise<ReviewedSourceRun> {
    const id = uuid.parse(runUuid);
    const parsed = sourceRunReviewInputSchema.parse(input);
    const payload: Record<string, unknown> = {
      expected_revision: parsed.expected_revision,
      action: parsed.action,
    };
    if (parsed.credentials_repaired) payload.credentials_repaired = true;
    if (parsed.retire_source) payload.retire_source = true;
    if (parsed.reason) payload.reason = parsed.reason;
    const result = await request(
      `runs/${id}/review`,
      reviewedRunSchema,
      JSON.stringify(payload),
      signal,
    );
    if (result.uuid !== id) throw new NativeArchiveError(0, "invalid_response");
    return result;
  }

  async function sourcePacing(
    signal?: AbortSignal,
  ): Promise<SourcePacingState[]> {
    return request(
      "source-pacing",
      z.array(sourcePacingStateSchema),
      undefined,
      signal,
    );
  }

  async function resumeSourcePacing(
    scope: string,
    requeueDeferred = true,
    signal?: AbortSignal,
  ): Promise<SourcePacingResumeResult> {
    const validScope = scopeSchema.parse(scope);
    const result = await request(
      `source-pacing/${encodeURIComponent(validScope)}/resume`,
      sourcePacingResumeResultSchema,
      JSON.stringify({ requeue_deferred: requeueDeferred }),
      signal,
    );
    if (result.scope !== validScope)
      throw new NativeArchiveError(0, "invalid_response");
    return result;
  }

  return { reviewRun, sourcePacing, resumeSourcePacing };
}

export type SourceRunAdminAPI = ReturnType<typeof createSourceRunAdminAPI>;
