import {
  ExportStatusFilterSchema,
  InternalBatchRequestSchema,
  InternalEnrichRequestSchema,
} from "@memory/shared";
import { verifyBearerAuth, verifyInternalAuth } from "./auth.js";
import {
  getD1Session,
  getLatestSeq,
  listEventsAfter,
  updateEnrichedTerms,
} from "./db.js";
import type { EdgeWorkerEnv } from "./env.js";
import { checkHomelabHealth, getCircuitBreakerState } from "./homelab-client.js";
import { handleMcpRequest } from "./mcp-server.js";
import { MemoryService } from "./memory-service.js";

function unauthorizedResponse(bearer: boolean = false): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (bearer) {
    headers["WWW-Authenticate"] = 'Bearer realm="agent-memory-mcp"';
  }
  return new Response(JSON.stringify({ error: "Unauthorized" }), {
    status: 401,
    headers,
  });
}

async function handleHealth(env: EdgeWorkerEnv): Promise<Response> {
  let d1Ok = false;
  let latestSeq = 0;
  let d1Error: string | undefined;

  try {
    const session = getD1Session(env.DB, "read");
    latestSeq = await getLatestSeq(session);
    d1Ok = true;
  } catch (err) {
    d1Error = err instanceof Error ? err.message : String(err);
  }

  const homelabProbe = await checkHomelabHealth(env);

  const payload = {
    ok: d1Ok,
    service: "agent-memory-mcp",
    d1: {
      ok: d1Ok,
      latest_seq: latestSeq,
      ...(d1Error ? { error: d1Error } : {}),
    },
    homelab: {
      reachable: homelabProbe.reachable,
      ok: homelabProbe.health?.ok ?? false,
      last_seq: homelabProbe.health?.last_seq ?? null,
      qdrant: homelabProbe.health?.qdrant ?? false,
      embedder: homelabProbe.health?.embedder ?? false,
      reranker: homelabProbe.health?.reranker ?? false,
      model_embed: homelabProbe.health?.model_embed ?? null,
      model_rerank: homelabProbe.health?.model_rerank ?? null,
      vector_dim: homelabProbe.health?.vector_dim ?? null,
      latency_ms: homelabProbe.latency_ms,
      ...(homelabProbe.error ? { error: homelabProbe.error } : {}),
    },
    circuit_breaker: getCircuitBreakerState(),
    timestamp: Date.now(),
  };

  return Response.json(payload, { status: d1Ok ? 200 : 503 });
}

async function handleInternalSync(
  request: Request,
  env: EdgeWorkerEnv,
  url: URL,
): Promise<Response> {
  if (!(await verifyInternalAuth(request, env.INTERNAL_SYNC_SECRET))) {
    return unauthorizedResponse(false);
  }
  if (request.method !== "GET") {
    return Response.json({ error: "Method Not Allowed" }, { status: 405 });
  }

  const afterRaw = Number.parseInt(url.searchParams.get("after") ?? "0", 10);
  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
  const afterSeq = Number.isFinite(afterRaw) && afterRaw >= 0 ? afterRaw : 0;
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, 500) : 100;

  const session = getD1Session(env.DB, "read");
  const result = await listEventsAfter(session, afterSeq, limit);
  return Response.json(result);
}

async function handleInternalEnrich(
  request: Request,
  env: EdgeWorkerEnv,
): Promise<Response> {
  if (!(await verifyInternalAuth(request, env.INTERNAL_SYNC_SECRET))) {
    return unauthorizedResponse(false);
  }
  if (request.method !== "POST") {
    return Response.json({ error: "Method Not Allowed" }, { status: 405 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = InternalEnrichRequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Validation failed", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const session = getD1Session(env.DB, "write");
  const res = await updateEnrichedTerms(
    session,
    parsed.data.tenant_id,
    parsed.data.memory_id,
    parsed.data.enriched_terms,
  );
  if (!res.ok) {
    return Response.json(
      { ok: false, memory_id: res.memory_id, error: "Memory not found" },
      { status: 404 },
    );
  }

  return Response.json(res);
}

function parseOptionalEpochMs(raw: string | null): number | undefined | null {
  if (raw === null || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

async function handleInternalExport(
  request: Request,
  env: EdgeWorkerEnv,
  url: URL,
): Promise<Response> {
  if (!(await verifyInternalAuth(request, env.INTERNAL_SYNC_SECRET))) {
    return unauthorizedResponse(false);
  }
  if (request.method !== "GET") {
    return Response.json({ error: "Method Not Allowed" }, { status: 405 });
  }

  const statusRaw = url.searchParams.get("status") ?? "active";
  const statusParsed = ExportStatusFilterSchema.safeParse(statusRaw);
  if (!statusParsed.success) {
    return Response.json(
      { error: `Invalid status filter: ${statusRaw}` },
      { status: 400 },
    );
  }

  const updatedAfter = parseOptionalEpochMs(url.searchParams.get("updated_after"));
  if (updatedAfter === null) {
    return Response.json({ error: "Invalid updated_after parameter" }, { status: 400 });
  }
  const createdAfter = parseOptionalEpochMs(url.searchParams.get("created_after"));
  if (createdAfter === null) {
    return Response.json({ error: "Invalid created_after parameter" }, { status: 400 });
  }

  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "200", 10);
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, 500) : 200;
  const cursor = url.searchParams.get("cursor")?.trim() || undefined;
  const scope = url.searchParams.get("scope")?.trim() || undefined;
  const tenantId = url.searchParams.get("tenant_id")?.trim() || undefined;
  const includeLinksParam = url.searchParams.get("include_links");
  const includeLinks = includeLinksParam !== "false" && includeLinksParam !== "0";

  const service = new MemoryService(env);
  const result = await service.exportSnapshot({
    tenantId,
    scope,
    status: statusParsed.data,
    createdAfter,
    updatedAfter,
    cursor,
    limit,
    includeLinks,
  });
  return Response.json(result);
}

async function handleInternalBatch(
  request: Request,
  env: EdgeWorkerEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!(await verifyInternalAuth(request, env.INTERNAL_SYNC_SECRET))) {
    return unauthorizedResponse(false);
  }
  if (request.method !== "POST") {
    return Response.json({ error: "Method Not Allowed" }, { status: 405 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = InternalBatchRequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Validation failed", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const service = new MemoryService(env, ctx);
  const res = await service.applyBatch(parsed.data);
  return Response.json(res);
}

export default {
  async fetch(
    request: Request,
    env: EdgeWorkerEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return handleHealth(env);
    }

    if (url.pathname === "/mcp") {
      if (request.method !== "OPTIONS") {
        const authorized = await verifyBearerAuth(request, env.MCP_API_KEY);
        if (!authorized) {
          return unauthorizedResponse(true);
        }
      }
      return handleMcpRequest(request, env, ctx);
    }

    if (url.pathname === "/internal/sync") {
      return handleInternalSync(request, env, url);
    }

    if (url.pathname === "/internal/enrich") {
      return handleInternalEnrich(request, env);
    }

    if (url.pathname === "/internal/export") {
      return handleInternalExport(request, env, url);
    }

    if (url.pathname === "/internal/batch") {
      return handleInternalBatch(request, env, ctx);
    }

    return Response.json({ error: "Not Found" }, { status: 404 });
  },
} satisfies ExportedHandler<EdgeWorkerEnv>;
