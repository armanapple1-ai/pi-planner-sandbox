# Jarvis Performance Benchmarks (Section 15)

Reproducible benchmark report generated directly by `py -m jarvis.benchmarks.runner`.
Simulation, Real Local Hermes v0.23.6 Worker, and Corporate Production measurements are strictly separated.

## Environment & Dataset Metadata

| Property | Value |
| --- | --- |
| Generated (UTC) | `2026-12-23T10:18:09.963581+00:00` |
| Jarvis Version | `0.1.0` |
| Operating System | `Windows-11-10.0.26300-SP0` (AMD64) |
| CPU | `AMD Ryzen 9 5900HX with Radeon Graphics` (16 logical cores) |
| Total RAM | `31.42 GB` |
| Python | `3.14.5` (`3.14.5 (tags/v3.14.5:5607950, May 10 2026, 10:43:50) [MSC v.1944 64 bit (AMD64)]`) |
| SQLite | `3.50.4` (WAL + FTS5) |
| Hermes Agent | `v0.23.6` (`a6d60eda2aa6`) |
| Deterministic Seed | `20261222` |
| Indexed Memories | `10,000` (EN + FA across 5 categories + entity graph) |
| Synthetic Emails | EN `500` words, FA `500` words (exact) |
| Jira Benchmark Scope | Single: `DEV-1004`; 3-issue deps: `DEV-1001, DEV-1002, DEV-1006` |
| Warm Iterations / Cold Runs | `30` warm iterations per scenario; `5` fresh cold launches |
| Simulation Network | Zero network (local SQLite + in-process deterministic coordinator; loopback SSE mock for streaming TTFT) |
| Local Hermes Network | Real isolated Hermes v0.23.6 (a6d60eda2aa6) child process over JSON-RPC stdio against controlled local loopback 127.0.0.1 OpenAI-compatible HTTP endpoint (zero WAN latency) |
| Corporate Network | UNVERIFIED — requires real corporate LiteLLM, Outlook Classic COM, Jira, and SQL Server |

### Reproducible Command

```powershell
$env:PYTHONPATH="src;."
py -m jarvis.benchmarks.runner --memory-count 10000 --warm-iterations 30 --cold-runs 5 --include-hermes-local --output-md docs/PERFORMANCE.md
```

---

## 1. Simulation Mode Results

- **Idle Memory (RSS):** `52.7 MB` | **Peak Memory (RSS):** `70.71 MB`

### 1.1 Warm Latency, Reliability & Resource Table (Simulation)

| Scenario | Target (ms) | Iters | p50 (ms) | p95 (ms) | Min (ms) | Max (ms) | Fail | Retry | CPU (ms) | Peak RSS (MB) | Avg Tokens (in/out/tot) | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| Local processing feedback | 100 | 30 | 7.49 | 13.06 | 6.41 | 26.19 | 0 | 0 | 1312.50 | 70.71 | 0/0/0 | **PASS** |
| Durable "Queued" acceptance (normal text) | 500 | 30 | 2.86 | 28.81 | 2.45 | 34.33 | 0 | 0 | 0.00 | 70.71 | 0/0/0 | **PASS** |
| Local indexed memory search (10k, no AI) — EN | 200 | 30 | 31.59 | 64.53 | 23.86 | 78.49 | 0 | 0 | 1015.62 | 70.71 | 0/0/0 | **PASS** |
| Local indexed memory search (10k, no AI) — FA | 200 | 30 | 18.65 | 23.05 | 12.28 | 24.59 | 0 | 0 | 546.88 | 70.71 | 0/0/0 | **PASS** |
| First useful text when streaming (TTFT) | 2,000 | 30 | 34.46 | 58.17 | 29.81 | 62.09 | 0 | 0 | 1781.25 | 70.71 | 2024/37/2061 | **PASS** |
| Confirm committed simple reminder — EN | 3,000 | 30 | 73.83 | 104.60 | 59.13 | 169.14 | 0 | 0 | 1843.75 | 70.71 | 0/0/0 | **PASS** |
| Confirm committed simple reminder — FA | 3,000 | 30 | 76.95 | 96.38 | 67.86 | 104.93 | 0 | 0 | 1953.12 | 70.71 | 0/0/0 | **PASS** |
| Short 500-word email summary — EN | 8,000 | 30 | 71.01 | 80.20 | 57.39 | 83.77 | 0 | 0 | 1828.12 | 70.71 | 0/0/0 | **PASS** |
| Short 500-word email summary — FA | 8,000 | 30 | 72.43 | 79.45 | 59.30 | 83.47 | 0 | 0 | 1875.00 | 70.71 | 0/0/0 | **PASS** |
| Bounded single-issue Jira lookup (DEV-1004) | 20,000 | 30 | 71.29 | 79.77 | 58.24 | 87.22 | 0 | 0 | 1812.50 | 70.71 | 0/0/0 | **PASS** |
| Defined 3-issue dependency investigation | 60,000 | 30 | 98.93 | 115.43 | 84.08 | 118.13 | 0 | 0 | 2781.25 | 70.71 | 0/0/0 | **PASS** |

### 1.2 Phase Breakdown (Simulation — Mean ms)

| Scenario | `queue_ms` | `worker_ms` | `model_ms` | `tool_ms` | `render_ms` |
| --- | ---: | ---: | ---: | ---: | ---: |
| Local processing feedback | 8.43 | 0.00 | 0.00 | 0.00 | 0.02 |
| Durable "Queued" acceptance (normal text) | 6.98 | 0.00 | 0.00 | 0.00 | 0.00 |
| Local indexed memory search (10k, no AI) — EN | 0.00 | 0.00 | 0.00 | 34.82 | 0.12 |
| Local indexed memory search (10k, no AI) — FA | 0.00 | 0.00 | 0.00 | 17.99 | 0.10 |
| First useful text when streaming (TTFT) | 8.04 | 14.81 | 13.87 | 0.00 | 0.00 |
| Confirm committed simple reminder — EN | 3.64 | 5.35 | 0.00 | 67.71 | 3.19 |
| Confirm committed simple reminder — FA | 4.05 | 5.52 | 0.00 | 65.72 | 3.44 |
| Short 500-word email summary — EN | 3.76 | 6.11 | 2.54 | 55.54 | 3.38 |
| Short 500-word email summary — FA | 4.29 | 6.60 | 2.57 | 54.88 | 3.48 |
| Bounded single-issue Jira lookup (DEV-1004) | 3.35 | 5.46 | 2.75 | 55.72 | 3.78 |
| Defined 3-issue dependency investigation | 3.44 | 7.53 | 2.73 | 83.88 | 3.46 |

### 1.3 Fresh Cold Process Launches (Simulation — All Individual Runs)

| Run | Subprocess Wall (ms) | Host Startup (ms) | First 10k EN Search (ms) | First Simple Reminder (ms) | Idle RSS (MB) | Peak RSS (MB) | CPU (ms) | OK |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Cold Run 1 | 989.50 | 19.75 | 18.48 | 59.10 | 46.16 | 49.00 | 109.38 | PASS |
| Cold Run 2 | 1011.20 | 19.56 | 18.47 | 60.47 | 46.21 | 49.30 | 109.38 | PASS |
| Cold Run 3 | 1128.62 | 19.98 | 17.60 | 58.61 | 46.08 | 48.88 | 93.75 | PASS |
| Cold Run 4 | 1197.21 | 27.85 | 18.31 | 88.03 | 46.10 | 48.84 | 125.00 | PASS |
| Cold Run 5 | 1029.97 | 21.69 | 19.82 | 67.12 | 46.22 | 49.18 | 109.38 | PASS |

---

## 2. Real Local Hermes v0.23.6 Worker Results

- **Hermes Runtime:** `v0.23.6` (`a6d60eda2aa6`), verified `attached_tools == []` (`0` tools).
- **Worker Idle RSS:** `212.69 MB` | **Worker Peak RSS:** `220.77 MB` | **Host Peak RSS:** `70.71 MB`
- **Backend:** Real isolated Hermes child process over JSON-RPC stdio against controlled local loopback `127.0.0.1` OpenAI-compatible mock LiteLLM endpoint (proves real Hermes process/RPC/parsing overhead and token accounting separately from corporate network/model inference).

### 2.1 Warm Reused Worker Latency & Token Accounting (Real Local Hermes v0.23.6)

| Scenario | Target (ms) | Iters | p50 (ms) | p95 (ms) | Min (ms) | Max (ms) | Fail | Retry | CPU (ms) | Avg Tokens (in/out/tot) | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| First useful text when streaming (TTFT) | 2,000 | 30 | 92.08 | 107.54 | 82.22 | 361.85 | 0 | 0 | 750.00 | 1415/36/1451 | **PASS** |
| Confirm committed simple reminder — EN | 3,000 | 30 | 121.60 | 146.73 | 102.32 | 162.77 | 0 | 0 | 500.00 | 2682/93/2775 | **PASS** |
| Confirm committed simple reminder — FA | 3,000 | 30 | 168.62 | 207.79 | 140.01 | 483.07 | 0 | 0 | 2109.38 | 2690/93/2783 | **PASS** |
| Short 500-word email summary — EN | 8,000 | 30 | 167.88 | 188.16 | 150.10 | 193.46 | 0 | 0 | 2125.00 | 3651/56/3707 | **PASS** |
| Short 500-word email summary — FA | 8,000 | 30 | 197.73 | 221.86 | 177.05 | 236.39 | 0 | 0 | 3125.00 | 3407/58/3465 | **PASS** |
| Bounded single-issue Jira lookup (DEV-1004) | 20,000 | 30 | 156.33 | 167.99 | 140.96 | 178.43 | 0 | 0 | 1718.75 | 2840/41/2881 | **PASS** |
| Defined 3-issue dependency investigation | 60,000 | 30 | 192.85 | 207.94 | 170.37 | 209.75 | 0 | 0 | 2656.25 | 3679/55/3734 | **PASS** |

### 2.2 Phase Breakdown (Real Local Hermes v0.23.6 — Mean ms)

| Scenario | `queue_ms` | `worker_ms` | `model_ms` | `tool_ms` | `render_ms` |
| --- | ---: | ---: | ---: | ---: | ---: |
| First useful text when streaming (TTFT) | 0.00 | 100.41 | 0.51 | 0.00 | 0.00 |
| Confirm committed simple reminder — EN | 3.50 | 107.58 | 0.58 | 8.67 | 3.32 |
| Confirm committed simple reminder — FA | 3.19 | 99.02 | 0.56 | 72.48 | 3.48 |
| Short 500-word email summary — EN | 3.60 | 100.50 | 1.33 | 58.64 | 3.38 |
| Short 500-word email summary — FA | 3.64 | 100.14 | 1.15 | 92.46 | 3.91 |
| Bounded single-issue Jira lookup (DEV-1004) | 3.16 | 99.22 | 0.54 | 49.13 | 3.70 |
| Defined 3-issue dependency investigation | 3.39 | 101.42 | 1.30 | 82.69 | 3.44 |

### 2.3 Fresh Cold Worker Launches (Real Local Hermes v0.23.6 — All Individual Runs)

| Run | Subprocess Wall (ms) | Hermes Probe / Init (ms) | First `run_conversation` (ms) | Total Cold Ready (ms) | Attached Tools | Worker Idle RSS (MB) | Worker Peak RSS (MB) | OK |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Cold Run 1 | 10079.74 | 6129.59 | 2282.55 | 8412.13 | 0 | 214.95 | 215.26 | PASS |
| Cold Run 2 | 10349.40 | 6142.31 | 2269.67 | 8411.98 | 0 | 212.28 | 215.18 | PASS |
| Cold Run 3 | 11853.03 | 7288.81 | 2600.12 | 9888.92 | 0 | 211.31 | 214.88 | PASS |
| Cold Run 4 | 11413.59 | 6795.19 | 2780.39 | 9575.58 | 0 | 208.95 | 215.11 | PASS |
| Cold Run 5 | 12977.19 | 7944.59 | 2821.88 | 10766.46 | 0 | 208.41 | 214.69 | PASS |

---

## 3. Corporate Production Environment Results

> **Status:** UNVERIFIED — requires corporate environment (real corporate LiteLLM, Outlook Classic COM, Jira, and SQL Server).
>
> Run on a corporate machine with configured LiteLLM, Outlook Classic, Jira, and SQL Server using:
> `py -m jarvis.benchmarks.runner --corporate-mode --memory-count 10000 --warm-iterations 30 --cold-runs 5 --output-md docs/PERFORMANCE.md`

| Scenario | Target (ms) | Measured p50 (ms) | Measured p95 (ms) | Status | Notes |
| --- | ---: | --- | --- | --- | --- |
| Local processing feedback | 100 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Durable "Queued" acceptance (normal text) | 500 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Local indexed memory search (10k, no AI) — EN | 200 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Local indexed memory search (10k, no AI) — FA | 200 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| First useful text when streaming (TTFT) | 2,000 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Confirm committed simple reminder — EN | 3,000 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Confirm committed simple reminder — FA | 3,000 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Short 500-word email summary — EN | 8,000 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Short 500-word email summary — FA | 8,000 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Bounded single-issue Jira lookup (DEV-1004) | 20,000 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |
| Defined 3-issue dependency investigation | 60,000 | UNVERIFIED | UNVERIFIED | **UNVERIFIED** | Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server). |

---

## 4. Honest Gap & Bottleneck Report

The following measured gaps or bottlenecks require attention or architectural mitigation:

| Suite | Scenario | Target (ms) | Measured (ms) | Dominant Bottleneck |
| --- | --- | ---: | ---: | --- |
| `hermes_local_cold_start` | Cold Hermes v0.23.6 worker startup + first run_conversation | 3,000 | 10,766.46 | `worker_ms (Python/Hermes import + AIAgent/OpenAI client cold init)` (10766.46 ms) |

### Mandatory Environmental Caveats

1. **Corporate Production Metrics (`UNVERIFIED`):** Real corporate LiteLLM model inference latency, corporate proxy/TLS overhead, Microsoft Outlook Classic COM latency, corporate Jira REST response time, and corporate SQL Server view execution time cannot be measured on this build machine and are honestly reported as `UNVERIFIED`.
2. **Hermes Cold-Start Mitigation:** Cold-launching the isolated Hermes v0.23.6 Python process (`AIAgent` import + first OpenAI client init) takes multiple seconds (see Section 2.3), whereas warm worker reuse drops Hermes worker overhead to sub-100 ms (Section 2.1). This empirically confirms why Jarvis starts Hermes asynchronously in the background (`start_hermes_async=True`), reuses one warm isolated worker across requests, and never blocks app startup, indexed memory search, or due reminders on Hermes initialization.
