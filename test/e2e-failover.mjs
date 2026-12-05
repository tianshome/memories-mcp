#!/usr/bin/env node
/**
 * Live End-to-End MCP & Failover Chaos Test Suite
 *
 * Tests against a deployed Cloudflare Worker edge entrypoint (MCP_BASE_URL / MEMORY_BASE_URL)
 * and exercises real homelab failover/recovery against HOMELAB_SSH_TARGET.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SECRETS_PATH = process.env.ENV_SECRETS_PATH ?? resolve(process.cwd(), '.env.secrets');
const HOMELAB_COMPOSE_DIR = process.env.HOMELAB_COMPOSE_DIR ?? '~/agent-memory';
const RECOVERY_TIMEOUT_MS = Number.parseInt(process.env.RECOVERY_TIMEOUT_MS ?? '45000', 10);
const CIRCUIT_FALLBACK_MAX_MS = Number.parseInt(process.env.CIRCUIT_FALLBACK_MAX_MS ?? '400', 10);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function tokenizeWords(text) {
  return new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 1));
}

function assertZeroKeywordOverlap(query, memoryInputs) {
  const queryTokens = tokenizeWords(query);
  const corpusTokens = tokenizeWords(
    [
      memoryInputs.title ?? '',
      memoryInputs.content ?? '',
      ...(memoryInputs.tags ?? []),
      ...(memoryInputs.keywords ?? []),
    ].join(' '),
  );
  const overlap = [...queryTokens].filter((t) => corpusTokens.has(t));
  assert.equal(
    overlap.length,
    0,
    `Expected zero keyword overlap between query "${query}" and memory corpus, found: ${overlap.join(', ')}`,
  );
}

async function loadEnvSetting(keys) {
  for (const key of keys) {
    if (process.env[key]?.trim()) {
      return process.env[key].trim();
    }
  }
  let raw = '';
  try {
    raw = await readFile(SECRETS_PATH, 'utf8');
  } catch (err) {
    throw new Error(
      `Missing required setting (${keys.join(' or ')}) in environment and could not read ${SECRETS_PATH}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const found = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    if (keys.includes(key)) {
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val) {
        found.set(key, val);
      }
    }
  }
  for (const key of keys) {
    if (found.has(key)) {
      return found.get(key);
    }
  }
  throw new Error(`Missing required setting (${keys.join(' or ')}) in environment or ${SECRETS_PATH}`);
}

async function parseMcpHttpResponse(res) {
  const contentType = res.headers.get('content-type') ?? '';
  const text = await res.text();
  if (contentType.includes('text/event-stream')) {
    const messages = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .map((raw) => JSON.parse(raw));
    assert.ok(messages.length > 0, `Expected SSE data message, got empty body (${res.status})`);
    return messages[messages.length - 1];
  }
  return JSON.parse(text);
}

async function fetchEdgeHealth(healthUrl) {
  const t0 = performance.now();
  const res = await fetch(healthUrl, { method: 'GET' });
  const latencyMs = Math.round(performance.now() - t0);
  const body = await res.json();
  return { status: res.status, body, latencyMs };
}

async function waitUntil(fn, timeoutMs, intervalMs, description) {
  const deadline = Date.now() + timeoutMs;
  let lastSnapshot = null;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result?.done) {
      return result.value;
    }
    lastSnapshot = result?.snapshot ?? null;
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${description}. Last snapshot: ${JSON.stringify(lastSnapshot)}`,
  );
}

async function runHomelabCompose(homelabSsh, args) {
  const cmd = `cd ${HOMELAB_COMPOSE_DIR} && docker compose ${args}`;
  const { stdout, stderr } = await execFileAsync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', homelabSsh, cmd],
    { timeout: 30_000 },
  );
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

class McpHttpClient {
  constructor(apiKey, mcpUrl) {
    this.apiKey = apiKey;
    this.mcpUrl = mcpUrl;
    this.nextId = 1;
    this.sessionId = null;
  }

  async rpc(method, params = {}) {
    const id = this.nextId++;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }

    const t0 = performance.now();
    const res = await fetch(this.mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
    });
    const latencyMs = Math.round(performance.now() - t0);

    const returnedSession = res.headers.get('mcp-session-id');
    if (returnedSession) {
      this.sessionId = returnedSession;
    }

    assert.equal(
      res.status,
      200,
      `MCP ${method} expected HTTP 200, got ${res.status}`,
    );

    const payload = await parseMcpHttpResponse(res);
    assert.equal(
      payload.error,
      undefined,
      `MCP ${method} returned JSON-RPC error: ${JSON.stringify(payload.error)}`,
    );
    return { payload, latencyMs };
  }

  async callTool(name, args) {
    const { payload, latencyMs } = await this.rpc('tools/call', {
      name,
      arguments: args,
    });
    const result = payload.result;
    assert.ok(result && Array.isArray(result.content), `Tool ${name} missing content array`);
    assert.notEqual(
      result.isError,
      true,
      `Tool ${name} returned isError=true: ${result.content[0]?.text}`,
    );
    const textItem = result.content.find((c) => c.type === 'text');
    assert.ok(textItem?.text, `Tool ${name} missing text payload`);
    return {
      data: JSON.parse(textItem.text),
      latencyMs,
    };
  }
}

async function main() {
  const apiKey = await loadEnvSetting(['MCP_API_KEY']);
  const baseUrl = (await loadEnvSetting(['MCP_BASE_URL', 'MEMORY_BASE_URL'])).replace(/\/+$/, '');
  const homelabSsh = await loadEnvSetting(['HOMELAB_SSH_TARGET']);
  const mcpUrl = `${baseUrl}/mcp`;
  const healthUrl = `${baseUrl}/health`;
  const client = new McpHttpClient(apiKey, mcpUrl);
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const testScope = `e2e-verify-${runId}`;

  const createdIds = new Set();
  let memoryNodeStopped = false;
  const metrics = {
    runId,
    testScope,
    auth: {},
    handshake: {},
    primarySemanticRecall: {},
    crudAndGraph: {},
    chaosFailover: {},
    cleanup: {},
  };

  const log = (msg) => console.log(`[e2e] ${msg}`);

  try {
    // -----------------------------------------------------------------------
    // 1. Auth Check
    // -----------------------------------------------------------------------
    log('1. Checking authentication enforcement on /mcp...');
    const unauthRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauthRes.status, 401, `Expected unauthenticated /mcp -> 401, got ${unauthRes.status}`);

    const badAuthRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid-verifier-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    assert.equal(badAuthRes.status, 401, `Expected bad Bearer /mcp -> 401, got ${badAuthRes.status}`);
    metrics.auth = { unauthStatus: unauthRes.status, badTokenStatus: badAuthRes.status };
    log(`   PASS: unauthenticated=${unauthRes.status}, bad_token=${badAuthRes.status}`);

    // -----------------------------------------------------------------------
    // 2. MCP Handshake & Discovery
    // -----------------------------------------------------------------------
    log('2. Running MCP handshake (initialize, tools/list, resources/list, prompts/list)...');
    const init = await client.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'e2e-failover-verifier', version: '0.1.0' },
    });
    assert.equal(init.payload.result?.serverInfo?.name, 'agent-memory-mcp');

    const toolsRes = await client.rpc('tools/list', {});
    const toolNames = (toolsRes.payload.result?.tools ?? []).map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'memory_forget',
      'memory_get',
      'memory_link',
      'memory_list',
      'memory_recall',
      'memory_store',
      'memory_update',
    ]);

    const resourcesRes = await client.rpc('resources/list', {});
    const resourceUris = (resourcesRes.payload.result?.resources ?? []).map((r) => r.uri);
    assert.ok(
      resourceUris.length >= 3,
      `Expected >= 3 resources in resources/list, got ${resourceUris.length}: ${resourceUris.join(', ')}`,
    );
    assert.ok(resourceUris.includes('memory://scopes'), 'Missing memory://scopes resource');
    assert.ok(
      resourceUris.some((u) => u.startsWith('memory://profile/')),
      'Missing memory://profile/* resource',
    );
    assert.ok(
      resourceUris.some((u) => u.startsWith('memory://item/')),
      'Missing memory://item/* resource',
    );

    const templatesRes = await client.rpc('resources/templates/list', {});
    const templateUris = (templatesRes.payload.result?.resourceTemplates ?? [])
      .map((t) => t.uriTemplate)
      .sort();
    assert.deepEqual(templateUris, ['memory://item/{id}', 'memory://profile/{scope}']);

    const promptsRes = await client.rpc('prompts/list', {});
    const promptNames = (promptsRes.payload.result?.prompts ?? []).map((p) => p.name).sort();
    assert.deepEqual(promptNames, ['extract_memories', 'session_bootstrap']);

    metrics.handshake = {
      serverName: init.payload.result.serverInfo.name,
      protocolVersion: init.payload.result.protocolVersion,
      toolsCount: toolNames.length,
      resourcesListedCount: resourceUris.length,
      resourceTemplatesCount: templateUris.length,
      promptsCount: promptNames.length,
      initLatencyMs: init.latencyMs,
    };
    log(
      `   PASS: tools=${toolNames.length}, resources=${resourceUris.length} (templates=${templateUris.length}), prompts=${promptNames.length}`,
    );

    // -----------------------------------------------------------------------
    // 3. Pre-flight Health Check
    // -----------------------------------------------------------------------
    log('3. Checking edge + homelab /health before semantic recall test...');
    const initialHealth = await waitUntil(
      async () => {
        const h = await fetchEdgeHealth(healthUrl);
        const ready = Boolean(h.status === 200 && h.body?.d1?.ok && h.body?.homelab?.reachable && h.body?.homelab?.ok);
        return { done: ready, value: h, snapshot: h.body };
      },
      15_000,
      1000,
      'initial homelab health',
    );
    log(
      `   PASS: d1.latest_seq=${initialHealth.body.d1.latest_seq}, homelab.last_seq=${initialHealth.body.homelab.last_seq}, vpc_latency=${initialHealth.body.homelab.latency_ms}ms`,
    );

    // -----------------------------------------------------------------------
    // 4. Primary Homelab Semantic Recall (zero keyword overlap)
    // -----------------------------------------------------------------------
    log('4. Testing primary homelab semantic recall with zero keyword overlap...');
    const primaryInput = {
      title: 'Low-Temperature Lattice Observation',
      content: 'Ferromagnetic superconductors in cryogenic cavities exhibit persistent flux pinning.',
      scope: testScope,
      memory_type: 'fact',
      tags: ['e2e-primary'],
      keywords: ['cryostat'],
      importance: 0.9,
      confidence: 0.95,
    };
    const semanticQuery = 'cold magnetic zero-resistance physics';
    assertZeroKeywordOverlap(semanticQuery, primaryInput);

    const storePrimary = await client.callTool('memory_store', primaryInput);
    assert.equal(storePrimary.data.ok, true);
    assert.equal(storePrimary.data.created, true);
    const primaryId = storePrimary.data.memory.id;
    const primarySyncSeq = storePrimary.data.memory.sync_seq;
    createdIds.add(primaryId);

    // Wait until homelab mirror catches up to primarySyncSeq so Qdrant actually indexes the vector
    await waitUntil(
      async () => {
        const h = await fetchEdgeHealth(healthUrl);
        const caughtUp =
          h.body?.homelab?.ok === true &&
          typeof h.body?.homelab?.last_seq === 'number' &&
          h.body.homelab.last_seq >= primarySyncSeq;
        return { done: caughtUp, value: h, snapshot: h.body?.homelab };
      },
      20_000,
      500,
      `homelab last_seq >= ${primarySyncSeq}`,
    );

    const primaryRecall = await client.callTool('memory_recall', {
      query: semanticQuery,
      scope: testScope,
      limit: 5,
      rerank: true,
    });
    assert.equal(primaryRecall.data.meta.backend, 'homelab_hybrid');
    assert.equal(primaryRecall.data.meta.degraded, false);
    assert.ok(
      (primaryRecall.data.meta.indexed_up_to_seq ?? 0) >= primarySyncSeq,
      `Expected indexed_up_to_seq >= ${primarySyncSeq}, got ${primaryRecall.data.meta.indexed_up_to_seq}`,
    );
    const primaryHit = primaryRecall.data.results.find((r) => r.memory.id === primaryId);
    assert.ok(
      primaryHit,
      `Zero-overlap semantic query did not find primary memory ${primaryId}. Results: ${JSON.stringify(primaryRecall.data.results.map((r) => r.memory.id))}`,
    );
    assert.equal(primaryHit.match_source, 'homelab_hybrid');

    metrics.primarySemanticRecall = {
      memoryId: primaryId,
      syncSeq: primarySyncSeq,
      storeLatencyMs: storePrimary.latencyMs,
      recallLatencyMs: primaryRecall.latencyMs,
      backend: primaryRecall.data.meta.backend,
      degraded: primaryRecall.data.meta.degraded,
      indexedUpToSeq: primaryRecall.data.meta.indexed_up_to_seq,
      score: primaryHit.score,
      rerankScore: primaryHit.rerank_score ?? null,
    };
    log(
      `   PASS: semantic recall found ${primaryId} via ${primaryRecall.data.meta.backend} in ${primaryRecall.latencyMs}ms (score=${primaryHit.score.toFixed(4)})`,
    );

    // -----------------------------------------------------------------------
    // 5. CRUD & Graph Tools (update/supersede, link, get, list, forget)
    // -----------------------------------------------------------------------
    log('5. Testing memory_store (secondary), memory_link, memory_get, memory_list, memory_update(supersede), memory_forget...');
    const storeSecondary = await client.callTool('memory_store', {
      title: 'Cavity Q-Factor Baseline',
      content: 'Niobium cavity quality factor exceeded ten billion during calibration.',
      scope: testScope,
      memory_type: 'episodic',
      tags: ['e2e-secondary'],
      keywords: ['niobium'],
      importance: 0.7,
    });
    assert.equal(storeSecondary.data.ok, true);
    const secondaryId = storeSecondary.data.memory.id;
    createdIds.add(secondaryId);

    const linkRes = await client.callTool('memory_link', {
      src_id: secondaryId,
      dst_id: primaryId,
      relation: 'derived_from',
      weight: 0.85,
    });
    assert.equal(linkRes.data.ok, true);
    assert.equal(linkRes.data.link.relation, 'derived_from');

    const getRes = await client.callTool('memory_get', {
      id: secondaryId,
      include_links: true,
    });
    assert.equal(getRes.data.found, true);
    assert.equal(getRes.data.memory.id, secondaryId);
    assert.ok(
      getRes.data.links.some((l) => l.dst_id === primaryId && l.relation === 'derived_from'),
      'memory_get missing derived_from link',
    );

    const listRes = await client.callTool('memory_list', {
      scope: testScope,
      status: 'active',
      limit: 20,
    });
    assert.equal(listRes.data.total, 2);

    const updateRes = await client.callTool('memory_update', {
      id: primaryId,
      mode: 'supersede',
      content: 'Ferromagnetic superconductors in cryogenic cavities exhibit quantized flux pinning below fifty millikelvin.',
    });
    assert.equal(updateRes.data.ok, true);
    assert.equal(updateRes.data.mode, 'supersede');
    assert.equal(updateRes.data.superseded_memory.id, primaryId);
    assert.equal(updateRes.data.superseded_memory.status, 'superseded');
    assert.equal(updateRes.data.superseded_memory.superseded_by, updateRes.data.memory.id);
    assert.equal(updateRes.data.link.relation, 'supersedes');
    const supersededNewId = updateRes.data.memory.id;
    createdIds.add(supersededNewId);

    const getOldSuperseded = await client.callTool('memory_get', { id: primaryId });
    assert.equal(getOldSuperseded.data.found, true);
    assert.equal(getOldSuperseded.data.memory.status, 'superseded');
    assert.equal(getOldSuperseded.data.memory.superseded_by, supersededNewId);

    const forgetSoft = await client.callTool('memory_forget', {
      id: secondaryId,
      hard: false,
      reason: 'e2e soft-delete verification',
    });
    assert.equal(forgetSoft.data.ok, true);
    assert.equal(forgetSoft.data.found, true);
    assert.equal(forgetSoft.data.hard, false);

    const getAfterSoftDelete = await client.callTool('memory_get', { id: secondaryId });
    assert.equal(getAfterSoftDelete.data.found, false);

    const listAfterUpdates = await client.callTool('memory_list', {
      scope: testScope,
      status: 'active',
      limit: 20,
    });
    assert.equal(listAfterUpdates.data.total, 1);
    assert.equal(listAfterUpdates.data.memories[0].id, supersededNewId);

    metrics.crudAndGraph = {
      secondaryId,
      supersededOldId: primaryId,
      supersededNewId,
      activeTotalAfterSupersedeAndSoftForget: listAfterUpdates.data.total,
    };
    log('   PASS: memory_link, memory_get, memory_list, memory_update(supersede), memory_forget(soft)');

    // -----------------------------------------------------------------------
    // 6. Live Failover & Recovery Chaos Test
    // -----------------------------------------------------------------------
    log('6. Chaos Test Step 1: Stopping memory-node on homelab...');
    await runHomelabCompose(homelabSsh, 'stop memory-node');
    memoryNodeStopped = true;

    await waitUntil(
      async () => {
        const h = await fetchEdgeHealth(healthUrl);
        return { done: h.body?.homelab?.reachable === false, value: h, snapshot: h.body?.homelab };
      },
      10_000,
      500,
      'edge /health to observe homelab unreachable',
    );
    log('   Homelab memory-node stopped and confirmed unreachable from Cloudflare edge.');

    log('   Chaos Test Step 2: Storing outage-time memory at Cloudflare edge...');
    const outageInput = {
      title: 'Beryllium Turbine Coolant Anomaly',
      content: 'During homelab disconnection, the subterranean helium coolant loop stabilized at forty-two bar.',
      scope: testScope,
      memory_type: 'episodic',
      tags: ['outage-drill'],
      keywords: ['helium', 'coolant'],
      importance: 0.95,
      confidence: 0.95,
    };
    const outageSemanticQuery = 'underground noble gas refrigeration pressure';
    assertZeroKeywordOverlap(outageSemanticQuery, outageInput);

    const outageStore = await client.callTool('memory_store', outageInput);
    assert.equal(outageStore.data.ok, true);
    assert.equal(outageStore.data.created, true);
    const outageMemoryId = outageStore.data.memory.id;
    const outageSyncSeq = outageStore.data.memory.sync_seq;
    createdIds.add(outageMemoryId);
    // Allow background waitUntil homelabIngest attempt to record failure #1 on edge isolate
    await sleep(350);

    log('   Chaos Test Step 3: Keyword recall during outage -> must fall back to cloudflare_fts_backup...');
    const outageRecall1 = await client.callTool('memory_recall', {
      query: 'helium coolant',
      scope: testScope,
      limit: 5,
    });
    assert.equal(outageRecall1.data.meta.backend, 'cloudflare_fts_backup');
    assert.equal(outageRecall1.data.meta.degraded, true);
    assert.ok(
      outageRecall1.data.results.some((r) => r.memory.id === outageMemoryId),
      `Outage recall 1 missing outage memory ${outageMemoryId}`,
    );

    log('   Chaos Test Step 4: Immediate follow-up recall -> checking circuit breaker fast fallback...');
    const outageRecall2 = await client.callTool('memory_recall', {
      query: 'subterranean helium',
      scope: testScope,
      limit: 5,
    });
    assert.equal(outageRecall2.data.meta.backend, 'cloudflare_fts_backup');
    assert.equal(outageRecall2.data.meta.degraded, true);
    assert.ok(
      outageRecall2.data.results.some((r) => r.memory.id === outageMemoryId),
      `Outage recall 2 missing outage memory ${outageMemoryId}`,
    );

    let circuitOpenRecall = outageRecall2;
    let outageRecall3 = null;
    if (!String(outageRecall2.data.meta.fallback_reason ?? '').includes('circuit breaker open')) {
      outageRecall3 = await client.callTool('memory_recall', {
        query: 'helium coolant loop',
        scope: testScope,
        limit: 5,
      });
      assert.equal(outageRecall3.data.meta.backend, 'cloudflare_fts_backup');
      assert.equal(outageRecall3.data.meta.degraded, true);
      assert.ok(outageRecall3.data.results.some((r) => r.memory.id === outageMemoryId));
      circuitOpenRecall = outageRecall3;
    }

    assert.ok(
      String(circuitOpenRecall.data.meta.fallback_reason ?? '').includes('circuit breaker open'),
      `Expected circuit breaker open fallback_reason, got: ${circuitOpenRecall.data.meta.fallback_reason}`,
    );
    assert.ok(
      circuitOpenRecall.latencyMs < CIRCUIT_FALLBACK_MAX_MS,
      `Expected circuit-open fallback latency < ${CIRCUIT_FALLBACK_MAX_MS}ms, got ${circuitOpenRecall.latencyMs}ms`,
    );
    log(
      `   PASS: outage store=${outageStore.latencyMs}ms, recall1=${outageRecall1.latencyMs}ms (${outageRecall1.data.meta.fallback_reason}), circuitOpenRecall=${circuitOpenRecall.latencyMs}ms (${circuitOpenRecall.data.meta.fallback_reason})`,
    );

    log('   Chaos Test Step 5: Restarting memory-node and polling /health until caught up...');
    const restartStartedAt = Date.now();
    await runHomelabCompose(homelabSsh, 'start memory-node');
    memoryNodeStopped = false;

    const recoveredHealth = await waitUntil(
      async () => {
        const h = await fetchEdgeHealth(healthUrl);
        const ready =
          h.status === 200 &&
          h.body?.d1?.ok === true &&
          h.body?.homelab?.reachable === true &&
          h.body?.homelab?.ok === true &&
          typeof h.body?.homelab?.last_seq === 'number' &&
          h.body.homelab.last_seq >= outageSyncSeq &&
          h.body?.circuit_breaker?.state === 'closed';
        return { done: ready, value: h, snapshot: h.body };
      },
      RECOVERY_TIMEOUT_MS,
      1000,
      `homelab recovery and last_seq >= ${outageSyncSeq}`,
    );
    const recoveryDurationMs = Date.now() - restartStartedAt;
    log(
      `   Recovered in ${recoveryDurationMs}ms: homelab.last_seq=${recoveredHealth.body.homelab.last_seq}, d1.latest_seq=${recoveredHealth.body.d1.latest_seq}, circuit=${recoveredHealth.body.circuit_breaker.state}`,
    );

    log('   Chaos Test Step 6: Zero-overlap semantic recall for outage-time memory via homelab_hybrid...');
    let postRecoveryRecall = await client.callTool('memory_recall', {
      query: outageSemanticQuery,
      scope: testScope,
      limit: 5,
      rerank: true,
    });
    let circuitWaitRetries = 0;
    while (
      postRecoveryRecall.data.meta.backend === 'cloudflare_fts_backup' &&
      String(postRecoveryRecall.data.meta.fallback_reason ?? '').includes('circuit breaker open') &&
      circuitWaitRetries < 16
    ) {
      circuitWaitRetries += 1;
      log(`   Note: isolate breaker still cooling down (${postRecoveryRecall.data.meta.fallback_reason}); probing /health and waiting 2s...`);
      await fetchEdgeHealth(healthUrl).catch(() => {});
      await sleep(2000);
      postRecoveryRecall = await client.callTool('memory_recall', {
        query: outageSemanticQuery,
        scope: testScope,
        limit: 5,
        rerank: true,
      });
    }
    assert.equal(postRecoveryRecall.data.meta.backend, 'homelab_hybrid');
    assert.equal(postRecoveryRecall.data.meta.degraded, false);
    assert.ok(
      (postRecoveryRecall.data.meta.indexed_up_to_seq ?? 0) >= outageSyncSeq,
      `Expected indexed_up_to_seq >= ${outageSyncSeq}, got ${postRecoveryRecall.data.meta.indexed_up_to_seq}`,
    );
    const recoveredHit = postRecoveryRecall.data.results.find(
      (r) => r.memory.id === outageMemoryId,
    );
    assert.ok(
      recoveredHit,
      `Post-recovery semantic query failed to find outage memory ${outageMemoryId}`,
    );
    assert.equal(recoveredHit.match_source, 'homelab_hybrid');

    metrics.chaosFailover = {
      outageMemoryId,
      outageSyncSeq,
      outageStoreLatencyMs: outageStore.latencyMs,
      outageRecall1LatencyMs: outageRecall1.latencyMs,
      outageRecall1Reason: outageRecall1.data.meta.fallback_reason,
      outageRecall2LatencyMs: outageRecall2.latencyMs,
      outageRecall2Reason: outageRecall2.data.meta.fallback_reason,
      outageRecall3LatencyMs: outageRecall3?.latencyMs ?? null,
      circuitOpenLatencyMs: circuitOpenRecall.latencyMs,
      recoveryDurationMs,
      circuitWaitRetries,
      postRecoveryRecallLatencyMs: postRecoveryRecall.latencyMs,
      postRecoveryBackend: postRecoveryRecall.data.meta.backend,
      postRecoveryDegraded: postRecoveryRecall.data.meta.degraded,
      postRecoveryIndexedUpToSeq: postRecoveryRecall.data.meta.indexed_up_to_seq,
      postRecoveryScore: recoveredHit.score,
    };
    log(
      `   PASS: post-recovery semantic recall found ${outageMemoryId} via homelab_hybrid in ${postRecoveryRecall.latencyMs}ms (score=${recoveredHit.score.toFixed(4)})`,
    );
  } finally {
    if (memoryNodeStopped) {
      log('Cleanup safety: ensuring memory-node is restarted on homelab...');
      await runHomelabCompose(homelabSsh, 'start memory-node').catch((err) => {
        console.error('Failed to restart memory-node in finally:', err);
      });
    }

    if (createdIds.size > 0) {
      log(`7. Cleaning up ${createdIds.size} synthetic test memories via hard memory_forget...`);
      const deleted = [];
      for (const id of createdIds) {
        try {
          const res = await client.callTool('memory_forget', {
            id,
            hard: true,
            reason: 'e2e cleanup',
          });
          deleted.push({ id, ok: res.data.ok, found: res.data.found });
        } catch (err) {
          deleted.push({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      metrics.cleanup.deleted = deleted;
    }
  }

  // Verify clean state for testScope across statuses
  const activeCheck = await client.callTool('memory_list', {
    scope: testScope,
    status: 'active',
    limit: 50,
  });
  const supersededCheck = await client.callTool('memory_list', {
    scope: testScope,
    status: 'superseded',
    limit: 50,
  });
  const deletedCheck = await client.callTool('memory_list', {
    scope: testScope,
    status: 'deleted',
    limit: 50,
  });
  assert.equal(activeCheck.data.total, 0, 'Expected 0 active test memories after cleanup');
  assert.equal(supersededCheck.data.total, 0, 'Expected 0 superseded test memories after cleanup');
  assert.equal(deletedCheck.data.total, 0, 'Expected 0 soft-deleted test memories after cleanup');

  const finalHealth = await waitUntil(
    async () => {
      const h = await fetchEdgeHealth(healthUrl);
      const caughtUp =
        h.body?.d1?.ok === true &&
        h.body?.homelab?.ok === true &&
        h.body?.homelab?.last_seq >= h.body?.d1?.latest_seq;
      return { done: caughtUp, value: h, snapshot: h.body };
    },
    15_000,
    500,
    'final cleanup sync catchup',
  );
  metrics.cleanup.remainingActive = activeCheck.data.total;
  metrics.cleanup.remainingSuperseded = supersededCheck.data.total;
  metrics.cleanup.remainingDeleted = deletedCheck.data.total;
  metrics.cleanup.finalD1LatestSeq = finalHealth.body.d1.latest_seq;
  metrics.cleanup.finalHomelabLastSeq = finalHealth.body.homelab.last_seq;

  log('   PASS: all synthetic test memories purged and homelab synced.');
  console.log('\nE2E_METRICS_JSON=' + JSON.stringify(metrics, null, 2));
}

main().catch((err) => {
  console.error('\n[e2e] FAILED:', err);
  process.exitCode = 1;
});
