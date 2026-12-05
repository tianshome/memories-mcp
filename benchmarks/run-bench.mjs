#!/usr/bin/env node
/**
 * Homelab embedding & reranking benchmark suite for Qwen3-Embedding-0.6B and bge-reranker-v2-m3.
 *
 * Designed to run directly on a Linux GPU host against temporary Docker containers
 * running ghcr.io/ggml-org/llama.cpp:server-cuda on 127.0.0.1:8795 (and 8796 for simultaneous check).
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const IMAGE = 'ghcr.io/ggml-org/llama.cpp:server-cuda';
const MODELS_DIR = process.env.MODELS_DIR || '/mnt/agent-memory-data/models';
const RESULTS_PATH = path.resolve(process.cwd(), 'results.json');
const PORT_PRIMARY = 8795;
const PORT_SECONDARY = 8796;

// 50 realistic ~150-token memory entries (10 per topic cluster)
export const MEMORY_CORPUS = [
  // Cluster A: BTRFS, loop filesystems, Qdrant & SQLite storage (0..9)
  `In our homelab storage topology, placing hundreds of thousands of small database shards, HNSW segment indexes, and SQLite WAL segments directly on a 58 TB spinning-disk ext4 array causes severe metadata fragmentation and random-seek stalls during compaction. To isolate small-file churn while keeping a single tidy entry on the host array, we allocate a sparse 64 GiB raw image on ext4 via truncate, format it as BTRFS with zstd level 3 transparent compression, and mount it via loop with noatime, space_cache=v2, and nofail. This keeps host ext4 directory lookups constant-time, avoids inode exhaustion across unrelated archival folders, and gives SQLite and Qdrant fast compressed block allocation inside a dedicated virtual filesystem. As an added operational benefit, backing up or relocating the entire vector and SQLite state requires copying only one contiguous image file rather than traversing millions of tiny files.`,
  `When configuring Qdrant on a memory-constrained workstation backed by mechanical HDD arrays, storing full 1024-dimensional float32 dense vectors on disk alongside an in-RAM int8 scalar-quantized HNSW graph hits the sweet spot between recall latency and RAM footprint. Setting vectors_config.dense.on_disk to true keeps raw float32 vectors out of host page cache pressure, while quantization_config.scalar with type int8 and always_ram true allows fast approximate nearest neighbor traversal directly in memory followed by exact float32 rescoring or cross-encoder reranking over the top twenty-five candidates. We also keep hnsw_config.on_disk set to false so graph pointer hops never stall on spinning disk heads during bursty semantic search queries. Even with hundreds of thousands of stored memories, the quantized in-RAM graph consumes a small fraction of our 10 GiB container ceiling.`,
  `Node 22 ships with an integrated synchronous SQLite driver under node:sqlite using DatabaseSync, eliminating native C++ addon compilation failures and ABI drift inside slim Debian bookworm containers. For our local mirror database storing memory records, link metadata, and monotonic sync_seq watermarks, enabling WAL journal mode with synchronous NORMAL and a 5000 millisecond busy timeout prevents SQLITE_BUSY errors during overlapping push-ingest writes and background delta-sync pulls. Keeping the single mirror.db file on a compressed BTRFS loop volume also shrinks structured JSON metadata blobs by nearly half without noticeable CPU overhead, while keeping backup snapshots atomic and self-contained. Running periodic WAL checkpoints during idle sync windows ensures the auxiliary wal and shm files stay compact on disk.`,
  `Loopback BTRFS images mounted through /etc/fstab require careful resilience flags so an unavailable external array never blocks headless server boot or stalls systemd target initialization. Including loop, compress=zstd:3, noatime, space_cache=v2, and nofail in the mount options ensures systemd cleanly skips the mount if the underlying disk fails to come online while automatically attaching a free loop device on healthy reboots. Before writing application state into /mnt/agent-memory-data, deployment scripts should explicitly verify mountpoint status and filesystem type via df -Th rather than silently writing model weights onto the root NVMe partition. All application subdirectories such as models, qdrant, sqlite, and benchmarks must be owned by the unprivileged service user before containers mount them.`,
  `Sparse file allocation using truncate -s 64G creates a logical 64 GiB container image whose initial physical disk footprint on ext4 is only a few megabytes for BTRFS superblocks, chunk trees, and metadata headers. Unlike fixed preallocated fallocate images, sparse BTRFS images grow incrementally as dense embeddings, quantized HNSW indexes, and SQLite tables accumulate over time. Running periodic fstrim inside the mounted BTRFS directory reclaims freed extents back to the host ext4 filesystem after large vector deletions or segment merges, avoiding silent storage bloat across months of continuous autonomous agent operation without requiring offline filesystem resizing. Operators can check real physical allocation versus logical size using du -h and stat on the backing file.`,
  `For hybrid retrieval combining dense semantic embeddings with lexical BM25 matching inside Qdrant, sparse vectors configured with modifier idf and an in-memory inverted index provide fast exact-token recall without maintaining a separate Elasticsearch or Tantivy cluster. Deterministic FNV-1a 32-bit hashing maps normalized lowercase tokens after English stopword filtering into unsigned sparse indices paired with within-document term-frequency weights. Because Qdrant requires standard UUID-formatted point identifiers while our canonical D1 primary keys use 26-character Crockford Base32 ULIDs, a reversible 128-bit encoding maps every ULID bijectively to a valid UUID while preserving the original ID in payload metadata. That round-trip bijection guarantees exact point deletes and idempotent upserts across retries without secondary lookup tables.`,
  `Ext4 filesystem journaling on multi-terabyte RAID volumes prioritizes sequential streaming throughput for large media archives, historical backup tarballs, and cold VM disk snapshots. Mixing high-churn microservice directories directly into those archive mountpoints pollutes directory inodes, fragments free extents, and slows nightly rsync verification sweeps. Wrapping container state directories inside a single dedicated loopback filesystem file preserves clean administrative boundaries: backup jobs can snapshot or exclude one monolithic image file, ls -la on the host directory stays clean with a single entry, and any filesystem corruption inside the container sandbox remains strictly isolated from unrelated data archives. Keeping large archival volumes uncluttered also prevents accidental chmod or chown sweeps from touching container volumes.`,
  `During Qdrant collection initialization, creating keyword and float payload indexes on tenant_id, scope, memory_type, status, and importance transforms filtered vector searches from expensive post-filtering scans into accurate pre-filtered HNSW graph walks. Without dedicated payload indexes, queries restricted to active memories within a specific project scope can suffer severe recall collapse when archived, deleted, or superseded records dominate the global nearest neighborhood. Combining payload filtering with prefetched dense top-40 and sparse BM25 top-40 candidate lists fused via Reciprocal Rank Fusion yields consistent recall across sparse tenants and narrow project scopes alike. Every new deployment validates schema and payload index readiness on startup before accepting search traffic.`,
  `Memory footprint budgeting on shared homelab hosts requires strict per-container limits so background indexing and inference never starve colocated audio streaming, home automation, or virtualization workloads. Setting a 10 GiB mem_limit on Qdrant and a 1 GiB limit on the Node memory-node coordinator keeps total runtime stack RAM comfortably below 16 GiB while leaving over 35 GiB of host Linux page cache untouched for neighboring services. Monitoring docker stats alongside kernel VmHWM RSS helps operators detect gradual memory leaks, oversized HTTP payloads, or unbounded batch buffers well before the Linux OOM killer intervenes. Keeping memory limits explicit in Docker Compose also ensures reproducible capacity planning across server upgrades.`,
  `When migrating historical SQLite backups or loop-mounted filesystem images across Linux hosts running kernel 5.15, verifying btrfs-progs feature compatibility avoids unexpected mount failures across distributions. Modern options like space_cache=v2 and zstd level 3 transparent compression are supported natively on Ubuntu 20.04 HWE kernels and provide substantially faster mount times than legacy v1 free-space caches on volumes exceeding tens of gigabytes. Always validate persistence by running umount followed by a clean mount against the /etc/fstab entry and inspecting mount flags before declaring homelab storage provisioning complete. Checking dmesg for any BTRFS warning lines immediately after initial mount confirms clean extent tree allocation.`,

  // Cluster B: Cloudflare Workers, D1 FTS5, VPC & Circuit Breakers (10..19)
  `In a split edge-and-homelab architecture, Cloudflare Workers serves as the authenticated public MCP endpoint while delegating heavy semantic vector search and cross-encoder reranking over a private Cloudflare Workers VPC tunnel to the home GPU server. Because residential fiber links, NAT gateways, and self-hosted containers can experience transient outages or rolling restarts, the edge client enforces a tight 1500 millisecond AbortSignal timeout per homelab RPC and maintains an in-isolate circuit breaker that opens for 30 seconds after two consecutive failures, dropping subsequent outage requests cleanly to edge SQLite fallback within tens of milliseconds. Once the 30-second cooldown elapses, a single half-open probe automatically restores hybrid GPU recall as soon as the homelab node recovers.`,
  `When the homelab circuit breaker trips or the upstream GPU node returns a 5xx error, memory_recall transparently degrades to a multi-tiered D1 SQLite FTS5 backup search running entirely inside Cloudflare's global edge network. To prevent SQLite MATCH syntax exceptions on natural-language user prompts containing colons, unbalanced quotes, hyphens, asterisks, or uppercase boolean keywords like AND, OR, NOT, and NEAR, the query sanitizer strips unsafe punctuation, splits alphanumeric and underscore tokens, and builds both a strict conjunctive AND query and a relaxed disjunctive OR prefix fallback that guarantees zero runtime query crashes. Every fallback response tags meta.backend as cloudflare_fts_backup and sets degraded to true so callers know semantic ranking is temporarily offline.`,
  `Cloudflare D1 read replication and strong session consistency rely on the D1 Sessions API via env.DB.withSession() so sequential reads immediately following a write observe freshly committed rows without stale replica lag. Transactional memory writes use db.batch() to insert into the canonical memories table and simultaneously append an ordered delta record into memory_events with an auto-incrementing sync_seq watermark. That monotonically increasing sequence log allows the homelab mirror to catch up deterministically after network partitions or container restarts without missing edits, reordering deletes, or duplicating records. Maintaining D1 as the durable system of record also ensures edge backups remain authoritative even if the home server reboots unexpectedly.`,
  `External-content FTS5 virtual tables in SQLite keep full-text index storage compact by referencing columns in the backing memories table, but naive wildcard UPDATE triggers cause unnecessary write amplification whenever read telemetry increments access_count or refreshes last_accessed_at. Scoping the FTS5 update trigger strictly to AFTER UPDATE OF title, content, tags_json, keywords_json, enriched_terms guarantees that read-path salience reinforcement never rebuilds full-text inverted lists or inflates D1 write row billing during heavy agent recall bursts, reserving FTS5 re-indexing strictly for actual semantic text modifications. This simple trigger constraint eliminates hundreds of redundant index mutations during read-heavy agent sessions.`,
  `Constant-time bearer token validation in Cloudflare Workers prevents timing side-channel leaks on both public MCP client endpoints and internal homelab synchronization routes. Hashing both the incoming Authorization or X-Internal-Secret header string and the configured Worker secret with SHA-256 via Web Crypto crypto.subtle.digest produces fixed 32-byte digests that can be safely compared with crypto.subtle.timingSafeEqual regardless of token length mismatch. Rejecting unauthenticated requests immediately with HTTP 401 before opening D1 sessions or touching VPC sockets also shields database quota from automated internet scanners. Separate MCP_API_KEY and INTERNAL_SYNC_SECRET tokens isolate external client access from internal replication privileges.`,
  `Wrangler multi-account environments stall indefinitely on interactive selection prompts in automated shells unless CLOUDFLARE_ACCOUNT_ID is explicitly exported on every command and declared as account_id in wrangler.jsonc. Alongside setting account_id, configuring custom_domain routes, D1 database bindings, and vpc_services with remote set to true enables local wrangler dev sessions and production deployments to route private internal hostnames through an established cloudflared tunnel daemon without exposing residential IP addresses, managing dynamic DNS updates, or opening inbound router firewall ports. Verifying active tunnel health and VPC service IDs before worker deploy prevents broken internal routing.`,
  `Content deduplication on memory ingestion prevents chatty autonomous agents from storing identical facts repeatedly across retry loops and multi-turn tool calls. Normalizing whitespace and casing consistently before computing a Web Crypto SHA-256 hex digest yields a deterministic content_hash, enforced at the database layer by a partial unique SQLite index on (tenant_id, scope, content_hash) filtered WHERE status = 'active'. When an active duplicate arrives, the store path atomically updates metadata or timestamps and returns the existing record rather than spawning fragmented duplicate vectors. Archiving or deleting an older record immediately frees its content_hash so the same fact can be re-stored cleanly later.`,
  `Superseding outdated architectural decisions preserves full audit history while keeping active semantic recall clean and unambiguous. During a supersede update, the database layer creates a brand-new active MemoryRecord with the revised content, marks the prior record status as superseded with superseded_by pointing to the replacement ULID, records a typed supersedes edge in memory_links, and appends upsert events for both records to memory_events. One-hop link expansion during D1 FTS5 fallback search also allows connected context to surface when related nodes match keywords. Agents auditing past decisions can still fetch superseded records explicitly by ID via memory_get.`,
  `Outage-time writes committed to Cloudflare D1 while the homelab container is stopped are automatically reconciled once the homelab service restarts and regains tunnel connectivity. On startup and every 30 seconds thereafter, the homelab sync loop queries GET /internal/sync?after=last_seq, idempotently upserts newly created or modified records into Qdrant and SQLite, deletes purged records, and advances its persistent watermark sequentially. If an edge-pushed /internal/ingest request arrives with a sequence gap ahead of local last_seq, the homelab service triggers an immediate serialized catch-up pull. Using a serialized sync lock ensures background timer pulls and live ingest pushes never overwrite newer state out of order.`,
  `Type-aware recency decay and importance weighting shape final memory salience across heterogeneous agent histories over long time horizons. Ephemeral episodic logs decay rapidly over days so stale debug traces fade naturally behind recent observations, whereas canonical facts, user preferences, and procedural runbooks decay far more slowly while still incorporating last_accessed_at reinforcement when recalled repeatedly. Combining salience multipliers with Reciprocal Rank Fusion ensures high-importance architectural rules are not drowned out by verbose recent chatter during busy multi-day debugging sessions. Keeping decay curves pure inside packages/shared ensures identical scoring behavior across cloud backup and homelab rankers.`,

  // Cluster C: Embeddings, Qwen3, BGE Reranker, Quantization & VRAM (20..29)
  `Qwen3-Embedding-0.6B uses decoder-style last-token pooling rather than encoder mean pooling over sequence tokens, requiring llama-server to launch with --embedding and --pooling last to emit valid normalized 1024-dimensional dense vector representations. Furthermore, Qwen3 embedding training pairs asymmetric retrieval instructions with search queries while indexing raw documents unprefixed: search queries must prepend the exact instruction template followed by the user question, whereas stored agent memories are embedded directly as plain text without prompt prefixes so document representations remain compact and domain-neutral. Using the wrong pooling mode silently degrades retrieval accuracy even though HTTP endpoints still return 1024-dimensional arrays.`,
  `Cross-encoder reranking with bge-reranker-v2-m3 evaluates each query-document pair jointly through full bidirectional self-attention layers, catching subtle negation, semantic inversion, and multi-hop constraint satisfaction that bi-encoder cosine similarity routinely misses. Running bge-reranker-v2-m3 in llama.cpp server mode requires --reranking and --pooling rank so POST /v1/rerank returns per-document relevance scores sorted in descending order. Because cross-encoder compute scales linearly with candidate count, restricting final reranking to the top 25 RRF hybrid candidates delivers sharp precision gains within interactive latency budgets. Cross-encoder scoring also bridges subtle domain phrasing gaps between concise user questions and detailed technical postmortems.`,
  `Quantizing 0.6-billion-parameter transformer weights from 16-bit floating point to 8-bit Q8_0 GGUF roughly halves model weight memory on the GPU while typically preserving over 0.999 cosine similarity on dense embeddings and virtually identical top-k ranking order on cross-encoder rerankers. On an NVIDIA RTX 3090 with 24 GiB VRAM, co-locating both Qwen3-Embedding-0.6B and bge-reranker-v2-m3 comfortably inside an 8 GiB (8,192 MiB) combined VRAM ceiling leaves massive headroom for future generative models, desktop compositing, or concurrent local inference experiments. Lowering VRAM footprint without sacrificing ranking quality also reduces PCIe transfer startup delays during container restarts.`,
  `Configuring llama.cpp server batching parameters (-c context size, -ub physical micro-batch, -b logical batch, and -np parallel slots) strongly influences both peak VRAM reservation and throughput under concurrent requests. For an embedding service handling batches of up to 32 chunks of roughly 150 tokens each, setting -c 4096 -ub 4096 -b 4096 -np 4 lets multiple sequences process efficiently without exhausting KV-cache buffers, whereas a reranker capped at 2048 context handles 180-token query-document pairs smoothly across four parallel evaluation slots. Matching physical and logical batch sizes prevents unnecessary sequence splitting on single-memory ingestion requests.`,
  `Running transformer inference purely on host Xeon E5-2678 v3 CPUs with AVX2 and FMA (-ngl 0 -t 16) avoids GPU VRAM consumption entirely, yet suffers markedly higher tail latency on large cross-encoder batches compared to full GPU layer offloading (-ngl 99) on an RTX 3090. Benchmarking both CPU-only Q8_0 and GPU-accelerated Q8_0 and FP16 deployments across single-item p50/p95/p99 latency, multi-item batch throughput, and peak memory footprints quantifies the exact speed-versus-VRAM trade-off before locking production Docker Compose flags. Having real empirical latency numbers prevents unexpected edge 1500ms timeout breaches under heavy concurrent recall.`,
  `Evaluating quantization fidelity requires measuring vector geometry for embeddings and ranking stability for cross-encoders rather than relying solely on language-modeling perplexity. For embeddings, computing pairwise cosine similarity and top-5 nearest-neighbor retrieval overlap between Q8_0 and FP16 outputs across a diverse technical corpus verifies directional vector preservation. For rerankers, comparing top-5 document set agreement and Spearman rank correlation across multi-document candidate pools confirms that 8-bit quantization does not scramble fine-grained relevance judgments or invert borderline rankings. Verifying fidelity empirically on realistic 150-token memories ensures quantization never silently degrades recall quality.`,
  `Reciprocal Rank Fusion (RRF) merges heterogeneous retrieval signals—such as dense cosine similarity and sparse BM25 scores—without requiring fragile score calibration or normalization across disparate distributions. By summing weight divided by (k + rank) with k equal to 60 over each ranked candidate list, documents appearing near the top of both dense semantic search and exact lexical search naturally rise above single-signal outliers before being handed to the GPU cross-encoder for fine-grained joint attention scoring over the top twenty-five candidates. Qdrant executes this multi-stage prefetch fusion natively inside a single query round-trip without pulling large intermediate vectors into Node.`,
  `Asymmetric query instruction formatting significantly improves zero-shot recall on Qwen3-Embedding models when short 20-token to 30-token search prompts retrieve longer 150-token technical notes and architectural decisions. Wrapping search inputs with "Instruct: Given a search query, retrieve relevant stored agent memories\\nQuery: <text>" aligns inference with the model's contrastive training distribution, while skipping the instruction during document ingestion prevents redundant boilerplate tokens from diluting memory representations or wasting context capacity. Unit tests covering inference formatting catch accidental instruction omission before deploying query paths.`,
  `Measuring peak GPU VRAM allocation accurately during llama-server benchmarks demands polling nvidia-smi continuously throughout high-concurrency batch workloads rather than checking idle memory right after container startup. Scratch compute buffers, attention masks, and cuBLAS workspaces expand transiently when processing batch=32 embedding arrays or 50-document rerank requests, so sampling both baseline GPU usage and peak per-process compute memory ensures simultaneous embedder plus reranker deployments remain strictly inside the 8,192 MiB VRAM budget under worst-case load. Testing both containers concurrently catches cumulative CUDA context overhead missed by single-container measurements.`,
  `OpenAI-compatible /v1/embeddings and /v1/rerank HTTP endpoints exposed by ghcr.io/ggml-org/llama.cpp:server-cuda cleanly decouple application TypeScript services from fragile native C++ bindings or Python virtualenvs. Keeping downloaded GGUF weights in a read-only bind-mounted /models directory inside each llama-server container enables rapid side-by-side swaps between Q8_0 and FP16 variants merely by updating container CLI arguments and restarting the inference container without rebuilding application images or re-uploading model artifacts. Standardized HTTP health endpoints also integrate directly into Docker Compose dependency checks and /health diagnostics.`,

  // Cluster D: Production incidents, port conflicts, container networking & TLS (30..39)
  `During a postmortem on a failed multi-service container rollout, engineers discovered that binding llama-server to --host 127.0.0.1 inside an isolated Docker bridge network blocked Docker's -p loopback port forward from reaching the process inside the namespace. Inside Docker Compose bridge networks, inference containers bind 0.0.0.0 internally while restricting host exposure via 127.0.0.1:8791:8791, whereas --network host benchmark containers bind 127.0.0.1 directly on the host loopback interface without exposing service ports to LAN neighbors. Documenting this distinction avoids confusing connection-reset errors when migrating from host-mode benchmarks to Compose services.`,
  `Shared homelab servers running telephony, media streaming, database, and monitoring stacks frequently occupy standard ports like 3306, 5432, 8000, and 8080. Before provisioning new microservices or temporary benchmark containers, inspecting ss -tlnp and pinning internal services to unused high loopback ports such as 8790, 8791, 8792, 8795, and 8796 avoids silent bind collisions and prevents interfering with colocated web or message-broker workloads. Keeping all internal APIs bound strictly to 127.0.0.1 also guarantees that only the authenticated Cloudflare Tunnel can ingress from outside.`,
  `An unexpected host OOM incident traced back to an unconstrained vector indexing worker running without Docker mem_limit alongside an aggressive 48-core CPU thread pool. Because swap was disabled on the production compute host, a sudden spike in memory allocation during bulk document ingestion exhausted available page cache and triggered kernel OOM kills on neighboring media and database processes. Explicit container memory caps combined with bounded concurrency and moderate thread counts protect overall host stability during heavy backfill runs. Always checking free -h and available swapless RAM before spawning parallel inference workers prevents cascading service restarts.`,
  `Cloudflare Tunnel disconnects during residential ISP renewals rarely drop established long-lived TCP streams permanently, yet stale connection pools or half-open sockets inside Docker containers can leave internal RPC handlers stalled until request timeouts fire. Configuring Node fetch calls with explicit AbortSignal.timeout boundaries and inspecting tunnel health endpoints from the public custom domain verifies end-to-end VPC ingress integrity after every homelab redeployment, ensuring failures surface immediately in /health telemetry rather than timing out silently. Combining edge timeouts with circuit breakers prevents transient tunnel blips from blocking interactive MCP clients.`,
  `Debugging silent failures in GPU-accelerated Docker containers requires capturing exact stderr container logs whenever CUDA initialization, architecture mismatches, or unsupported pooling flags cause early exits. Older NVIDIA driver revisions or mismatched container toolkit configurations can fail cudaMalloc or tensor core kernels at startup, so automated deployment harnesses should poll container state alongside /health and surface full docker logs immediately upon non-zero exit codes or failed reranking probes. Verifying compute capability compatibility on RTX 3090 Ampere GPUs ensures CUDA kernels run cleanly without fallback errors.`,
  `Secrets management across distributed edge and homelab deployments must never check API keys or internal sync tokens into git history, commit them in Dockerfiles, or echo them into shared team chat logs. Storing homelab credentials in a root-excluded .env file with chmod 600 permissions while injecting matching edge secrets via wrangler secret put keeps transport authentication symmetric across Cloudflare Workers and homelab memory-node without leaking bearer tokens into build layers or CI artifacts. Automated pre-commit checks and tight .gitignore rules protect local developer workspaces from accidental secret exposure.`,
  `When systemd mounts a loopback image whose backing path resides on a secondary hard drive listed in /etc/fstab, mount ordering errors or missing nofail options can cause boot hangs if an array is slow to spin up. Testing storage persistence prior to application launch by unmounting and remounting solely via the fstab target catches subtle typos in mount options, device paths, or filesystem types before an unexpected host reboot leaves services writing to unmounted local directories. Adding explicit directory checks inside startup scripts catches missing mounts immediately before corrupting root storage.`,
  `Slow startup warmup on large model weights can trick naive health checks into reporting false-negative outages during rolling deployments or cold container restarts. Wait loops polling /health should allow sufficient grace time for model mmap, PCIe weight transfer to GPU VRAM, and KV-cache allocation, and verify HTTP 200 status before firing latency-sensitive benchmark requests or routing live edge traffic to the newly started inference endpoint. Performing a tiny warmup inference request during container readiness probing also eliminates cold first-request JIT overhead for live users.`,
  `Cleaning up temporary benchmark containers and freeing occupied loopback ports after hardware profiling prevents downstream Docker Compose stacks from colliding on port binds or wasting precious GPU VRAM. Wrapping each benchmark configuration in try/finally cleanup blocks with docker rm -f guarantees that crashed, timed-out, or aborted profiling runs leave zero orphaned containers, zero lingering port listeners, and zero leaked compute processes on the RTX 3090. Confirming nvidia-smi returns to baseline idle memory at the end of a benchmark suite ensures clean handoff to production deployment.`,
  `Containerized Node TypeScript services running in npm workspace monorepos must compile or bundle workspace package dependencies like @memory/shared before launching production entrypoints. Structuring the Dockerfile to copy the root workspace manifest, shared package source, and homelab service source into a reproducible build stage guarantees identical Zod v4 schema validation, FTS5 normalization, and scoring behavior across Cloudflare Workers edge isolates and the homelab Node daemon. Using slim bookworm base images keeps container footprint lean while retaining Node 22 built-in SQLite support.`,

  // Cluster E: Engineering preferences, TypeScript/ESM, testing & MCP tools (40..49)
  `User engineering preference: keep TypeScript codebases strictly ESM-compatible across both Node 20+ and Cloudflare Workers without mixing legacy CommonJS require calls or non-standard bundler hacks. All shared pure functions—including SHA-256 hashing via Web Crypto, content normalization, RRF score fusion, type-aware salience decay, and FTS5 query sanitization—should reside cleanly in packages/shared so unit tests, edge isolates, and homelab runtimes share one authoritative source of truth. Consistent ESM module resolution prevents brittle runtime import mismatches between Vitest, tsc, and Wrangler.`,
  `For MCP server integrations exposing memory_store, memory_recall, memory_get, memory_list, memory_update, memory_forget, and memory_link over Streamable HTTP, every tool input should be validated with Zod v4 schemas and return structured metadata indicating whether results came from homelab_hybrid or cloudflare_fts_backup. Transparent degraded flags and indexed_up_to_seq watermarks help autonomous clients distinguish full semantic recall from emergency edge lexical fallback. Registering MCP resources and prompts alongside the seven core tools makes the server immediately discoverable by modern agent hosts.`,
  `Automated chaos testing for distributed memory pipelines should exercise live failure and recovery rather than relying exclusively on mocked fetch stubs. Stopping the homelab memory-node container mid-test, verifying that edge writes and FTS5 keyword queries still succeed with degraded set to true, verifying circuit-breaker latency reduction, and restarting memory-node until sync catches up to confirm zero-keyword-overlap semantic recall recovers validates real-world resilience end to end. Always cleaning up synthetic test memories via memory_forget afterward leaves production storage tidy.`,
  `Benchmark documentation for hardware selection decisions works best when raw JSON telemetry and human-readable Markdown analysis sit side by side under version control in benchmarks/. Saving machine-parseable latency percentiles, batch throughput rates, peak VRAM, container RSS memory, and quality correlation metrics in results.json enables downstream verification audits, while report.md summarizes trade-offs clearly and provides concrete production Docker Compose recommendations. Reproducible standalone scripts ensure future hardware swaps can rerun identical workloads in minutes.`,
  `In Vitest unit test suites covering FTS5 query sanitizers and ranking algorithms, adversarial test vectors must explicitly exercise SQLite MATCH edge cases such as unbalanced quotation marks, colon field prefixes, hyphens, asterisks, parentheses, Unicode punctuation, and standalone boolean operators like AND, OR, NOT, and NEAR. Confirming zero syntax exceptions on pathological user prompts prevents runtime 500 errors in production D1 backup search paths. Property-style tests generating random punctuation strings further verify that query building never throws.`,
  `Maintaining crisp workspace boundaries between concurrent sub-teams prevents merge conflicts and accidental file overwrites during parallel feature delivery. Keeping benchmark scripts and reports strictly inside benchmarks/, shared schema logic inside packages/shared/, edge worker source inside apps/edge-worker/, homelab services inside apps/homelab/, and end-to-end verification tests inside test/ lets independent specialists advance and validate concurrently without stepping on each other's files. Clear ownership rules keep multi-agent collaboration predictable and fast.`,
  `When reporting latency statistics across repeated inference calls, reporting p50, p95, and p99 percentiles alongside mean and min/max reveals tail jitter caused by garbage collection pauses, OS thread scheduling, or CUDA kernel queuing that simple averages conceal. Executing warmup iterations prior to timed measurements removes one-time JIT compilation, memory pool expansion, and lazy buffer allocation spikes from steady-state production expectations. Recording exact iteration counts and corpus sizes makes latency comparisons statistically transparent.`,
  `Semantic recall tests designed to verify true embedding comprehension must use synonym queries sharing zero lexical overlap with stored target documents. For instance, querying for "cold magnetic zero-resistance physics" against a stored record describing "ferromagnetic superconductors in cryogenic cavities" guarantees that retrieval success comes from dense vector geometry and cross-encoder semantics rather than lucky exact-keyword or BM25 token matches. Pairing zero-overlap tests with exact-keyword fallback tests verifies both retrieval layers cleanly.`,
  `Evaluating batch throughput across batch sizes 1, 8, and 32 exposes the saturation point where GPU tensor cores transition from kernel-launch-bound single requests to compute-bound matrix multiplications. While single-item embedding latency drives interactive search responsiveness during live queries, batch=32 throughput determines how rapidly the homelab node can backfill or re-index thousands of historical memories after model upgrades or Qdrant rebuilds. Measuring both items per second and estimated tokens per second normalizes comparisons across variable text lengths.`,
  `Concise engineering postmortems and architectural decision records should always report directly observed hardware metrics, exact CLI flags, and verified failure modes rather than extrapolated estimates. Documenting the exact GGUF quantization filename, context flags, measured simultaneous VRAM in MiB, container RSS RAM, and quality correlation statistics gives operators an unambiguous runbook when tuning, auditing, or scaling the distributed memory service later. Precision in hardware telemetry prevents configuration drift over long-lived production clusters.`
];

// 5 realistic ~30-token queries matching Clusters A..E
export const BENCHMARK_QUERIES = [
  {
    id: 'q_storage',
    cluster: 'A',
    text: 'How should we configure a sparse compressed BTRFS loopback filesystem on ext4 to store Qdrant scalar quantized vectors and SQLite mirror files?',
    relevantIndices: [0, 1, 2, 3, 4, 5, 7, 8, 9, 6]
  },
  {
    id: 'q_edge_failover',
    cluster: 'B',
    text: 'How does the Cloudflare Worker circuit breaker gracefully degrade to sanitized D1 SQLite FTS5 backup search and reconcile events after homelab recovery?',
    relevantIndices: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]
  },
  {
    id: 'q_inference_quant',
    cluster: 'C',
    text: 'What pooling flags, instruction prompts, and Q8_0 versus FP16 VRAM and cosine fidelity trade-offs apply to Qwen3-Embedding and bge-reranker-v2-m3?',
    relevantIndices: [20, 21, 22, 23, 24, 25, 26, 27, 28, 29]
  },
  {
    id: 'q_ops_incidents',
    cluster: 'D',
    text: 'How do we prevent Docker bridge loopback binding bugs, occupied port collisions, OOM kills, and leaked GPU containers during homelab deployment?',
    relevantIndices: [30, 31, 32, 33, 34, 35, 36, 37, 38, 39]
  },
  {
    id: 'q_testing_mcp',
    cluster: 'E',
    text: 'What ESM workspace conventions, FTS5 adversarial tests, zero-overlap semantic checks, and latency percentile practices govern the MCP memory project?',
    relevantIndices: [40, 41, 42, 43, 44, 45, 46, 47, 48, 49]
  }
];

const QWEN3_QUERY_PREFIX =
  'Instruct: Given a search query, retrieve relevant stored agent memories\nQuery: ';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function execText(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8' }).trim();
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarizeLatencies(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min_ms: Number(sorted[0].toFixed(2)),
    mean_ms: Number((sum / sorted.length).toFixed(2)),
    p50_ms: Number(percentile(sorted, 50).toFixed(2)),
    p95_ms: Number(percentile(sorted, 95).toFixed(2)),
    p99_ms: Number(percentile(sorted, 99).toFixed(2)),
    max_ms: Number(sorted[sorted.length - 1].toFixed(2))
  };
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

function averageRanks(values) {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => b.v - a.v);
  const ranks = new Array(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) {
      j++;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      ranks[indexed[k].i] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

function spearmanCorrelation(scoresA, scoresB) {
  const n = scoresA.length;
  if (n < 2) return 1;
  const ranksA = averageRanks(scoresA);
  const ranksB = averageRanks(scoresB);
  const meanA = ranksA.reduce((s, r) => s + r, 0) / n;
  const meanB = ranksB.reduce((s, r) => s + r, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const xa = ranksA[i] - meanA;
    const xb = ranksB[i] - meanB;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  const denom = Math.sqrt(da * db);
  return denom === 0 ? 1 : num / denom;
}

function getGpuTotalUsedMib() {
  const out = execText('nvidia-smi', [
    '--query-gpu=memory.used',
    '--format=csv,noheader,nounits'
  ]);
  return Number(out.split('\n')[0].trim());
}

function getGpuComputeApps() {
  const out = execText('nvidia-smi', [
    '--query-compute-apps=pid,process_name,used_memory',
    '--format=csv,noheader,nounits'
  ]);
  if (!out) return [];
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [pid, name, mem] = line.split(',').map((s) => s.trim());
      return { pid: Number(pid), process_name: name, used_mib: Number(mem) };
    });
}

function getContainerPid(containerName) {
  try {
    return Number(
      execText('docker', ['inspect', '--format', '{{.State.Pid}}', containerName])
    );
  } catch {
    return null;
  }
}

function getContainerStats(containerName) {
  try {
    const line = execText('docker', [
      'stats',
      '--no-stream',
      '--format',
      '{{.MemUsage}}|{{.MemPerc}}|{{.CPUPerc}}',
      containerName
    ]);
    const [memUsage, memPerc, cpuPerc] = line.split('|');
    const usedPart = (memUsage || '').split('/')[0].trim();
    const mib = parseMemToMib(usedPart);
    return {
      raw_mem_usage: memUsage,
      used_mib: mib,
      mem_perc: memPerc,
      cpu_perc: cpuPerc
    };
  } catch (err) {
    return { error: String(err) };
  }
}

function getProcPeakRssMib(pid) {
  if (!pid) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const hwmMatch = status.match(/VmHWM:\s+(\d+)\s+kB/);
    const rssMatch = status.match(/VmRSS:\s+(\d+)\s+kB/);
    return {
      vm_hwm_mib: hwmMatch ? Number((Number(hwmMatch[1]) / 1024).toFixed(1)) : null,
      vm_rss_mib: rssMatch ? Number((Number(rssMatch[1]) / 1024).toFixed(1)) : null
    };
  } catch {
    return null;
  }
}

function parseMemToMib(str) {
  const m = String(str).match(/^([\d.]+)\s*([KMGT]?i?B)$/i);
  if (!m) return null;
  const val = Number(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === 'B') return Number((val / (1024 * 1024)).toFixed(2));
  if (unit === 'KIB' || unit === 'KB') return Number((val / 1024).toFixed(2));
  if (unit === 'MIB' || unit === 'MB') return Number(val.toFixed(2));
  if (unit === 'GIB' || unit === 'GB') return Number((val * 1024).toFixed(2));
  return null;
}

class VramSampler {
  constructor(baselineGpuMib, baselineComputePids = new Set()) {
    this.baselineGpuMib = baselineGpuMib;
    this.baselineComputePids = baselineComputePids;
    this.peakTotalGpuMib = baselineGpuMib;
    this.peakProcessMibByPid = new Map();
    this.timer = null;
  }
  sampleOnce() {
    try {
      const total = getGpuTotalUsedMib();
      if (total > this.peakTotalGpuMib) this.peakTotalGpuMib = total;
      const apps = getGpuComputeApps();
      let sumWatched = 0;
      for (const app of apps) {
        if (!this.baselineComputePids.has(app.pid)) {
          sumWatched += app.used_mib;
          const prev = this.peakProcessMibByPid.get(app.pid) || 0;
          if (app.used_mib > prev) this.peakProcessMibByPid.set(app.pid, app.used_mib);
        }
      }
      return { total, sumWatched, apps };
    } catch {
      return null;
    }
  }
  start(intervalMs = 150) {
    this.sampleOnce();
    this.timer = setInterval(() => this.sampleOnce(), intervalMs);
  }
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.sampleOnce();
    const procTotalPeakMib = [...this.peakProcessMibByPid.values()].reduce(
      (a, b) => a + b,
      0
    );
    return {
      baseline_gpu_mib: this.baselineGpuMib,
      peak_total_gpu_mib: this.peakTotalGpuMib,
      peak_delta_gpu_mib: Math.max(0, this.peakTotalGpuMib - this.baselineGpuMib),
      peak_process_vram_mib: procTotalPeakMib,
      per_pid_peak_mib: Object.fromEntries(this.peakProcessMibByPid)
    };
  }
}

function removeContainer(name) {
  try {
    execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  } catch {
    // ignore if absent
  }
}

function getContainerLogs(name) {
  try {
    return execText('docker', ['logs', '--tail', '100', name]);
  } catch (err) {
    return `failed to read logs: ${String(err)}`;
  }
}

function startLlamaContainer({ name, gpu, modelFile, extraArgs, port }) {
  removeContainer(name);
  const args = [
    'run',
    '-d',
    '--name',
    name,
    '--runtime',
    'runc',
    '--network',
    'host',
    ...(gpu ? ['--gpus', 'all'] : []),
    '-v',
    `${MODELS_DIR}:/models:ro`,
    IMAGE,
    '-m',
    `/models/${modelFile}`,
    ...extraArgs,
    '--host',
    '127.0.0.1',
    '--port',
    String(port)
  ];
  execFileSync('docker', args, { encoding: 'utf8' });
}

async function waitForHealth(port, containerName, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const running = execText('docker', [
      'inspect',
      '--format',
      '{{.State.Running}}',
      containerName
    ]);
    if (running !== 'true') {
      const logs = getContainerLogs(containerName);
      throw new Error(`Container ${containerName} exited unexpectedly:\n${logs}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(2000)
      });
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        if (!body.status || body.status === 'ok') {
          return body;
        }
      }
    } catch {
      // still booting
    }
    await sleep(500);
  }
  const logs = getContainerLogs(containerName);
  throw new Error(`Timed out waiting for ${containerName} /health:\n${logs}`);
}

async function callEmbed(port, input) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/v1/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
    signal: AbortSignal.timeout(120000)
  });
  const text = await res.text();
  const elapsedMs = performance.now() - t0;
  if (!res.ok) {
    throw new Error(`/v1/embeddings HTTP ${res.status}: ${text}`);
  }
  const json = JSON.parse(text);
  const vectors = json.data
    .sort((a, b) => a.index - b.index)
    .map((d) => d.embedding);
  return {
    elapsedMs,
    vectors,
    promptTokens: json.usage?.prompt_tokens ?? null
  };
}

async function callRerank(port, query, documents) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/v1/rerank`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query,
      documents,
      top_n: documents.length
    }),
    signal: AbortSignal.timeout(300000)
  });
  const text = await res.text();
  const elapsedMs = performance.now() - t0;
  if (!res.ok) {
    throw new Error(`/v1/rerank HTTP ${res.status}: ${text}`);
  }
  const json = JSON.parse(text);
  return {
    elapsedMs,
    results: json.results,
    promptTokens: json.usage?.prompt_tokens ?? null
  };
}

async function runEmbedderConfig(cfg) {
  const containerName = `bench-${cfg.id}`;
  const baselineGpuMib = getGpuTotalUsedMib();
  const baselinePids = new Set(getGpuComputeApps().map((a) => a.pid));
  const sampler = new VramSampler(baselineGpuMib, baselinePids);
  console.log(`\n=== Running ${cfg.id} (${cfg.modelFile}, gpu=${cfg.gpu}) ===`);

  try {
    startLlamaContainer({
      name: containerName,
      gpu: cfg.gpu,
      modelFile: cfg.modelFile,
      extraArgs: [
        '--embedding',
        '--pooling',
        'last',
        '-c',
        '4096',
        '-ub',
        '4096',
        '-b',
        '4096',
        '-np',
        '4',
        ...(cfg.gpu ? ['-ngl', '99'] : ['-ngl', '0', '-t', '16'])
      ],
      port: PORT_PRIMARY
    });

    await waitForHealth(PORT_PRIMARY, containerName);
    const pid = getContainerPid(containerName);
    sampler.start(150);

    // Warmup runs
    for (let i = 0; i < 4; i++) {
      await callEmbed(PORT_PRIMARY, MEMORY_CORPUS[i]);
    }
    await callEmbed(PORT_PRIMARY, MEMORY_CORPUS.slice(0, 8));

    // Capture full corpus + query embeddings and measure token counts
    const docVectors = [];
    const docTokenCounts = [];
    const singleLatencies = [];

    for (let i = 0; i < MEMORY_CORPUS.length; i++) {
      const r = await callEmbed(PORT_PRIMARY, MEMORY_CORPUS[i]);
      docVectors.push(r.vectors[0]);
      if (r.promptTokens != null) docTokenCounts.push(r.promptTokens);
      singleLatencies.push(r.elapsedMs);
    }

    // If GPU, continue extra single calls if needed (50 already covered by corpus loop!)
    const queryVectors = [];
    const queryTokenCounts = [];
    for (const q of BENCHMARK_QUERIES) {
      const r = await callEmbed(PORT_PRIMARY, QWEN3_QUERY_PREFIX + q.text);
      queryVectors.push(r.vectors[0]);
      if (r.promptTokens != null) queryTokenCounts.push(r.promptTokens);
    }

    const avgDocTokens =
      docTokenCounts.length > 0
        ? docTokenCounts.reduce((a, b) => a + b, 0) / docTokenCounts.length
        : 150;
    const avgQueryTokens =
      queryTokenCounts.length > 0
        ? queryTokenCounts.reduce((a, b) => a + b, 0) / queryTokenCounts.length
        : 30;

    // Batch throughput tests: batch = 1, 8, 32
    const batchThroughput = {};
    for (const batchSize of [1, 8, 32]) {
      const rounds = cfg.gpu ? (batchSize === 1 ? 30 : 12) : (batchSize === 1 ? 15 : 5);
      const batchTimes = [];
      let totalTokens = 0;
      let totalItems = 0;
      for (let r = 0; r < rounds; r++) {
        const startIdx = (r * batchSize) % MEMORY_CORPUS.length;
        const batchInputs = [];
        for (let k = 0; k < batchSize; k++) {
          batchInputs.push(MEMORY_CORPUS[(startIdx + k) % MEMORY_CORPUS.length]);
        }
        const res = await callEmbed(
          PORT_PRIMARY,
          batchSize === 1 ? batchInputs[0] : batchInputs
        );
        batchTimes.push(res.elapsedMs);
        totalItems += batchSize;
        totalTokens += res.promptTokens ?? batchSize * avgDocTokens;
      }
      const totalSec = batchTimes.reduce((a, b) => a + b, 0) / 1000;
      batchThroughput[`batch_${batchSize}`] = {
        rounds,
        batch_size: batchSize,
        mean_batch_ms: Number(((totalSec * 1000) / rounds).toFixed(2)),
        items_per_sec: Number((totalItems / totalSec).toFixed(2)),
        est_tokens_per_sec: Number((totalTokens / totalSec).toFixed(1))
      };
    }

    const dockerStats = getContainerStats(containerName);
    const procRss = getProcPeakRssMib(pid);
    const vramStats = sampler.stop();

    return {
      id: cfg.id,
      role: 'embedder',
      model_file: cfg.modelFile,
      quantization: cfg.quant,
      device: cfg.gpu ? 'gpu' : 'cpu',
      flags: cfg.gpu
        ? '--embedding --pooling last -c 4096 -ub 4096 -b 4096 -np 4 -ngl 99'
        : '--embedding --pooling last -c 4096 -ub 4096 -b 4096 -np 4 -ngl 0 -t 16',
      vector_dim: docVectors[0]?.length ?? null,
      avg_doc_tokens: Number(avgDocTokens.toFixed(1)),
      avg_query_tokens: Number(avgQueryTokens.toFixed(1)),
      single_latency_ms: summarizeLatencies(singleLatencies),
      batch_throughput: batchThroughput,
      vram_mib: vramStats,
      ram: {
        docker_stats: dockerStats,
        proc_rss: procRss
      },
      _docVectors: docVectors,
      _queryVectors: queryVectors
    };
  } catch (err) {
    const logs = getContainerLogs(containerName);
    throw new Error(`${cfg.id} failed: ${err.message}\n--- container logs ---\n${logs}`);
  } finally {
    sampler.stop();
    removeContainer(containerName);
  }
}

async function runRerankerConfig(cfg) {
  const containerName = `bench-${cfg.id}`;
  const baselineGpuMib = getGpuTotalUsedMib();
  const baselinePids = new Set(getGpuComputeApps().map((a) => a.pid));
  const sampler = new VramSampler(baselineGpuMib, baselinePids);
  console.log(`\n=== Running ${cfg.id} (${cfg.modelFile}, gpu=${cfg.gpu}) ===`);

  try {
    startLlamaContainer({
      name: containerName,
      gpu: cfg.gpu,
      modelFile: cfg.modelFile,
      extraArgs: [
        '--reranking',
        '--pooling',
        'rank',
        '-c',
        '2048',
        '-ub',
        '2048',
        '-b',
        '2048',
        '-np',
        '4',
        ...(cfg.gpu ? ['-ngl', '99'] : ['-ngl', '0', '-t', '16'])
      ],
      port: PORT_PRIMARY
    });

    await waitForHealth(PORT_PRIMARY, containerName);
    const pid = getContainerPid(containerName);
    sampler.start(150);

    // Warmup
    await callRerank(PORT_PRIMARY, BENCHMARK_QUERIES[0].text, MEMORY_CORPUS.slice(0, 10));
    await callRerank(PORT_PRIMARY, BENCHMARK_QUERIES[1].text, MEMORY_CORPUS.slice(10, 30));

    // Build 20-doc candidate sets (10 cluster docs + 10 cross-cluster distractors)
    const twentyDocSets = BENCHMARK_QUERIES.map((q, qi) => {
      const start = qi * 10;
      const docs = [];
      for (let i = 0; i < 10; i++) docs.push(MEMORY_CORPUS[start + i]);
      for (let i = 0; i < 10; i++) docs.push(MEMORY_CORPUS[(start + 12 + i * 3) % 50]);
      return { query: q.text, docs };
    });

    // Single-request latency for rerank (1 query x 20 docs)
    const single20Latencies = [];
    const saved20Scores = [];
    const rounds20 = cfg.gpu ? 30 : 10; // 5 queries x repeats
    let totalTokens20 = 0;
    for (let r = 0; r < rounds20; r++) {
      const item = twentyDocSets[r % twentyDocSets.length];
      const res = await callRerank(PORT_PRIMARY, item.query, item.docs);
      single20Latencies.push(res.elapsedMs);
      totalTokens20 += res.promptTokens ?? 20 * 180;
      if (r < twentyDocSets.length) {
        const byIndex = new Array(item.docs.length).fill(0);
        for (const hit of res.results) byIndex[hit.index] = hit.relevance_score;
        saved20Scores.push({
          query: item.query,
          byIndex,
          rankedIndices: res.results.map((h) => h.index)
        });
      }
    }

    // Batch throughput for 50 docs
    const fiftyDocLatencies = [];
    const saved50Scores = [];
    const rounds50 = cfg.gpu ? 10 : 2;
    let totalTokens50 = 0;
    for (let r = 0; r < rounds50; r++) {
      const q = BENCHMARK_QUERIES[r % BENCHMARK_QUERIES.length];
      const res = await callRerank(PORT_PRIMARY, q.text, MEMORY_CORPUS);
      fiftyDocLatencies.push(res.elapsedMs);
      totalTokens50 += res.promptTokens ?? 50 * 180;
      if (r < 2) {
        const byIndex = new Array(MEMORY_CORPUS.length).fill(0);
        for (const hit of res.results) byIndex[hit.index] = hit.relevance_score;
        saved50Scores.push({
          query: q.text,
          byIndex,
          rankedIndices: res.results.map((h) => h.index)
        });
      }
    }

    const totalSec20 = single20Latencies.reduce((a, b) => a + b, 0) / 1000;
    const totalSec50 = fiftyDocLatencies.reduce((a, b) => a + b, 0) / 1000;

    const dockerStats = getContainerStats(containerName);
    const procRss = getProcPeakRssMib(pid);
    const vramStats = sampler.stop();

    return {
      id: cfg.id,
      role: 'reranker',
      model_file: cfg.modelFile,
      quantization: cfg.quant,
      device: cfg.gpu ? 'gpu' : 'cpu',
      flags: cfg.gpu
        ? '--reranking --pooling rank -c 2048 -ub 2048 -b 2048 -np 4 -ngl 99'
        : '--reranking --pooling rank -c 2048 -ub 2048 -b 2048 -np 4 -ngl 0 -t 16',
      avg_pair_tokens: Number((totalTokens50 / (rounds50 * 50)).toFixed(1)),
      single_20docs_latency_ms: summarizeLatencies(single20Latencies),
      batch_throughput: {
        docs_20: {
          rounds: rounds20,
          batch_size: 20,
          mean_batch_ms: Number(((totalSec20 * 1000) / rounds20).toFixed(2)),
          items_per_sec: Number(((rounds20 * 20) / totalSec20).toFixed(2)),
          est_tokens_per_sec: Number((totalTokens20 / totalSec20).toFixed(1))
        },
        docs_50: {
          rounds: rounds50,
          batch_size: 50,
          mean_batch_ms: Number(((totalSec50 * 1000) / rounds50).toFixed(2)),
          items_per_sec: Number(((rounds50 * 50) / totalSec50).toFixed(2)),
          est_tokens_per_sec: Number((totalTokens50 / totalSec50).toFixed(1))
        }
      },
      vram_mib: vramStats,
      ram: {
        docker_stats: dockerStats,
        proc_rss: procRss
      },
      _saved20Scores: saved20Scores,
      _saved50Scores: saved50Scores
    };
  } catch (err) {
    const logs = getContainerLogs(containerName);
    throw new Error(`${cfg.id} failed: ${err.message}\n--- container logs ---\n${logs}`);
  } finally {
    sampler.stop();
    removeContainer(containerName);
  }
}

async function runSimultaneousVramCheck(embedModel, rerankModel) {
  const cEmbed = 'bench-simul-embed';
  const cRerank = 'bench-simul-rerank';
  const baselineGpuMib = getGpuTotalUsedMib();
  const baselinePids = new Set(getGpuComputeApps().map((a) => a.pid));
  const sampler = new VramSampler(baselineGpuMib, baselinePids);
  console.log(`\n=== Simultaneous VRAM check: ${embedModel} + ${rerankModel} ===`);

  try {
    startLlamaContainer({
      name: cEmbed,
      gpu: true,
      modelFile: embedModel,
      extraArgs: [
        '--embedding',
        '--pooling',
        'last',
        '-c',
        '4096',
        '-ub',
        '4096',
        '-b',
        '4096',
        '-np',
        '4',
        '-ngl',
        '99'
      ],
      port: PORT_PRIMARY
    });
    startLlamaContainer({
      name: cRerank,
      gpu: true,
      modelFile: rerankModel,
      extraArgs: [
        '--reranking',
        '--pooling',
        'rank',
        '-c',
        '2048',
        '-ub',
        '2048',
        '-b',
        '2048',
        '-np',
        '4',
        '-ngl',
        '99'
      ],
      port: PORT_SECONDARY
    });

    await Promise.all([
      waitForHealth(PORT_PRIMARY, cEmbed),
      waitForHealth(PORT_SECONDARY, cRerank)
    ]);

    const pidEmbed = getContainerPid(cEmbed);
    const pidRerank = getContainerPid(cRerank);
    sampler.start(100);

    // Concurrent heavy batch workload on both models simultaneously
    let rerankDone = false;
    await Promise.all([
      (async () => {
        while (!rerankDone) {
          await callEmbed(PORT_PRIMARY, MEMORY_CORPUS.slice(0, 32));
        }
      })(),
      (async () => {
        try {
          for (let i = 0; i < 6; i++) {
            await callRerank(
              PORT_SECONDARY,
              BENCHMARK_QUERIES[i % BENCHMARK_QUERIES.length].text,
              MEMORY_CORPUS
            );
          }
        } finally {
          rerankDone = true;
        }
      })()
    ]);

    const embedStats = getContainerStats(cEmbed);
    const rerankStats = getContainerStats(cRerank);
    const vramStats = sampler.stop();
    const apps = getGpuComputeApps().filter((a) => !baselinePids.has(a.pid));
    const embedVram = apps.find((a) => a.pid === pidEmbed)?.used_mib ?? null;
    const rerankVram = apps.find((a) => a.pid === pidRerank)?.used_mib ?? null;

    return {
      embed_model: embedModel,
      rerank_model: rerankModel,
      embed_pid_vram_mib: embedVram,
      rerank_pid_vram_mib: rerankVram,
      combined_process_vram_mib: vramStats.peak_process_vram_mib,
      per_pid_peak_mib: vramStats.per_pid_peak_mib,
      peak_total_gpu_mib: vramStats.peak_total_gpu_mib,
      peak_delta_gpu_mib: vramStats.peak_delta_gpu_mib,
      under_8192_mib_budget:
        vramStats.peak_total_gpu_mib < 8192 &&
        vramStats.peak_process_vram_mib < 8192,
      embed_ram: embedStats,
      rerank_ram: rerankStats
    };
  } catch (err) {
    const logs = `--- ${cEmbed} ---\n${getContainerLogs(cEmbed)}\n--- ${cRerank} ---\n${getContainerLogs(cRerank)}`;
    throw new Error(`Simultaneous VRAM check failed: ${err.message}\n${logs}`);
  } finally {
    sampler.stop();
    removeContainer(cEmbed);
    removeContainer(cRerank);
  }
}

function computeEmbeddingFidelity(q8Result, fp16Result) {
  const docCosines = q8Result._docVectors.map((v, i) =>
    cosineSimilarity(v, fp16Result._docVectors[i])
  );
  const queryCosines = q8Result._queryVectors.map((v, i) =>
    cosineSimilarity(v, fp16Result._queryVectors[i])
  );

  // Top-5 retrieval overlap for each query
  let top5OverlapSum = 0;
  for (let qi = 0; qi < BENCHMARK_QUERIES.length; qi++) {
    const topK = (qVec, dVecs) =>
      dVecs
        .map((d, idx) => ({ idx, sim: cosineSimilarity(qVec, d) }))
        .sort((a, b) => b.sim - a.sim)
        .slice(0, 5)
        .map((x) => x.idx);
    const a = new Set(topK(q8Result._queryVectors[qi], q8Result._docVectors));
    const b = topK(fp16Result._queryVectors[qi], fp16Result._docVectors);
    const hits = b.filter((idx) => a.has(idx)).length;
    top5OverlapSum += hits / 5;
  }

  return {
    corpus_mean_cosine_sim: Number(
      (docCosines.reduce((a, b) => a + b, 0) / docCosines.length).toFixed(6)
    ),
    corpus_min_cosine_sim: Number(Math.min(...docCosines).toFixed(6)),
    corpus_max_cosine_sim: Number(Math.max(...docCosines).toFixed(6)),
    query_mean_cosine_sim: Number(
      (queryCosines.reduce((a, b) => a + b, 0) / queryCosines.length).toFixed(6)
    ),
    top5_retrieval_agreement: Number(
      (top5OverlapSum / BENCHMARK_QUERIES.length).toFixed(4)
    )
  };
}

function computeRerankFidelity(q8Result, fp16Result) {
  const compareSets = (setsA, setsB) => {
    const rhos = [];
    const top5SetAgreements = [];
    const top5ExactMatches = [];
    for (let i = 0; i < setsA.length; i++) {
      rhos.push(spearmanCorrelation(setsA[i].byIndex, setsB[i].byIndex));
      const top5A = setsA[i].rankedIndices.slice(0, 5);
      const top5B = setsB[i].rankedIndices.slice(0, 5);
      const setA = new Set(top5A);
      const overlap = top5B.filter((idx) => setA.has(idx)).length / 5;
      top5SetAgreements.push(overlap);
      let exact = 0;
      for (let k = 0; k < 5; k++) if (top5A[k] === top5B[k]) exact++;
      top5ExactMatches.push(exact / 5);
    }
    const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
    return {
      queries_compared: setsA.length,
      mean_spearman_rho: Number(avg(rhos).toFixed(6)),
      min_spearman_rho: Number(Math.min(...rhos).toFixed(6)),
      top5_set_agreement: Number(avg(top5SetAgreements).toFixed(4)),
      top5_exact_rank_match: Number(avg(top5ExactMatches).toFixed(4))
    };
  };

  return {
    docs_20: compareSets(q8Result._saved20Scores, fp16Result._saved20Scores),
    docs_50: compareSets(q8Result._saved50Scores, fp16Result._saved50Scores)
  };
}

function stripPrivate(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
}

async function main() {
  const hostInfo = {
    hostname: process.env.BENCH_HOST_LABEL || 'homelab-gpu-node',
    kernel: execText('uname', ['-r']),
    gpu_name: execText('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader']),
    llama_image: IMAGE,
    corpus_size: MEMORY_CORPUS.length,
    query_count: BENCHMARK_QUERIES.length,
    timestamp: new Date().toISOString()
  };

  const embedConfigs = [
    { id: 'embed-cpu-q8', modelFile: 'Qwen3-Embedding-0.6B-Q8_0.gguf', quant: 'Q8_0', gpu: false },
    { id: 'embed-gpu-q8', modelFile: 'Qwen3-Embedding-0.6B-Q8_0.gguf', quant: 'Q8_0', gpu: true },
    { id: 'embed-gpu-fp16', modelFile: 'Qwen3-Embedding-0.6B-f16.gguf', quant: 'FP16', gpu: true }
  ];

  const rerankConfigs = [
    { id: 'rerank-cpu-q8', modelFile: 'bge-reranker-v2-m3-Q8_0.gguf', quant: 'Q8_0', gpu: false },
    { id: 'rerank-gpu-q8', modelFile: 'bge-reranker-v2-m3-Q8_0.gguf', quant: 'Q8_0', gpu: true },
    { id: 'rerank-gpu-fp16', modelFile: 'bge-reranker-v2-m3-FP16.gguf', quant: 'FP16', gpu: true }
  ];

  const embedResults = [];
  for (const cfg of embedConfigs) {
    embedResults.push(await runEmbedderConfig(cfg));
  }

  const rerankResults = [];
  for (const cfg of rerankConfigs) {
    rerankResults.push(await runRerankerConfig(cfg));
  }

  const embedQ8Gpu = embedResults.find((r) => r.id === 'embed-gpu-q8');
  const embedFp16Gpu = embedResults.find((r) => r.id === 'embed-gpu-fp16');
  const embedCpuQ8 = embedResults.find((r) => r.id === 'embed-cpu-q8');

  const rerankQ8Gpu = rerankResults.find((r) => r.id === 'rerank-gpu-q8');
  const rerankFp16Gpu = rerankResults.find((r) => r.id === 'rerank-gpu-fp16');
  const rerankCpuQ8 = rerankResults.find((r) => r.id === 'rerank-cpu-q8');

  const qualityFidelity = {
    embedder_q8_vs_fp16: computeEmbeddingFidelity(embedQ8Gpu, embedFp16Gpu),
    embedder_cpu_q8_vs_gpu_q8: computeEmbeddingFidelity(embedCpuQ8, embedQ8Gpu),
    reranker_q8_vs_fp16: computeRerankFidelity(rerankQ8Gpu, rerankFp16Gpu),
    reranker_cpu_q8_vs_gpu_q8: computeRerankFidelity(rerankCpuQ8, rerankQ8Gpu)
  };

  // Run simultaneous VRAM check for Q8_0 pair (and FP16 pair if combined individual VRAM < 7500 MiB)
  const simultaneousQ8 = await runSimultaneousVramCheck(
    'Qwen3-Embedding-0.6B-Q8_0.gguf',
    'bge-reranker-v2-m3-Q8_0.gguf'
  );

  let simultaneousFp16 = null;
  const estFp16Sum =
    (embedFp16Gpu.vram_mib.peak_process_vram_mib || 0) +
    (rerankFp16Gpu.vram_mib.peak_process_vram_mib || 0);
  if (estFp16Sum < 7800) {
    simultaneousFp16 = await runSimultaneousVramCheck(
      'Qwen3-Embedding-0.6B-f16.gguf',
      'bge-reranker-v2-m3-FP16.gguf'
    );
  }

  const output = {
    host: hostInfo,
    embedder: embedResults.map(stripPrivate),
    reranker: rerankResults.map(stripPrivate),
    quality_fidelity: qualityFidelity,
    simultaneous_vram: {
      q8_0_pair: simultaneousQ8,
      fp16_pair: simultaneousFp16
    }
  };

  fs.writeFileSync(RESULTS_PATH, JSON.stringify(output, null, 2));
  console.log(`\nSaved benchmark results to ${RESULTS_PATH}`);
  console.log(JSON.stringify(output, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('BENCHMARK FAILED:', err);
    process.exit(1);
  });
}
