// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeArchiveError } from "@/core/native-archive/client";
import type {
  ReviewedSourceRun,
  SourceRunAdminAPI,
} from "@/core/native-archive/source-run-admin-api";
import { deferredRun } from "../../../tests/fixtures/review-queue";
import { SourceRunActions } from "./source-run-actions";

const mounted: { root: Root; host: HTMLElement }[] = [];

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop();
    if (!entry) continue;
    act(() => entry.root.unmount());
    entry.host.remove();
  }
});

function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(<IntlProvider locale="en-GB">{node}</IntlProvider>);
  });
  mounted.push({ root, host });
  return host;
}

function findButton(host: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(host.querySelectorAll("button")).find(
    (el) => el.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Button not found: ${label}`);
  return button;
}

function mockAdminAPI(
  overrides?: Partial<SourceRunAdminAPI>,
): SourceRunAdminAPI {
  return {
    reviewRun: vi.fn<SourceRunAdminAPI["reviewRun"]>(
      async (id, input): Promise<ReviewedSourceRun> => ({
        uuid: id,
        state: input.action === "cancel" ? "cancelled" : "queued",
        revision: input.expected_revision + 1,
        error_code: "",
        available_at: "2026-12-31T12:00:00Z",
        updated_at: "2026-12-31T12:00:00Z",
      }),
    ),
    sourcePacing: vi.fn<SourceRunAdminAPI["sourcePacing"]>(async () => []),
    resumeSourcePacing: vi.fn<SourceRunAdminAPI["resumeSourcePacing"]>(
      async (scope) => ({
        scope,
        pacing_cleared: true,
        requeued_runs: 0,
        skipped_runs: 0,
      }),
    ),
    ...overrides,
  };
}

describe("SourceRunActions", () => {
  it("retries a deferred run with expected_revision", async () => {
    const run = deferredRun();
    const api = mockAdminAPI();
    const onResolved = vi.fn();
    const host = mount(
      <SourceRunActions run={run} api={api} onResolved={onResolved} />,
    );
    await act(async () => {
      findButton(host, "Retry run").click();
    });
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(api.reviewRun).toHaveBeenCalledWith(run.uuid, {
      expected_revision: run.revision,
      action: "retry",
    });
  });

  it("offers credentials-repaired recheck for access_denied queued runs", async () => {
    const run = {
      ...deferredRun(),
      state: "queued" as const,
      error_code: "access_denied",
    };
    const api = mockAdminAPI();
    const onResolved = vi.fn();
    const host = mount(
      <SourceRunActions run={run} api={api} onResolved={onResolved} />,
    );
    expect(
      Array.from(host.querySelectorAll("button")).some(
        (el) => el.textContent?.trim() === "Retry run",
      ),
    ).toBe(false);
    await act(async () => {
      findButton(host, "Recheck now (credentials repaired)").click();
    });
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(api.reviewRun).toHaveBeenCalledWith(run.uuid, {
      expected_revision: run.revision,
      action: "retry",
      credentials_repaired: true,
    });
  });

  it("surfaces a conflict notice when the run changed mid-review", async () => {
    const run = deferredRun();
    const api = mockAdminAPI({
      reviewRun: vi.fn<SourceRunAdminAPI["reviewRun"]>(async () => {
        throw new NativeArchiveError(409, "conflict");
      }),
    });
    const host = mount(
      <SourceRunActions run={run} api={api} onResolved={vi.fn()} />,
    );
    await act(async () => {
      findButton(host, "Retry run").click();
    });
    expect(host.textContent).toContain(
      "This run changed while you were reviewing it",
    );
  });
});
