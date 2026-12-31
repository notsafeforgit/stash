import { z } from "zod";
import { accountSchema, accountUUIDSchema as uuid } from "./account-review-api";
import { collectionSchema } from "./collection-api";
import { runActivitySchema } from "./activity-schema";
import { postSummarySchema } from "./source-post-api";
import {
  createArchiveRequest,
  nativeArchiveEndpoint,
  NativeArchiveError,
} from "./client";

export const reviewQueueKindSchema = z.enum([
  "accounts",
  "media",
  "sources",
  "runs",
]);
export const reviewQueueSearchSchema = z.object({
  kind: reviewQueueKindSchema.default("accounts"),
  after: uuid.optional(),
});
export type ReviewQueueKind = z.infer<typeof reviewQueueKindSchema>;
export type ReviewQueueSearch = z.infer<typeof reviewQueueSearchSchema>;

export const reviewQueueReasons = {
  accounts: ["account_owner_undecided"],
  media: [
    "media_unselected",
    "post_link_conflict",
    "attachment_link_undecided",
    "attachment_link_conflict",
    "review_limit",
  ],
  sources: ["source_repost_hold"],
  runs: ["source_run_deferred"],
} as const;
const reasonSchema = z.enum([
  ...reviewQueueReasons.accounts,
  ...reviewQueueReasons.media,
  ...reviewQueueReasons.sources,
  ...reviewQueueReasons.runs,
]);
const itemSchema = z.strictObject({
  uuid,
  reasons: z.array(reasonSchema).min(1).max(5),
  account: accountSchema.optional(),
  post: postSummarySchema.optional(),
  collection: collectionSchema.optional(),
  run: runActivitySchema.optional(),
});
const pageSchema = z.strictObject({
  kind: reviewQueueKindSchema,
  items: z.array(itemSchema).max(25),
  checked: z.number().int().min(0).max(100),
  next: uuid.optional(),
});
export type ReviewQueueItem = z.infer<typeof itemSchema>;
export type ReviewQueueReason = z.infer<typeof reasonSchema>;
export type ReviewQueuePage = z.infer<typeof pageSchema>;
// The server stops counting at this limit.
export const reviewSummaryLimit = 100;
const summaryCount = z.number().int().min(0).max(reviewSummaryLimit);
const summarySchema = z.strictObject({
  sources: summaryCount,
  runs: summaryCount,
  pauses: summaryCount,
});
export type ReviewSummary = z.infer<typeof summarySchema>;

function validItem(kind: ReviewQueueKind, item: ReviewQueueItem) {
  if (
    new Set(item.reasons).size !== item.reasons.length ||
    item.reasons.some(
      (reason) =>
        !reviewQueueReasons[kind].some((allowed) => allowed === reason),
    )
  )
    return false;
  if (kind !== "sources" && item.collection) return false;
  if (kind !== "runs" && item.run) return false;
  switch (kind) {
    case "accounts":
      return (
        item.account?.uuid === item.uuid &&
        item.account.canonical_uuid === item.uuid &&
        !item.account.redirect_to &&
        (!item.account.ownership ||
          item.account.ownership.state === "undecided") &&
        !item.post
      );
    case "media":
      return (
        item.post?.uuid === item.uuid &&
        item.post.requested_uuid === item.uuid &&
        item.post.state === "active" &&
        !item.account
      );
    case "sources":
      return (
        item.collection?.uuid === item.uuid &&
        (item.collection.canonical_uuid ?? item.uuid) === item.uuid &&
        item.collection.state === "active" &&
        item.collection.kind === "account" &&
        item.collection.namespace === "native:redgifs" &&
        !item.account &&
        !item.post
      );
    case "runs":
      return (
        item.run?.uuid === item.uuid &&
        item.run.state === "deferred" &&
        !item.account &&
        !item.post
      );
  }
}

export function createReviewQueueAPI(
  endpoint = nativeArchiveEndpoint(),
  transport: typeof fetch = fetch,
) {
  const request = createArchiveRequest(endpoint, transport);
  const pageLimit = 25;
  async function page(kind: ReviewQueueKind, after = "", signal?: AbortSignal) {
    reviewQueueKindSchema.parse(kind);
    const query = new URLSearchParams({ limit: String(pageLimit) });
    if (after) query.set("after", uuid.parse(after));
    const result = await request(
      `review-queue/${kind}?${query}`,
      pageSchema,
      undefined,
      signal,
    );
    const invalid = () => new NativeArchiveError(0, "invalid_response");
    if (result.kind !== kind || result.checked < result.items.length)
      throw invalid();
    let previous = after;
    for (const item of result.items) {
      if (item.uuid <= previous || !validItem(kind, item)) throw invalid();
      previous = item.uuid;
    }
    if (
      result.next &&
      (result.checked === 0 ||
        result.next <= after ||
        result.next < previous ||
        (kind !== "media" && result.next !== previous))
    )
      throw invalid();
    if (kind !== "media" && result.checked !== result.items.length)
      throw invalid();
    return result;
  }
  return {
    endpoint,
    pageLimit,
    page,
    // Counts new decisions for navigation; the queue itself is the authority.
    summary: (signal?: AbortSignal) =>
      request("review-summary", summarySchema, undefined, signal),
  };
}
export type ReviewQueueAPI = ReturnType<typeof createReviewQueueAPI>;
