import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
  MemoryForgetInputSchema,
  MemoryGetInputSchema,
  MemoryLinkInputSchema,
  MemoryListInputSchema,
  MemoryRecallInputSchema,
  MemoryStoreInputSchema,
  MemoryUpdateInputSchema,
} from "@memory/shared";
import {
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryValidationError,
} from "./db.js";
import type { EdgeWorkerEnv } from "./env.js";
import { MemoryService } from "./memory-service.js";

function jsonToolResponse(data: unknown, isError: boolean = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function createMemoryMcpServer(service: MemoryService): McpServer {
  const server = new McpServer(
    {
      name: "agent-memory-mcp",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  // -------------------------------------------------------------------------
  // 7 MCP Tools
  // -------------------------------------------------------------------------

  server.registerTool(
    "memory_store",
    {
      title: "Store Memory",
      description:
        "Persist a durable memory (fact, preference, decision, procedural, or episodic) with automatic exact-content deduplication and async vector indexing.",
      inputSchema: MemoryStoreInputSchema,
    },
    async (args) => {
      const result = await service.store(args);
      return jsonToolResponse({
        ok: true,
        created: result.created,
        deduped: result.deduped,
        memory: result.memory,
      });
    },
  );

  server.registerTool(
    "memory_recall",
    {
      title: "Recall Memories",
      description:
        "Retrieve relevant memories via homelab hybrid dense+BM25+cross-encoder search with automatic edge D1 FTS5 + graph backup failover.",
      inputSchema: MemoryRecallInputSchema,
    },
    async (args) => {
      const response = await service.recall(args);
      return jsonToolResponse({
        meta: response.meta,
        results: response.results,
      });
    },
  );

  server.registerTool(
    "memory_get",
    {
      title: "Get Memory",
      description: "Fetch a single memory by ULID along with its graph links.",
      inputSchema: MemoryGetInputSchema,
    },
    async (args) => {
      const found = await service.get(args);
      if (!found) {
        return jsonToolResponse({
          found: false,
          memory: null,
          links: [],
        });
      }
      return jsonToolResponse({
        found: true,
        memory: found.memory,
        links: found.links,
      });
    },
  );

  server.registerTool(
    "memory_list",
    {
      title: "List Memories",
      description:
        "List memories filtered by scope, type, status, tags, created_after, or updated_after with keyset cursor or offset pagination.",
      inputSchema: MemoryListInputSchema,
    },
    async (args) => {
      try {
        const result = await service.list(args);
        return jsonToolResponse(result);
      } catch (err) {
        if (err instanceof MemoryValidationError) {
          return jsonToolResponse({ ok: false, error: err.message }, true);
        }
        throw err;
      }
    },
  );

  server.registerTool(
    "memory_update",
    {
      title: "Update Memory",
      description:
        "Update a memory in place or supersede it with a new version linked by a 'supersedes' edge. Supports optional expected_sync_seq for optimistic concurrency control.",
      inputSchema: MemoryUpdateInputSchema,
    },
    async (args) => {
      try {
        const result = await service.update(args);
        return jsonToolResponse({
          ok: true,
          mode: args.mode ?? "in_place",
          memory: result.memory,
          superseded_memory: result.superseded_memory,
          link: result.link,
        });
      } catch (err) {
        if (err instanceof MemoryConflictError) {
          return jsonToolResponse(
            {
              ok: false,
              conflict: true,
              error: err.message,
              id: err.memoryId,
              expected_sync_seq: err.expectedSyncSeq,
              actual_sync_seq: err.actualSyncSeq,
            },
            true,
          );
        }
        if (
          err instanceof MemoryNotFoundError ||
          err instanceof MemoryValidationError
        ) {
          return jsonToolResponse({ ok: false, error: err.message }, true);
        }
        throw err;
      }
    },
  );

  server.registerTool(
    "memory_forget",
    {
      title: "Forget Memory",
      description:
        "Soft-delete (default) or permanently hard-delete a memory and propagate deletion to homelab search.",
      inputSchema: MemoryForgetInputSchema,
    },
    async (args) => {
      const result = await service.forget(args);
      return jsonToolResponse({
        ok: result.ok,
        found: result.found,
        hard: result.hard,
        id: args.id,
      });
    },
  );

  server.registerTool(
    "memory_link",
    {
      title: "Link Memories",
      description:
        "Create or update a directed semantic graph edge between two memories.",
      inputSchema: MemoryLinkInputSchema,
    },
    async (args) => {
      try {
        const link = await service.link(args);
        return jsonToolResponse({ ok: true, link });
      } catch (err) {
        if (
          err instanceof MemoryNotFoundError ||
          err instanceof MemoryValidationError
        ) {
          return jsonToolResponse({ ok: false, error: err.message }, true);
        }
        throw err;
      }
    },
  );

  // -------------------------------------------------------------------------
  // 3 MCP Resources
  // -------------------------------------------------------------------------

  server.registerResource(
    "memory-scopes",
    "memory://scopes",
    {
      title: "Memory Scopes",
      description: "Active memory scopes and record counts.",
      mimeType: "application/json",
    },
    async (uri) => {
      const scopes = await service.scopes();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ scopes }, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "memory-profile",
    new ResourceTemplate("memory://profile/{scope}", {
      list: async () => {
        const scopes = await service.scopes();
        if (scopes.length === 0) {
          return {
            resources: [
              {
                uri: "memory://profile/global",
                name: "Memory Profile: global",
                description: "Core preferences, decisions, and facts in scope global",
                mimeType: "application/json",
              },
            ],
          };
        }
        return {
          resources: scopes.slice(0, 20).map((s) => ({
            uri: `memory://profile/${encodeURIComponent(s.scope)}`,
            name: `Memory Profile: ${s.scope}`,
            description: `${s.count} active memories in scope ${s.scope}`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Memory Scope Profile",
      description: "High-signal profile memories for a given scope.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawScope = Array.isArray(variables.scope)
        ? variables.scope[0]
        : variables.scope;
      const scope = decodeURIComponent(rawScope ?? "global");
      const profile = await service.profile(scope);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(profile, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "memory-item",
    new ResourceTemplate("memory://item/{id}", {
      list: async () => {
        const { memories } = await service.list({
          status: "active",
          limit: 10,
          offset: 0,
        });
        if (memories.length === 0) {
          return {
            resources: [
              {
                uri: "memory://item/latest",
                name: "Latest Memory Item",
                description: "Read a memory item by ULID via memory://item/{id}",
                mimeType: "application/json",
              },
            ],
          };
        }
        return {
          resources: memories.map((m) => ({
            uri: `memory://item/${encodeURIComponent(m.id)}`,
            name: m.title || m.id,
            description: m.content.slice(0, 140),
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Memory Item",
      description: "Individual memory record and links addressed by ULID.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id)
        ? variables.id[0]
        : variables.id;
      const id = decodeURIComponent(rawId ?? "latest");
      let payload: unknown;
      if (id === "latest") {
        const { memories } = await service.list({
          status: "active",
          limit: 1,
          offset: 0,
        });
        const first = memories[0] ?? null;
        payload = first
          ? await service.get({ id: first.id, include_links: true })
          : { found: false, memory: null, links: [] };
      } else {
        const found = await service.get({ id, include_links: true });
        payload = found
          ? { found: true, memory: found.memory, links: found.links }
          : { found: false, memory: null, links: [] };
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  // -------------------------------------------------------------------------
  // 2 MCP Prompts
  // -------------------------------------------------------------------------

  server.registerPrompt(
    "session_bootstrap",
    {
      title: "Session Bootstrap",
      description:
        "Load active scope profile memories and optional task-relevant recall context at the start of an agent session.",
      argsSchema: z.object({
        scope: z
          .string()
          .optional()
          .describe("Target scope to load (defaults to global)"),
        task: z
          .string()
          .optional()
          .describe("Optional task description to recall task-specific memories"),
      }),
    },
    async ({ scope, task }) => {
      const targetScope = scope?.trim() || "global";
      const profile = await service.profile(targetScope);
      const taskRecall = task?.trim()
        ? await service.recall({
            query: task.trim(),
            scope: scope?.trim() || undefined,
            limit: 8,
            include_superseded: false,
            include_links: true,
            rerank: true,
          })
        : null;

      const sections: string[] = [
        `# Memory Session Bootstrap (scope: ${targetScope})`,
        `Profile records (${profile.memories.length} of ${profile.total} active):`,
        ...profile.memories.map(
          (m) =>
            `- [${m.memory_type}] (${m.id}) ${m.title ? `${m.title}: ` : ""}${m.content}`,
        ),
      ];

      if (taskRecall) {
        sections.push(
          "",
          `# Task-Relevant Recall (backend: ${taskRecall.meta.backend}, degraded: ${taskRecall.meta.degraded})`,
          ...taskRecall.results.map(
            (r) =>
              `- (${r.score.toFixed(3)}) [${r.memory.memory_type}] (${r.memory.id}) ${r.memory.title ? `${r.memory.title}: ` : ""}${r.memory.content}`,
          ),
        );
      }

      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: sections.join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "extract_memories",
    {
      title: "Extract Durable Memories",
      description:
        "Guide the agent to extract durable facts, preferences, decisions, and procedures from a conversation transcript and save them with memory_store / memory_link.",
      argsSchema: z.object({
        transcript: z
          .string()
          .min(1)
          .describe("Conversation or working notes to distill into memories"),
        scope: z
          .string()
          .optional()
          .describe("Target scope for extracted memories (defaults to global)"),
      }),
    },
    async ({ transcript, scope }) => {
      const targetScope = scope?.trim() || "global";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Extract durable, reusable memories from the following transcript into scope "${targetScope}".`,
                "",
                "Rules:",
                "1. Classify each item as one of: fact, preference, decision, procedural, episodic.",
                "2. Ignore transient chatter; assign importance (0.0-1.0) and concise title + tags + keywords.",
                "3. Before storing something that updates or replaces an existing rule/decision, use memory_recall to check for prior records and call memory_update(mode='supersede') if replacing an existing memory.",
                "4. Persist new memories via memory_store and connect related entries with memory_link.",
                "",
                "Transcript:",
                transcript,
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}

export function handleMcpRequest(
  request: Request,
  env: EdgeWorkerEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const handler = createMcpHandler(
    () => createMemoryMcpServer(new MemoryService(env, ctx)),
    {
      route: "/mcp",
      allowedOriginHostnames: "*",
    },
  );
  return handler(request, env, ctx);
}
