import { z } from "zod";
import { applicationBaseURL, joinPlatformURL } from "../platform-url";
import { withSessionRecovery } from "../session-recovery";

export class NativeArchiveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: string,
  ) {
    super(`Native archive request failed (${status}, ${code})`);
  }
}

function validatedEndpoint(base: string | URL, subpath: string): string {
  const endpoint = joinPlatformURL(base, subpath);
  if (
    !/^https?:$/.test(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password
  )
    throw new NativeArchiveError(0, "invalid_endpoint");
  endpoint.search = "";
  endpoint.hash = "";
  return endpoint.href;
}

export function nativeArchiveEndpoint(
  base: string | URL = applicationBaseURL(),
): string {
  return validatedEndpoint(base, "api/v3/archive/");
}

export function ingestAdminEndpoint(
  base: string | URL = applicationBaseURL(),
): string {
  return validatedEndpoint(base, "api/v3/ingest-admin/");
}

/** Application sessions and public mounts are shared by native review clients.
 * Website credentials and producer tokens never enter this transport. */
export function createArchiveRequest(
  endpoint: string,
  transport: typeof fetch,
) {
  return async function request<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: string,
    signal?: AbortSignal,
    method: "GET" | "POST" | "PUT" = body === undefined ? "GET" : "POST",
  ): Promise<T> {
    const target = new URL(path, endpoint);
    const options: RequestInit = {
      method,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers:
        body === undefined
          ? { Accept: "application/json" }
          : { Accept: "application/json", "Content-Type": "application/json" },
      body,
      signal,
    };
    const response = await withSessionRecovery(
      () => transport(target, options),
      target,
      signal,
    );
    if (!response.ok) {
      const result = z
        .object({
          error: z.string(),
          message: z.string().max(16384).optional(),
        })
        .safeParse(await response.json().catch(() => null));
      throw new NativeArchiveError(
        response.status,
        result.success ? result.data.error : "request_failed",
        result.success ? result.data.message : undefined,
      );
    }
    const result = schema.safeParse(await response.json());
    if (!result.success)
      throw new NativeArchiveError(response.status, "invalid_response");
    return result.data;
  };
}
