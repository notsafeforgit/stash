import type { Page } from "@playwright/test";
import { test, expect } from "./test";
import {
  deferredRun,
  heldSource,
  reviewQueuePage,
} from "../fixtures/review-queue";
import type { ReviewQueueKind } from "../../src/core/native-archive/review-queue-api";

test.use({
  expectedConsoleErrors: ["the server responded with a status of 503"],
});

async function archive(page: Page) {
  const requests: URL[] = [],
    writes: string[] = [];
  const control = {
    fail: false,
    emptyContinuation: false,
    empty: false,
    delayAccounts: false,
    held: 0,
    runs: 0,
    pauses: 0,
    pacing: [] as Array<{
      scope: string;
      reason: string;
      paused: boolean;
      available_at?: string;
    }>,
  };
  let release: (() => void) | undefined;
  const accountDelay = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v3/archive/page-info?**", async (route) => {
    const url = new URL(route.request().url());
    const continued =
      control.emptyContinuation &&
      url.searchParams.get("resource") === "review-media";
    return route.fulfill({
      json: {
        total: control.empty ? 0 : continued ? 101 : 1,
        offset: continued && url.searchParams.get("cursor") ? 100 : 0,
      },
    });
  });
  await page.route("**/api/v3/archive/review-summary", (route) =>
    route.fulfill({
      json: {
        sources: control.held,
        runs: control.runs,
        pauses: control.pauses,
      },
    }),
  );
  await page.route("**/api/v3/ingest-admin/source-pacing", (route) =>
    route.fulfill({ json: control.pacing }),
  );
  await page.route("**/api/v3/archive/review-queue/**", async (route) => {
    const request = route.request(),
      url = new URL(request.url());
    requests.push(url);
    if (request.method() !== "GET") writes.push(request.method());
    const kind = url.pathname.split("/").at(-1) as ReviewQueueKind;
    if (control.delayAccounts && kind === "accounts") await accountDelay;
    if (control.fail)
      return route.fulfill({ status: 503, json: { error: "unavailable" } });
    const result = reviewQueuePage(kind);
    if (control.empty) {
      result.items = [];
      result.checked = 0;
    }
    if (
      kind === "media" &&
      control.emptyContinuation &&
      !url.searchParams.has("after")
    ) {
      result.items = [];
      result.checked = 100;
      result.next = "00000000-0000-4000-8000-000000000000";
    }
    await route.fulfill({ json: result });
  });
  return { control, requests, writes, release: () => release?.() };
}

for (const viewport of [
  { name: "mobile", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 900 },
]) {
  test(`reviews accounts, media and sources through targeted links on ${viewport.name}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const fixture = await archive(page);
    await page.goto("/review-queue");
    await expect(
      page.getByRole("link", { name: "Review account owner" }),
    ).toHaveAttribute("href", /account-review\?.*account=/);
    await expect(page.getByText("river", { exact: true })).toBeVisible();
    await expect(
      page.getByText(reviewQueuePage("accounts").items[0]?.uuid ?? "", {
        exact: true,
      }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Technical references" }).click();
    await expect(
      page.getByText(reviewQueuePage("accounts").items[0]?.uuid ?? "", {
        exact: true,
      }),
    ).toBeVisible();
    if (viewport.name === "desktop") {
      await page
        .getByRole("button", { name: "More options", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "Review queue", exact: true })
        .click();
      await expect(page.getByRole("menu")).toHaveCount(0);
    } else {
      await page
        .getByRole("button", { name: "Open navigation menu", exact: true })
        .tap();
      const drawer = page.locator("[data-mobile-navigation]");
      await drawer
        .getByRole("link", { name: "Review queue", exact: true })
        .tap();
      await expect(drawer).toHaveCount(0);
    }
    await page.getByRole("button", { name: "Media", exact: true }).click();
    await expect(
      page.getByRole("link", { name: "Review post media" }),
    ).toHaveAttribute("href", /source-posts\?.*post=/);
    await expect(
      page.getByText("Shared album post", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Attachment associations conflict", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Sources", exact: true }).click();
    await expect(
      page.getByRole("link", { name: "Manage source" }),
    ).toHaveAttribute("href", /collections\?.*collection=/);
    await expect(
      page.getByRole("link", { name: "Review post media" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Metadata", exact: true }),
    ).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("review-queue.png") });
    expect(fixture.writes).toEqual([]);
  });
}

test("badges held sources and resolves them by enabling or dismissing", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await archive(page);
  fixture.control.held = 2;
  const source = heldSource();
  const saved: { path: string; body: unknown }[] = [];
  await page.route(
    `**/api/v3/archive/collections/${source.uuid}/subscription`,
    async (route) => {
      saved.push({
        path: new URL(route.request().url()).pathname,
        body: route.request().postDataJSON(),
      });
      fixture.control.held = 1;
      await route.fulfill({
        json: { collection: source, revision: 1, enabled: true },
      });
    },
  );
  await page.route(
    `**/api/v3/archive/collections/${source.uuid}`,
    async (route) => {
      saved.push({
        path: new URL(route.request().url()).pathname,
        body: route.request().postDataJSON(),
      });
      fixture.control.held = 0;
      await route.fulfill({
        json: { ...source, state: "disabled", revision: 2 },
      });
    },
  );
  await page.goto("/review-queue?kind=sources");
  await expect(page.getByText(source.label, { exact: true })).toBeVisible();
  await expect(
    page.getByText(source.target_url, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(source.path_prefix, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Manage source" }),
  ).toHaveAttribute(
    "href",
    new RegExp(`collections\\?.*collection=${source.uuid}`),
  );
  const menu = page.getByRole("button", {
    name: "More options, 2 held sources to review",
    exact: true,
  });
  await menu.click();
  const item = page.getByRole("menuitem", { name: /^Review queue/ });
  await expect(item).toHaveAttribute("href", /review-queue\?kind=sources/);
  await expect(item).toContainText("2");
  await page.screenshot({ path: testInfo.outputPath("held-sources.png") });
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Enable monitoring" }).click();
  await expect(
    page.getByRole("button", {
      name: "More options, 1 held source to review",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "More options", exact: true }),
  ).toBeVisible();
  expect(saved).toEqual([
    {
      path: `/api/v3/archive/collections/${source.uuid}/subscription`,
      body: { expected_revision: 0, enabled: true },
    },
    {
      path: `/api/v3/archive/collections/${source.uuid}`,
      body: {
        uuid: source.uuid,
        expected_revision: 1,
        reason: "Dismissed from the review queue; held by the repost limit",
        label: source.label,
        kind: "account",
        namespace: "native:redgifs",
        state: "disabled",
        target_url: source.target_url,
        account_uuid: null,
        root_uuid: source.root_uuid,
        path_prefix: source.path_prefix,
      },
    },
  ]);
  expect(fixture.writes).toEqual([]);
});

test("badges the mobile navigation and its held-source destination", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await archive(page);
  fixture.control.held = 1;
  await page.goto("/review-queue");
  await page
    .getByRole("button", {
      name: "Open navigation menu, 1 held source to review",
      exact: true,
    })
    .tap();
  const drawer = page.locator("[data-mobile-navigation]");
  const link = drawer.getByRole("link", { name: /^Review queue/ });
  await expect(link).toContainText("1");
  await link.tap();
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(/review-queue\?kind=sources/);
  await expect(
    page.getByText(heldSource().label, { exact: true }),
  ).toBeVisible();
});

test("continues past empty inspected posts and preserves the cursor in the URL", async ({
  page,
}) => {
  const fixture = await archive(page);
  fixture.control.emptyContinuation = true;
  await page.goto("/review-queue?kind=media");
  await expect(
    page.getByText("More posts to check", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Nothing to review on this page", { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Continue checking", exact: true })
    .click();
  await expect(
    page.getByRole("link", { name: "Review post media" }),
  ).toBeVisible();
  expect(new URL(page.url()).searchParams.get("after")).toBe(
    "00000000-0000-4000-8000-000000000000",
  );
  await page.reload();
  await expect(
    page.getByRole("link", { name: "Review post media" }),
  ).toBeVisible();
  expect(fixture.requests.at(-1)?.searchParams.has("after")).toBe(true);
  await page.getByRole("button", { name: "First page", exact: true }).click();
  await expect(
    page.getByText("More posts to check", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Sources", exact: true }).click();
  await expect(page.getByRole("link", { name: "Manage source" })).toBeVisible();
  expect(new URL(page.url()).searchParams.has("after")).toBe(false);
});

test("retains a successful page through a failed refresh and removes reviewed items on refresh", async ({
  page,
}) => {
  const fixture = await archive(page);
  await page.goto("/review-queue");
  await expect(
    page.getByRole("link", { name: "Review account owner" }),
  ).toBeVisible();
  fixture.control.fail = true;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.getByText("Could not complete this step", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Review account owner" }),
  ).toBeVisible();
  fixture.control.fail = false;
  fixture.control.empty = true;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(
    page.getByText("Nothing to review on this page", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Review account owner" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Next page", exact: true }),
  ).toBeDisabled();
});

test("late account results cannot replace the selected sources queue", async ({
  page,
}) => {
  const fixture = await archive(page);
  fixture.control.delayAccounts = true;
  await page.goto("/review-queue");
  await expect.poll(() => fixture.requests.length).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Sources", exact: true }).click();
  await expect(page.getByRole("link", { name: "Manage source" })).toBeVisible();
  fixture.release();
  await expect(
    page.getByRole("link", { name: "Review account owner" }),
  ).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Manage source" })).toBeVisible();
});

test("reviews deferred runs and resumes paused sites from the review queue", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await archive(page);
  const run = deferredRun();
  fixture.control.runs = 1;
  fixture.control.pauses = 1;
  fixture.control.pacing = [
    {
      scope: "service:twitter",
      reason: "challenge",
      paused: true,
      available_at: "2027-01-01T12:00:00Z",
    },
  ];
  const adminWrites: { path: string; body: unknown }[] = [];
  await page.route(
    `**/api/v3/ingest-admin/runs/${run.uuid}/review`,
    async (route) => {
      const body = route.request().postDataJSON();
      adminWrites.push({
        path: new URL(route.request().url()).pathname,
        body,
      });
      fixture.control.runs = 0;
      await route.fulfill({
        json: {
          uuid: run.uuid,
          state: body.action === "cancel" ? "cancelled" : "queued",
          revision: run.revision + 1,
          error_code: "",
          available_at: "2026-12-31T12:00:00Z",
          updated_at: "2026-12-31T12:00:00Z",
        },
      });
    },
  );
  await page.route(
    "**/api/v3/ingest-admin/source-pacing/*/resume",
    async (route) => {
      adminWrites.push({
        path: new URL(route.request().url()).pathname,
        body: route.request().postDataJSON(),
      });
      fixture.control.pauses = 0;
      fixture.control.pacing = [];
      await route.fulfill({
        json: {
          scope: "service:twitter",
          pacing_cleared: true,
          previous_reason: "challenge",
          requeued_runs: 1,
          skipped_runs: 0,
        },
      });
    },
  );

  await page.goto("/review-queue?kind=runs");
  await expect(page.getByText("Twitter / X fetching is paused")).toBeVisible();
  await expect(page.getByText(run.collection_label)).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Inspect attempts" }),
  ).toHaveAttribute(
    "href",
    new RegExp(`archive-activity\\?.*item=${run.uuid}`),
  );

  await page.getByRole("button", { name: "Resume site" }).click();
  await expect(page.getByText("Twitter / X fetching is paused")).toHaveCount(0);

  await page.getByRole("button", { name: "Retry run" }).click();
  await page.getByRole("button", { name: "Cancel run" }).click();
  await expect(
    page.getByRole("heading", { name: "Cancel this scrape run?" }),
  ).toBeVisible();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Cancel run" })
    .click();

  await page.getByRole("button", { name: "Retire source" }).click();
  await expect(
    page.getByRole("heading", {
      name: "Retire this source and stop all retries?",
    }),
  ).toBeVisible();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Retire source" })
    .click();

  expect(adminWrites).toEqual([
    {
      path: "/api/v3/ingest-admin/source-pacing/service%3Atwitter/resume",
      body: { requeue_deferred: true },
    },
    {
      path: `/api/v3/ingest-admin/runs/${run.uuid}/review`,
      body: { expected_revision: run.revision, action: "retry" },
    },
    {
      path: `/api/v3/ingest-admin/runs/${run.uuid}/review`,
      body: { expected_revision: run.revision, action: "cancel" },
    },
    {
      path: `/api/v3/ingest-admin/runs/${run.uuid}/review`,
      body: {
        expected_revision: run.revision,
        action: "cancel",
        retire_source: true,
      },
    },
  ]);
});
