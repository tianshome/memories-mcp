#!/usr/bin/env node
/**
 * dream-sync.mjs — Helper CLI for the AGY "dream" nightly memory consolidation workflow.
 *
 * Subcommands:
 *   export    Materialize memories (+ links) as grep-friendly Markdown & JSONL into /dev/shm/agy-dream
 *   sessions  Distill recent AGY conversation transcripts (transcript.jsonl) into compact Markdown
 *   apply     Apply a JSON batch mutation plan via POST /internal/batch (chunked <= 50 ops)
 *   cleanup   Remove the temporary dream workspace
 */

import { createRequire } from "node:module";
import { existsSync, statSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_OUT_DIR = process.env.DREAM_OUT_DIR ?? "/dev/shm/agy-dream";
const DEFAULT_MIRROR_DB =
  process.env.HOMELAB_MIRROR_DB ?? "/mnt/agent-memory-data/sqlite/mirror.db";

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function parseDurationOrTimestamp(raw) {
  if (!raw || raw === true) return undefined;
  const s = String(raw).trim();
  const rel = /^(\d+)\s*([smhd])$/i.exec(s);
  if (rel) {
    const amount = Number.parseInt(rel[1], 10);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === "s"
        ? 1000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
    return Date.now() - amount * mult;
  }
  if (/^\d{10,13}$/.test(s)) {
    const n = Number.parseInt(s, 10);
    return s.length <= 10 ? n * 1000 : n;
  }
  const iso = Date.parse(s);
  if (Number.isFinite(iso)) return iso;
  throw new Error(`Cannot parse duration/timestamp: "${s}" (use e.g. 24h, 7d, epoch ms, or ISO-8601)`);
}

function safePathSegment(raw) {
  return (
    String(raw || "global")
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^\.+/, "_")
      .slice(0, 80) || "global"
  );
}

function assertSafeOutDir(outDir, allowAnyPath) {
  const resolved = path.resolve(outDir);
  if (resolved === "/" || resolved === os.homedir()) {
    throw new Error(`Refusing unsafe output directory: ${resolved}`);
  }
  if (!allowAnyPath) {
    const forbidden = (process.env.DREAM_FORBIDDEN_PATHS ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    for (const prefix of forbidden) {
      const resolvedPrefix = path.resolve(prefix);
      if (resolved === resolvedPrefix || resolved.startsWith(`${resolvedPrefix}${path.sep}`)) {
        throw new Error(
          `Refusing to materialize small files under forbidden path ${resolvedPrefix} (${resolved}). ` +
            `Use /dev/shm/agy-dream (RAM tmpfs) or pass --allow-any-path.`,
        );
      }
    }
  }
  return resolved;
}

async function loadConfigValue(keyName, explicitSecretsPath, required = true) {
  if (process.env[keyName]?.trim()) {
    return process.env[keyName].trim();
  }
  const candidates = [];
  if (explicitSecretsPath) {
    candidates.push(path.resolve(explicitSecretsPath));
  }
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(dir, ".env.secrets"));
    candidates.push(path.join(dir, ".env"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  candidates.push(path.join(xdgConfigHome, "agy-memory", ".env.secrets"));
  candidates.push(path.join(os.homedir(), "memories-mcp", ".env.secrets"));
  candidates.push(path.join(os.homedir(), "memory-distributed", ".env.secrets"));
  candidates.push(
    path.join(os.homedir(), ".gemini", "config", "plugins", "agent-memory", ".env.secrets"),
  );
  candidates.push(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", ".env.secrets"),
  );
  candidates.push(path.join(os.homedir(), "agent-memory", ".env"));

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const content = await readFile(filePath, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq === -1) continue;
        if (trimmed.slice(0, eq).trim() !== keyName) continue;
        let val = trimmed.slice(eq + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (val) return val;
      }
    } catch {
      // Ignore unreadable candidate files
    }
  }
  if (!required) {
    return undefined;
  }
  throw new Error(
    `${keyName} not found in environment or .env.secrets. Set ${keyName} or pass --secrets <path>.`,
  );
}

async function loadSecret(keyName, explicitSecretsPath) {
  return loadConfigValue(keyName, explicitSecretsPath, true);
}

async function resolveBaseUrl(flags) {
  const raw =
    typeof flags["base-url"] === "string" && flags["base-url"].trim()
      ? flags["base-url"].trim()
      : await loadConfigValue("MEMORY_BASE_URL", flags.secrets, true);
  return String(raw).replace(/\/+$/, "");
}

function yamlScalar(val) {
  if (val === null || val === undefined) return "null";
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return JSON.stringify(String(val));
}

function renderMemoryMarkdown(memory, links) {
  const lines = [
    "---",
    `id: ${yamlScalar(memory.id)}`,
    `sync_seq: ${Number(memory.sync_seq ?? 0)}`,
    `tenant_id: ${yamlScalar(memory.tenant_id ?? "default")}`,
    `scope: ${yamlScalar(memory.scope ?? "global")}`,
    `memory_type: ${yamlScalar(memory.memory_type)}`,
    `status: ${yamlScalar(memory.status)}`,
    `importance: ${Number(memory.importance ?? 0.5)}`,
    `confidence: ${Number(memory.confidence ?? 0.9)}`,
    `tags: ${JSON.stringify(memory.tags ?? [])}`,
    `keywords: ${JSON.stringify(memory.keywords ?? [])}`,
    `enriched_terms: ${yamlScalar(memory.enriched_terms ?? "")}`,
    `superseded_by: ${yamlScalar(memory.superseded_by ?? null)}`,
    `created_at: ${Number(memory.created_at ?? 0)}`,
    `updated_at: ${Number(memory.updated_at ?? 0)}`,
    `updated_iso: ${yamlScalar(memory.updated_at ? new Date(memory.updated_at).toISOString() : null)}`,
    `expires_at: ${yamlScalar(memory.expires_at ?? null)}`,
  ];
  if (links.length > 0) {
    lines.push("links:");
    for (const l of links) {
      const dir = l.src_id === memory.id ? `-> ${l.dst_id}` : `<- ${l.src_id}`;
      lines.push(`  - ${yamlScalar(`${l.relation} (${l.weight}) ${dir}`)}`);
    }
  } else {
    lines.push("links: []");
  }
  lines.push("---", "");
  if (memory.title) {
    lines.push(`# ${memory.title}`, "");
  }
  lines.push(memory.content ?? "", "");
  return lines.join("\n");
}

async function fetchEdgeExport(baseUrl, secret, opts) {
  const memories = [];
  const linkMap = new Map();
  let cursor = null;
  let latestSeq = 0;

  do {
    const url = new URL(`${baseUrl}/internal/export`);
    url.searchParams.set("status", opts.status);
    url.searchParams.set("limit", "500");
    url.searchParams.set("include_links", "true");
    if (opts.scope) url.searchParams.set("scope", opts.scope);
    if (opts.tenantId) url.searchParams.set("tenant_id", opts.tenantId);
    if (opts.updatedAfter !== undefined) {
      url.searchParams.set("updated_after", String(opts.updatedAfter));
    }
    if (opts.createdAfter !== undefined) {
      url.searchParams.set("created_after", String(opts.createdAfter));
    }
    if (cursor) url.searchParams.set("cursor", cursor);

    const res = await fetch(url.toString(), {
      headers: { "X-Internal-Secret": secret },
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`GET /internal/export failed (${res.status}): ${body}`);
    }
    const page = await res.json();
    memories.push(...(page.memories ?? []));
    for (const link of page.links ?? []) {
      linkMap.set(`${link.src_id}|${link.dst_id}|${link.relation}`, link);
    }
    latestSeq = Math.max(latestSeq, Number(page.latest_seq ?? 0));
    cursor = page.has_more ? page.next_cursor : null;
  } while (cursor);

  return { memories, links: [...linkMap.values()], latestSeq };
}

function readMirrorExport(mirrorDbPath, opts) {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(mirrorDbPath, { readOnly: true });
  try {
    const seqRow = db
      .prepare("SELECT last_seq FROM sync_state WHERE id = 1")
      .get();
    const latestSeq = Number(seqRow?.last_seq ?? 0);
    const rows = db
      .prepare("SELECT payload_json, status, scope, updated_at FROM memories_mirror ORDER BY id ASC")
      .all();

    const memories = [];
    for (const row of rows) {
      let rec;
      try {
        rec = JSON.parse(row.payload_json);
      } catch {
        continue;
      }
      if (opts.status !== "all" && rec.status !== opts.status) continue;
      if (opts.status === "all" && rec.status === "deleted") continue;
      if (opts.scope && rec.scope !== opts.scope) continue;
      if (opts.tenantId && rec.tenant_id !== opts.tenantId) continue;
      if (opts.updatedAfter !== undefined && rec.updated_at < opts.updatedAfter) continue;
      if (opts.createdAfter !== undefined && rec.created_at < opts.createdAfter) continue;
      memories.push(rec);
    }
    return { memories, links: [], latestSeq };
  } finally {
    db.close();
  }
}

async function cmdExport(flags) {
  const outDir = assertSafeOutDir(flags.out ?? DEFAULT_OUT_DIR, Boolean(flags["allow-any-path"]));
  const source = String(flags.source ?? "edge");
  const opts = {
    status: String(flags.status ?? "active"),
    scope: typeof flags.scope === "string" ? flags.scope : undefined,
    tenantId: typeof flags["tenant-id"] === "string" ? flags["tenant-id"] : undefined,
    updatedAfter: parseDurationOrTimestamp(flags["updated-after"]),
    createdAfter: parseDurationOrTimestamp(flags["created-after"]),
  };

  let data;
  if (source === "mirror") {
    const mirrorPath = String(flags["mirror-db"] ?? DEFAULT_MIRROR_DB);
    data = readMirrorExport(mirrorPath, opts);
  } else if (source === "edge") {
    const baseUrl = await resolveBaseUrl(flags);
    const secret = await loadSecret("INTERNAL_SYNC_SECRET", flags.secrets);
    data = await fetchEdgeExport(baseUrl, secret, opts);
  } else {
    throw new Error(`Unknown --source "${source}" (expected "edge" or "mirror")`);
  }

  const memoriesDir = path.join(outDir, "memories");
  if (flags.clean) {
    await rm(memoriesDir, { recursive: true, force: true });
  }
  await mkdir(memoriesDir, { recursive: true });

  const linksById = new Map();
  for (const link of data.links) {
    for (const id of [link.src_id, link.dst_id]) {
      if (!linksById.has(id)) linksById.set(id, []);
      linksById.get(id).push(link);
    }
  }

  const indexLines = [];
  for (const memory of data.memories) {
    const memLinks = linksById.get(memory.id) ?? [];
    const targetDir = path.join(
      memoriesDir,
      safePathSegment(memory.scope),
      safePathSegment(memory.memory_type),
    );
    await mkdir(targetDir, { recursive: true });
    const filePath = path.join(targetDir, `${safePathSegment(memory.id)}.md`);
    await writeFile(filePath, renderMemoryMarkdown(memory, memLinks), "utf8");
    indexLines.push(
      JSON.stringify({
        id: memory.id,
        sync_seq: memory.sync_seq,
        scope: memory.scope,
        memory_type: memory.memory_type,
        status: memory.status,
        importance: memory.importance,
        title: memory.title,
        tags: memory.tags,
        keywords: memory.keywords,
        updated_at: memory.updated_at,
        file: path.relative(outDir, filePath),
        links: memLinks,
      }),
    );
  }

  await writeFile(
    path.join(outDir, "index.jsonl"),
    indexLines.join("\n") + (indexLines.length ? "\n" : ""),
    "utf8",
  );
  const state = {
    exported_at: Date.now(),
    exported_iso: new Date().toISOString(),
    source,
    out_dir: outDir,
    latest_seq: data.latestSeq,
    memory_count: data.memories.length,
    link_count: data.links.length,
    filters: opts,
  };
  await writeFile(
    path.join(outDir, "state.json"),
    JSON.stringify(state, null, 2) + "\n",
    "utf8",
  );
  console.log(JSON.stringify(state, null, 2));
}

function extractTextFromEntry(entry) {
  if (!entry || typeof entry !== "object") return null;

  const entryType = typeof entry.type === "string" ? entry.type.toUpperCase() : "";
  const entrySource = typeof entry.source === "string" ? entry.source.toUpperCase() : "";
  const ts = entry.created_at ?? entry.timestamp ?? null;

  // Native AGY transcript.jsonl schema:
  // - User turns: { type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>..." }
  // - Assistant replies: { type: "PLANNER_RESPONSE", content: "..." } (skip tool-only steps & GENERIC tool outputs)
  if (entryType === "GENERIC") {
    return null;
  }

  let normRole = null;
  if (entryType === "USER_INPUT") {
    if (entrySource && entrySource !== "USER_EXPLICIT") return null;
    normRole = "USER";
  } else if (entryType === "PLANNER_RESPONSE") {
    normRole = "ASSISTANT";
  } else {
    const role = entry.role ?? entry.author ?? entry.sender ?? null;
    if (role && ["user", "assistant", "model"].includes(String(role).toLowerCase())) {
      normRole = String(role).toLowerCase() === "user" ? "USER" : "ASSISTANT";
    }
  }

  if (!normRole) {
    return null;
  }

  let text = "";
  if (typeof entry.content === "string") {
    text = entry.content;
  } else if (typeof entry.text === "string") {
    text = entry.text;
  } else if (typeof entry.message === "string") {
    text = entry.message;
  } else if (Array.isArray(entry.parts)) {
    text = entry.parts
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
  } else if (Array.isArray(entry.content)) {
    text = entry.content
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
  }

  text = text.trim();
  if (!text) return null;
  // Strip AGY metadata wrapper blocks from USER_INPUT while preserving the actual prompt
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .replace(/<\/?USER_REQUEST>/g, "")
    .trim();
  if (!text) return null;
  if (text.length > 3000) {
    text = text.slice(0, 3000) + "\n...[truncated]";
  }
  return { role: normRole, text, timestamp: ts };
}

async function cmdSessions(flags) {
  const outDir = assertSafeOutDir(flags.out ?? DEFAULT_OUT_DIR, Boolean(flags["allow-any-path"]));
  const sinceMs = parseDurationOrTimestamp(flags.since ?? "24h");
  const excludeId = typeof flags["exclude-id"] === "string" ? flags["exclude-id"] : null;
  const maxChars = Number.parseInt(String(flags["max-chars"] ?? "60000"), 10);

  const brainDirs = [];
  if (typeof flags["brain-dir"] === "string") {
    brainDirs.push(path.resolve(flags["brain-dir"]));
  } else {
    for (const rel of [
      path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
      path.join(os.homedir(), ".gemini", "antigravity", "brain"),
    ]) {
      if (existsSync(rel)) brainDirs.push(rel);
    }
  }

  const sessionsOut = path.join(outDir, "sessions");
  if (flags.clean) {
    await rm(sessionsOut, { recursive: true, force: true });
  }
  await mkdir(sessionsOut, { recursive: true });

  const exported = [];
  for (const brainDir of brainDirs) {
    let entries;
    try {
      entries = await readdir(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const convId = dirent.name;
      if (excludeId && convId === excludeId) continue;

      const transcriptPath = path.join(
        brainDir,
        convId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      if (!existsSync(transcriptPath)) continue;

      const st = await stat(transcriptPath);
      if (sinceMs !== undefined && st.mtimeMs < sinceMs) continue;

      const raw = await readFile(transcriptPath, "utf8");
      const turns = [];
      let totalChars = 0;
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const extracted = extractTextFromEntry(parsed);
        if (!extracted) continue;
        if (totalChars + extracted.text.length > maxChars) {
          turns.push({ role: "SYSTEM", text: "[session truncated at max-chars]", timestamp: null });
          break;
        }
        turns.push(extracted);
        totalChars += extracted.text.length;
      }

      if (turns.length === 0) continue;

      const mdLines = [
        "---",
        `conversation_id: ${yamlScalar(convId)}`,
        `source_transcript: ${yamlScalar(transcriptPath)}`,
        `mtime_iso: ${yamlScalar(new Date(st.mtimeMs).toISOString())}`,
        `turn_count: ${turns.length}`,
        "---",
        "",
        `# Session ${convId}`,
        "",
      ];
      for (const t of turns) {
        mdLines.push(`## ${t.role}${t.timestamp ? ` (${t.timestamp})` : ""}`, "", t.text, "");
      }
      const outPath = path.join(sessionsOut, `${safePathSegment(convId)}.md`);
      await writeFile(outPath, mdLines.join("\n"), "utf8");
      exported.push({
        conversation_id: convId,
        mtime_iso: new Date(st.mtimeMs).toISOString(),
        turn_count: turns.length,
        file: path.relative(outDir, outPath),
      });
    }
  }

  const summary = {
    extracted_at: new Date().toISOString(),
    since_iso: sinceMs ? new Date(sinceMs).toISOString() : null,
    brain_dirs: brainDirs,
    session_count: exported.length,
    sessions: exported,
  };
  await writeFile(
    path.join(outDir, "sessions-index.json"),
    JSON.stringify(summary, null, 2) + "\n",
    "utf8",
  );
  console.log(JSON.stringify(summary, null, 2));
}

async function cmdApply(positional, flags) {
  const planPath = positional[1];
  if (!planPath) {
    throw new Error("Usage: dream-sync.mjs apply <plan.json> [--dry-run] [--chunk-size 50]");
  }
  const raw = await readFile(path.resolve(planPath), "utf8");
  const plan = JSON.parse(raw);
  if (!Array.isArray(plan.operations) || plan.operations.length === 0) {
    throw new Error("Plan JSON must contain a non-empty `operations` array.");
  }

  const chunkSize = Math.min(
    50,
    Math.max(1, Number.parseInt(String(flags["chunk-size"] ?? "50"), 10)),
  );
  const opCounts = {};
  for (const op of plan.operations) {
    opCounts[op.op ?? "unknown"] = (opCounts[op.op ?? "unknown"] ?? 0) + 1;
  }

  if (flags["dry-run"]) {
    console.log(
      JSON.stringify(
        {
          dry_run: true,
          plan_file: path.resolve(planPath),
          total_operations: plan.operations.length,
          chunks: Math.ceil(plan.operations.length / chunkSize),
          op_counts: opCounts,
        },
        null,
        2,
      ),
    );
    return;
  }

  const baseUrl = await resolveBaseUrl(flags);
  const secret = await loadSecret("INTERNAL_SYNC_SECRET", flags.secrets);

  const aggregate = {
    ok: true,
    processed: 0,
    succeeded: 0,
    failed: 0,
    conflicts: 0,
    pushed_events: 0,
    conflict_items: [],
    failed_items: [],
    results: [],
  };

  for (let start = 0; start < plan.operations.length; start += chunkSize) {
    const slice = plan.operations.slice(start, start + chunkSize);
    const res = await fetch(`${baseUrl}/internal/batch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": secret,
      },
      body: JSON.stringify({
        ...(plan.tenant_id ? { tenant_id: plan.tenant_id } : {}),
        operations: slice,
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`POST /internal/batch failed (${res.status}) at offset ${start}: ${body}`);
    }
    const chunkRes = await res.json();
    aggregate.processed += chunkRes.processed ?? 0;
    aggregate.succeeded += chunkRes.succeeded ?? 0;
    aggregate.failed += chunkRes.failed ?? 0;
    aggregate.conflicts += chunkRes.conflicts ?? 0;
    aggregate.pushed_events += chunkRes.pushed_events ?? 0;
    if (!chunkRes.ok) aggregate.ok = false;

    for (const item of chunkRes.results ?? []) {
      const globalItem = { ...item, index: start + item.index };
      aggregate.results.push(globalItem);
      if (globalItem.conflict) aggregate.conflict_items.push(globalItem);
      else if (!globalItem.ok) aggregate.failed_items.push(globalItem);
    }
  }

  console.log(JSON.stringify(aggregate, null, 2));
  if (!aggregate.ok) {
    process.exitCode = 1;
  }
}

async function cmdCleanup(flags) {
  const outDir = assertSafeOutDir(flags.out ?? DEFAULT_OUT_DIR, Boolean(flags["allow-any-path"]));
  if (!existsSync(outDir)) {
    console.log(JSON.stringify({ cleaned: false, reason: "Directory does not exist", out_dir: outDir }));
    return;
  }
  const st = statSync(outDir);
  if (!st.isDirectory()) {
    throw new Error(`Not a directory: ${outDir}`);
  }
  await rm(outDir, { recursive: true, force: true });
  console.log(JSON.stringify({ cleaned: true, out_dir: outDir }));
}

function printHelp() {
  console.log(`dream-sync.mjs — AGY nightly memory consolidation helper

Commands:
  export   [--out /dev/shm/agy-dream] [--source edge|mirror] [--status active|all]
           [--scope <scope>] [--updated-after 24h|epoch|iso] [--clean] [--secrets <path>]
  sessions [--out /dev/shm/agy-dream] [--since 24h] [--brain-dir <path>] [--exclude-id <conv-id>] [--clean]
  apply    <plan.json> [--dry-run] [--chunk-size 50] [--base-url <url>] [--secrets <path>]
  cleanup  [--out /dev/shm/agy-dream]
`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }
  if (cmd === "export") return cmdExport(flags);
  if (cmd === "sessions") return cmdSessions(flags);
  if (cmd === "apply") return cmdApply(positional, flags);
  if (cmd === "cleanup") return cmdCleanup(flags);
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`[dream-sync] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
