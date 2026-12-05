# Homelab Embedding & Reranker Benchmark Report

**Host**: Homelab GPU node  
**Kernel / OS**: Linux `5.15.0-139-generic` (Ubuntu 20.04.1 LTS x86_64)  
**CPU / RAM**: 48 vCPUs (Intel Xeon E5-2678 v3 @ 2.50GHz, AVX2+FMA), 94 GiB RAM  
**GPU**: NVIDIA GeForce RTX 3090 (24,576 MiB VRAM, Driver `570.133.07`, CUDA `12.8`)  
**Container Image**: `ghcr.io/ggml-org/llama.cpp:server-cuda` (`version: 1.1.1-dev`, build `13004`, commit `a105b1924`)  
**Timestamp**: `2026-12-05T20:20:18Z` (raw telemetry in [results.json](./results.json), script in [run-bench.mjs](./run-bench.mjs))

---

## 1. Storage & Image Verification

- **Single-file BTRFS backing store**: `/mnt/storage/agent-memories/data.btrfs.img` (64 GiB sparse image; `ls -la /mnt/storage/agent-memories` contains only `data.btrfs.img`, avoiding small-file metadata churn on ext4).
- **Mount & Persistence**:
  - `df -Th /mnt/agent-memory-data` reports `/dev/loop31`, type `btrfs`, size `64G` (`3.4G` used by models, `59G` available).
  - Active mount options: `rw,noatime,compress=zstd:3,space_cache=v2`.
  - `/etc/fstab` entry: `/mnt/storage/agent-memories/data.btrfs.img /mnt/agent-memory-data btrfs loop,compress=zstd:3,noatime,space_cache=v2,nofail 0 0` (tested via `umount` + `mount /mnt/agent-memory-data`).
  - Subdirectories `/mnt/agent-memory-data/{models,qdrant,sqlite,benchmarks}` owned by the service user.
- **Downloaded Artifacts**:
  - Models (`3.4G` total in `/mnt/agent-memory-data/models/`): `Qwen3-Embedding-0.6B-Q8_0.gguf` (`610M`), `Qwen3-Embedding-0.6B-f16.gguf` (`1.2G`), `bge-reranker-v2-m3-Q8_0.gguf` (`607M`), `bge-reranker-v2-m3-FP16.gguf` (`1.1G`). All verified with `GGUF` magic headers.
  - Docker images cached on homelab: `ghcr.io/ggml-org/llama.cpp:server-cuda`, `qdrant/qdrant:latest`, `node:22-bookworm-slim`.

---

## 2. Benchmark Workload & Methodology

- **Corpus**: 50 realistic agent memory passages across 5 technical clusters (`avg_doc_tokens = 133.2` tokens per item measured via server `usage.prompt_tokens`).
- **Queries**: 5 domain queries (`avg_query_tokens = 48.8` tokens with Qwen3 asymmetric instruction prefix `"Instruct: Given a search query, retrieve relevant stored agent memories\nQuery: ..."`; `avg_pair_tokens = 213.8–217.5` tokens per query-document pair in `/v1/rerank`).
- **Isolation**: Each of the 6 configurations ran sequentially in a clean container bound strictly to `127.0.0.1:8795` (`--network host`) and removed before starting the next. Warmup requests preceded all timed runs.
- **Resource Sampling**: Peak GPU VRAM polled at `150 ms` intervals (`100 ms` during simultaneous load) via `nvidia-smi` (both system GPU delta above `54 MiB` idle desktop baseline and per-PID compute memory). Container RAM captured via `docker stats --no-stream` and `/proc/<pid>/status` (`VmHWM`/`VmRSS`).

---

## 3. Embedder Benchmark (`Qwen3-Embedding-0.6B`, 1024-dim)

Common flags: `--embedding --pooling last -c 4096 -ub 4096 -b 4096 -np 4`

| Config | Model File | Device Flags | Single p50 (ms) | Single p95 (ms) | Single p99 (ms) | Batch=1 (items/s \| tok/s) | Batch=8 (items/s \| tok/s) | Batch=32 (items/s \| tok/s) | Peak GPU VRAM (Proc \| Delta MiB) | Container RAM (`docker stats` \| `VmHWM`) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `embed-cpu-q8` | `Qwen3-Embedding-0.6B-Q8_0.gguf` | `-ngl 0 -t 16` | 329.15 | 458.34 | 605.97 | 2.38 \| 363.9 | 2.76 \| 388.5 | 2.72 \| 365.8 | 0 \| 0 | 548.8 MiB \| 1,165.4 MiB |
| `embed-gpu-q8` | `Qwen3-Embedding-0.6B-Q8_0.gguf` | `--gpus all -ngl 99` | **13.58** | **63.10** | **69.19** | 49.30 \| 7,174.6 | 71.85 \| 9,674.4 | 94.82 \| 12,740.1 | **1,568** \| **1,576** | **330.4 MiB** \| 932.5 MiB |
| `embed-gpu-fp16` | `Qwen3-Embedding-0.6B-f16.gguf` | `--gpus all -ngl 99` | 13.35 | 65.72 | 70.21 | 51.51 \| 7,495.8 | 99.31 \| 13,373.2 | 111.82 \| 15,024.2 | 2,112 \| 2,120 | 675.0 MiB \| 1,465.3 MiB |

Key observations:
- GPU Q8_0 cuts single-item p50 latency by **24.2x** (`13.58 ms` vs `329.15 ms`) and boosts batch=32 backfill throughput by **34.9x** (`94.82` vs `2.72 items/s`).
- Between GPU Q8_0 and GPU FP16, single-request p50/p95/p99 latencies are virtually identical (`13.58 ms` vs `13.35 ms` p50), while Q8_0 saves **544 MiB** VRAM (`-25.8%`) and **344.6 MiB** container RAM (`-51.1%`).

---

## 4. Reranker Benchmark (`bge-reranker-v2-m3`)

Common flags: `--reranking --pooling rank -c 2048 -ub 2048 -b 2048 -np 4`

| Config | Model File | Device Flags | 1x20 Docs p50 (ms) | 1x20 Docs p95 (ms) | 1x20 Docs p99 (ms) | 20 Docs (items/s \| tok/s) | 50 Docs (items/s \| tok/s) | Peak GPU VRAM (Proc \| Delta MiB) | Container RAM (`docker stats` \| `VmHWM`) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `rerank-cpu-q8` | `bge-reranker-v2-m3-Q8_0.gguf` | `-ngl 0 -t 16` | 8,709.52 | 11,503.27 | 11,503.27 | 2.20 \| 477.6 | 2.29 \| 489.9 | 0 \| 0 | 198.3 MiB \| 810.8 MiB |
| `rerank-gpu-q8` | `bge-reranker-v2-m3-Q8_0.gguf` | `--gpus all -ngl 99` | **150.40** | **156.81** | **159.63** | 133.46 \| 29,029.8 | 144.44 \| 31,418.0 | **702** \| **710** | **462.5 MiB** \| 1,004.6 MiB |
| `rerank-gpu-fp16` | `bge-reranker-v2-m3-FP16.gguf` | `--gpus all -ngl 99` | 149.30 | 157.26 | 160.09 | 134.41 \| 29,235.9 | 157.55 \| 34,270.5 | 974 \| 982 | 868.7 MiB \| 1,502.8 MiB |

Key observations:
- CPU-only reranking takes **8.71 s** p50 (`11.50 s` p95) for 20 documents, which is unusable behind Cloudflare Worker's `1,500 ms` VPC timeout.
- GPU Q8_0 reduces 20-doc reranking latency by **57.9x** to **150.40 ms** p50 (`159.63 ms` p99), leaving ample headroom inside the `1,500 ms` edge RPC budget even after adding embedder + Qdrant + tunnel RTT.
- GPU Q8_0 and FP16 match within ~1 ms on 20-doc p50 (`150.40 ms` vs `149.30 ms`), while Q8_0 saves **272 MiB** VRAM (`-27.9%`) and **406.2 MiB** container RAM (`-46.8%`).

---

## 5. Quality Fidelity (`Q8_0` vs `FP16`)

| Comparison | Metric | Observed Value |
| --- | --- | --- |
| Embedder `gpu-q8` vs `gpu-fp16` | Corpus mean cosine similarity (50 docs) | **0.999319** (min `0.999058`, max `0.999644`) |
| Embedder `gpu-q8` vs `gpu-fp16` | Query mean cosine similarity (5 queries) | **0.999287** |
| Embedder `gpu-q8` vs `gpu-fp16` | Top-5 retrieval set agreement | **0.9600** (96%) |
| Embedder `cpu-q8` vs `gpu-q8` | Corpus mean cosine similarity \| Top-5 agreement | `0.999694` \| `1.0000` |
| Reranker `gpu-q8` vs `gpu-fp16` (20 docs, 5 queries) | Mean Spearman $\rho$ (min) | **0.998797** (min `0.995489`) |
| Reranker `gpu-q8` vs `gpu-fp16` (20 docs, 5 queries) | Top-5 set agreement \| Exact rank match | **1.0000** (100%) \| **1.0000** (100%) |
| Reranker `gpu-q8` vs `gpu-fp16` (50 docs, 2 queries) | Mean Spearman $\rho$ (min) | **0.998079** (min `0.997215`) |
| Reranker `gpu-q8` vs `gpu-fp16` (50 docs, 2 queries) | Top-5 set agreement \| Exact rank match | **1.0000** (100%) \| **1.0000** (100%) |

---

## 6. Simultaneous VRAM & Memory Budget Check (`< 8,192 MiB`)

Measured with both `llama-embed` and `llama-rerank` running concurrently under continuous `batch=32` embedding + `50-doc` reranking stress:

| Simultaneous Pair | Embedder PID VRAM | Reranker PID VRAM | Combined Process VRAM | Peak Total GPU VRAM (inc. 54 MiB baseline) | Peak GPU Delta | Container RAM (`docker stats` sum) | Under 8,192 MiB? |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Q8_0 Pair (Recommended)** | **1,568 MiB** | **702 MiB** | **2,270 MiB** | **2,337 MiB** | **2,283 MiB** | **809.1 MiB** (`338.9` + `470.2`) | **YES** (27.7% of budget; 5,922 MiB free) |
| FP16 Pair (Alternative) | 2,112 MiB | 974 MiB | 3,086 MiB | 3,153 MiB | 3,099 MiB | 932.7 MiB (`404.2` + `528.5`) | YES (37.7% of budget) |

---

## 7. Production Recommendation

Use the **GPU Q8_0 pair** (`Qwen3-Embedding-0.6B-Q8_0.gguf` + `bge-reranker-v2-m3-Q8_0.gguf`) for production deployment in `apps/homelab/docker-compose.yml`:

- **Why Q8_0 over CPU-only**: CPU reranking takes `8,709.52 ms` p50 (exceeding the `1,500 ms` edge RPC timeout), whereas GPU Q8_0 delivers `13.58 ms` embed + `150.40 ms` 20-doc rerank p50 (`~164 ms` combined inference).
- **Why Q8_0 over FP16**: Identical interactive latency (`13.58 ms` vs `13.35 ms` embed; `150.40 ms` vs `149.30 ms` rerank), `100%` top-5 exact rank match & `0.9988` Spearman $\rho$ on the reranker, `0.9993` cosine similarity on the embedder, and **816 MiB less GPU VRAM** (`2,270 MiB` combined process VRAM vs `3,086 MiB`) with half the container RAM footprint. (FP16 remains an easy drop-in swap if pure batch backfill speed `111.8` vs `94.8 items/s` is ever prioritized.)

### Exact Recommended Models & Container Flags

1. **`llama-embed`**:
   - **Image**: `ghcr.io/ggml-org/llama.cpp:server-cuda`
   - **Volume**: `/mnt/agent-memory-data/models:/models:ro`
   - **Model**: `/models/Qwen3-Embedding-0.6B-Q8_0.gguf`
   - **Flags** (inside bridge network, port-mapped `127.0.0.1:8791:8791`):
     ```text
     -m /models/Qwen3-Embedding-0.6B-Q8_0.gguf --embedding --pooling last -c 4096 -ub 4096 -b 4096 -np 4 -ngl 99 --host 0.0.0.0 --port 8791
     ```
2. **`llama-rerank`**:
   - **Image**: `ghcr.io/ggml-org/llama.cpp:server-cuda`
   - **Volume**: `/mnt/agent-memory-data/models:/models:ro`
   - **Model**: `/models/bge-reranker-v2-m3-Q8_0.gguf`
   - **Flags** (inside bridge network, port-mapped `127.0.0.1:8792:8792`):
     ```text
     -m /models/bge-reranker-v2-m3-Q8_0.gguf --reranking --pooling rank -c 2048 -ub 2048 -b 2048 -np 4 -ngl 99 --host 0.0.0.0 --port 8792
     ```

### Critical Docker Runtime Requirement on Legacy NVIDIA Runtime Hosts

- The host `/etc/docker/daemon.json` sets `"default-runtime": "nvidia"` (`nvidia-container-runtime 3.4.0-1`), which causes Ubuntu 24.04 (`glibc 2.39`) inside `ghcr.io/ggml-org/llama.cpp:server-cuda` to crash on startup with `std::system_error: Operation not permitted` (`clone3` `EPERM`).
- **Required fix in `docker-compose.yml`**: Set `runtime: runc` alongside GPU device reservation on both `llama-embed` and `llama-rerank` (verified directly on homelab with `docker compose` v2.35.1 + RTX 3090):
  ```yaml
  runtime: runc
  deploy:
    resources:
      reservations:
        devices:
          - driver: nvidia
            count: all
            capabilities: [gpu]
  ```
- Also note: bind `--host 0.0.0.0` inside Docker bridge containers (and map `127.0.0.1:8791:8791` / `127.0.0.1:8792:8792` in Compose) so `memory-node` and loopback probes can reach them cleanly without exposing LAN ports.
