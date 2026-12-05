import {
  HomelabHealthResponseSchema,
  InternalIngestResponseSchema,
  InternalSearchResponseSchema,
  type HomelabHealthResponse,
  type InternalIngestRequest,
  type InternalIngestResponse,
  type InternalSearchRequest,
  type InternalSearchResponse,
} from "@memory/shared";
import type { EdgeWorkerEnv } from "./env.js";

const DEFAULT_TIMEOUT_MS = 1500;
const FAILURE_THRESHOLD = 2;
const CIRCUIT_OPEN_MS = 30_000;

export class CircuitOpenError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super(`Homelab circuit breaker open (retry in ${retryAfterMs}ms)`);
    this.name = "CircuitOpenError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class HomelabRequestError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "HomelabRequestError";
    this.status = status;
  }
}

interface BreakerState {
  state: "closed" | "open" | "half_open";
  consecutiveFailures: number;
  openedAt: number;
  halfOpenProbeInFlight: boolean;
}

const breaker: BreakerState = {
  state: "closed",
  consecutiveFailures: 0,
  openedAt: 0,
  halfOpenProbeInFlight: false,
};

export function resetCircuitBreaker(): void {
  breaker.state = "closed";
  breaker.consecutiveFailures = 0;
  breaker.openedAt = 0;
  breaker.halfOpenProbeInFlight = false;
}

export function getCircuitBreakerState(): Readonly<BreakerState> {
  return { ...breaker };
}

function getTimeoutMs(env: EdgeWorkerEnv): number {
  const parsed = Number.parseInt(env.HOMELAB_TIMEOUT_MS ?? "", 10);
  if (Number.isFinite(parsed) && parsed >= 100) {
    return parsed;
  }
  return DEFAULT_TIMEOUT_MS;
}

async function dispatchFetch(
  env: EdgeWorkerEnv,
  path: string,
  init: RequestInit,
): Promise<Response> {
  const originOverride = env.HOMELAB_ORIGIN_URL?.trim();
  if (originOverride) {
    const url = new URL(path, originOverride).toString();
    return fetch(url, init);
  }
  if (env.HOMELAB_VPC) {
    return env.HOMELAB_VPC.fetch(`http://agent-memory-homelab.internal${path}`, init);
  }
  throw new HomelabRequestError("Neither HOMELAB_VPC nor HOMELAB_ORIGIN_URL is configured");
}

function beforeCircuitCall(now: number): "closed" | "half_open" {
  if (breaker.state === "closed") {
    return "closed";
  }

  if (breaker.state === "open") {
    const elapsed = now - breaker.openedAt;
    if (elapsed < CIRCUIT_OPEN_MS) {
      throw new CircuitOpenError(CIRCUIT_OPEN_MS - elapsed);
    }
    if (breaker.halfOpenProbeInFlight) {
      throw new CircuitOpenError(500);
    }
    breaker.state = "half_open";
    breaker.halfOpenProbeInFlight = true;
    return "half_open";
  }

  // state === 'half_open'
  if (breaker.halfOpenProbeInFlight) {
    throw new CircuitOpenError(500);
  }
  breaker.halfOpenProbeInFlight = true;
  return "half_open";
}

function recordSuccess(): void {
  breaker.state = "closed";
  breaker.consecutiveFailures = 0;
  breaker.openedAt = 0;
  breaker.halfOpenProbeInFlight = false;
}

function recordFailure(mode: "closed" | "half_open", now: number): void {
  if (mode === "half_open") {
    breaker.halfOpenProbeInFlight = false;
    breaker.state = "open";
    breaker.openedAt = now;
    breaker.consecutiveFailures = FAILURE_THRESHOLD;
    return;
  }

  breaker.consecutiveFailures += 1;
  if (breaker.consecutiveFailures >= FAILURE_THRESHOLD) {
    breaker.state = "open";
    breaker.openedAt = now;
  }
}

export async function homelabSearch(
  env: EdgeWorkerEnv,
  request: InternalSearchRequest,
): Promise<InternalSearchResponse> {
  const now = Date.now();
  const mode = beforeCircuitCall(now);

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (env.INTERNAL_SYNC_SECRET) {
      headers["X-Internal-Secret"] = env.INTERNAL_SYNC_SECRET;
    }

    const res = await dispatchFetch(env, "/internal/search", {
      method: "POST",
      headers,
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(getTimeoutMs(env)),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw new HomelabRequestError(
        `Homelab search HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
        res.status,
      );
    }

    const json = await res.json();
    const parsed = InternalSearchResponseSchema.parse(json);
    recordSuccess();
    return parsed;
  } catch (err) {
    recordFailure(mode, Date.now());
    throw err;
  }
}

export async function homelabIngest(
  env: EdgeWorkerEnv,
  request: InternalIngestRequest,
): Promise<InternalIngestResponse> {
  const now = Date.now();
  const mode = beforeCircuitCall(now);

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (env.INTERNAL_SYNC_SECRET) {
      headers["X-Internal-Secret"] = env.INTERNAL_SYNC_SECRET;
    }

    const res = await dispatchFetch(env, "/internal/ingest", {
      method: "POST",
      headers,
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(getTimeoutMs(env)),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw new HomelabRequestError(
        `Homelab ingest HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
        res.status,
      );
    }

    const json = await res.json();
    const parsed = InternalIngestResponseSchema.parse(json);
    recordSuccess();
    return parsed;
  } catch (err) {
    recordFailure(mode, Date.now());
    throw err;
  }
}

export async function checkHomelabHealth(
  env: EdgeWorkerEnv,
): Promise<{
  reachable: boolean;
  health: HomelabHealthResponse | null;
  error?: string;
  latency_ms: number;
}> {
  const start = Date.now();
  const timeoutMs = Math.min(getTimeoutMs(env), 1200);
  try {
    const headers: Record<string, string> = {};
    if (env.INTERNAL_SYNC_SECRET) {
      headers["X-Internal-Secret"] = env.INTERNAL_SYNC_SECRET;
    }
    const res = await dispatchFetch(env, "/health", {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latency_ms = Date.now() - start;
    if (!res.ok) {
      return {
        reachable: false,
        health: null,
        error: `HTTP ${res.status}`,
        latency_ms,
      };
    }
    const json = await res.json();
    const parsed = HomelabHealthResponseSchema.parse(json);
    if (parsed.ok) {
      recordSuccess();
    }
    return {
      reachable: true,
      health: parsed,
      latency_ms,
    };
  } catch (err) {
    return {
      reachable: false,
      health: null,
      error: err instanceof Error ? err.message : String(err),
      latency_ms: Date.now() - start,
    };
  }
}
