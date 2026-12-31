import { expect, it, vi } from "vitest";
import { activityIds } from "../../../tests/fixtures/archive-activity";
import {
  createSourceRunAdminAPI,
  sourceRunReviewInputSchema,
} from "./source-run-admin-api";

function client(body: unknown, status = 200) {
  const transport = vi.fn<typeof fetch>(async () =>
    Response.json(body, { status }),
  );
  return {
    api: createSourceRunAdminAPI(
      "https://example.test/stash/api/v3/ingest-admin/",
      transport,
    ),
    transport,
  };
}

const clock = "2026-12-31T12:00:00Z";

it("reviews a deferred or queued run via the admin endpoint with optimistic concurrency", async () => {
  const updated = {
    uuid: activityIds.run,
    state: "queued",
    revision: 5,
    error_code: "",
    available_at: clock,
    updated_at: clock,
  };
  const { api, transport } = client(updated);
  expect(
    await api.reviewRun(activityIds.run, {
      expected_revision: 4,
      action: "retry",
    }),
  ).toEqual(updated);
  const [address, options] = transport.mock.calls[0] ?? [];
  expect(new URL(String(address)).pathname).toBe(
    `/stash/api/v3/ingest-admin/runs/${activityIds.run}/review`,
  );
  expect(options).toMatchObject({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    body: JSON.stringify({ expected_revision: 4, action: "retry" }),
  });
});

it("forwards credentials_repaired only on retry and rejects invalid inputs before transport", async () => {
  const updated = {
    uuid: activityIds.run,
    state: "queued",
    revision: 6,
    error_code: "",
    available_at: clock,
    updated_at: clock,
  };
  const { api, transport } = client(updated);
  await api.reviewRun(activityIds.run, {
    expected_revision: 5,
    action: "retry",
    credentials_repaired: true,
  });
  expect(transport.mock.calls[0]?.[1]?.body).toBe(
    JSON.stringify({
      expected_revision: 5,
      action: "retry",
      credentials_repaired: true,
    }),
  );
  expect(
    sourceRunReviewInputSchema.safeParse({
      expected_revision: 5,
      action: "cancel",
      credentials_repaired: true,
    }).success,
  ).toBe(false);
  await expect(
    api.reviewRun("not-a-uuid", { expected_revision: 1, action: "cancel" }),
  ).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(1);
});

it("forwards retire_source only on cancel and validates optional reason", async () => {
  const updated = {
    uuid: activityIds.run,
    state: "cancelled",
    revision: 7,
    error_code: "",
    available_at: clock,
    updated_at: clock,
  };
  const { api, transport } = client(updated);
  await api.reviewRun(activityIds.run, {
    expected_revision: 6,
    action: "cancel",
    retire_source: true,
    reason: "Account suspended (404)",
  });
  expect(transport.mock.calls[0]?.[1]?.body).toBe(
    JSON.stringify({
      expected_revision: 6,
      action: "cancel",
      retire_source: true,
      reason: "Account suspended (404)",
    }),
  );
  expect(
    sourceRunReviewInputSchema.safeParse({
      expected_revision: 6,
      action: "retry",
      retire_source: true,
    }).success,
  ).toBe(false);
  expect(
    sourceRunReviewInputSchema.safeParse({
      expected_revision: 6,
      action: "cancel",
      reason: "Missing retire_source",
    }).success,
  ).toBe(false);
  expect(transport).toHaveBeenCalledTimes(1);
});

it("reads and resumes paused source pacing scopes", async () => {
  const pacing = [
    {
      scope: "service:twitter",
      available_at: clock,
      last_started_at: clock,
      reason: "challenge",
      paused: true,
    },
  ];
  const { api: reader, transport: readTransport } = client(pacing);
  expect(await reader.sourcePacing()).toEqual(pacing);
  expect(new URL(String(readTransport.mock.calls[0]?.[0])).pathname).toBe(
    "/stash/api/v3/ingest-admin/source-pacing",
  );

  const resumed = {
    scope: "service:twitter",
    pacing_cleared: true,
    previous_reason: "challenge",
    previous_available_at: clock,
    requeued_runs: 2,
    skipped_runs: 0,
  };
  const { api: resumer, transport: resumeTransport } = client(resumed);
  expect(await resumer.resumeSourcePacing("service:twitter", true)).toEqual(
    resumed,
  );
  const [address, options] = resumeTransport.mock.calls[0] ?? [];
  expect(new URL(String(address)).pathname).toBe(
    "/stash/api/v3/ingest-admin/source-pacing/service%3Atwitter/resume",
  );
  expect(options?.body).toBe(JSON.stringify({ requeue_deferred: true }));
  await expect(resumer.resumeSourcePacing("bad/scope", true)).rejects.toThrow();
  expect(resumeTransport).toHaveBeenCalledTimes(1);
});
