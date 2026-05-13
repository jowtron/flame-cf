import type { Env } from "../types";

// Minimal wharf client per docs/wharf-api.md.
//
// Transport: Workers VPC service binding (`env.WHARF`) — NOT public fetch.
// The hostname in the URL is irrelevant; the fetcher routes to the bound
// service regardless. See docs/cloudflare-integration.md.
//
// Script handlers are async-only on wharf today (sync /run is stubbed for
// scripts), so we submit via /run-async and poll /jobs/{id}.

type JobState =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

interface JobStatus<T> {
  id: string;
  state: JobState;
  result?: T;
  error?: string;
}

interface RunAsyncResponse {
  job_id: string;
  state: JobState;
}

interface WharfErrorBody {
  error?: string;
  error_code?: string;
}

export class WharfError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export async function runHandler<T>(
  env: Env,
  handler: string,
  args: unknown,
  opts: { maxWaitMs?: number; pollIntervalMs?: number } = {},
): Promise<T> {
  // wharf-api.md §7: don't poll faster than ~2s. Favicon is sub-5s typical,
  // so a flat 2s cadence is fine — exponential backoff would just add latency.
  const maxWaitMs = opts.maxWaitMs ?? 25_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 2_000;

  const submitBody = JSON.stringify({
    handler,
    args,
    // Sole-project credentials let wharf infer project_id, but being explicit
    // keeps multi-project creds working too.
    project_id: env.WHARF_PROJECT_ID,
  });

  const startRes = await env.WHARF.fetch("http://wharf/run-async", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.WHARF_TOKEN}`,
      "content-type": "application/json",
    },
    body: submitBody,
  });

  if (!startRes.ok) {
    throw await wharfErr(startRes, "run-async");
  }

  const { job_id } = (await startRes.json()) as RunAsyncResponse;
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);

    const jobRes = await env.WHARF.fetch(`http://wharf/jobs/${job_id}`, {
      headers: { authorization: `Bearer ${env.WHARF_TOKEN}` },
    });
    if (!jobRes.ok) {
      throw await wharfErr(jobRes, `jobs/${job_id}`);
    }
    const job = (await jobRes.json()) as JobStatus<T>;

    if (job.state === "succeeded") {
      if (job.result === undefined) {
        throw new WharfError(`job ${job_id} succeeded with no result`);
      }
      return job.result;
    }
    if (
      job.state === "failed" ||
      job.state === "cancelled" ||
      job.state === "interrupted"
    ) {
      throw new WharfError(
        `job ${job_id} ${job.state}: ${job.error ?? "no error"}`,
      );
    }
  }
  throw new WharfError(`job ${job_id} timed out after ${maxWaitMs}ms`);
}

async function wharfErr(res: Response, ctx: string): Promise<WharfError> {
  let body: WharfErrorBody | null = null;
  try {
    body = (await res.json()) as WharfErrorBody;
  } catch {
    // non-JSON error body
  }
  const msg = body?.error ?? `${ctx} returned ${res.status}`;
  return new WharfError(msg, res.status, body?.error_code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
