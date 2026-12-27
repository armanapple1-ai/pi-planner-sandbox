# Jarvis Testing & Verification Guide

Jarvis uses Python's standard-library `unittest` runner (zero external test-runner dependencies on Python 3.14) combined with strict `ResourceWarning` escalation (`-W default -W error::ResourceWarning`), Node.js syntax verification (`node --check`), isolated Hermes v0.23.6 runtime probes, and reproducible Section 15 performance benchmarks.

---

## 1. Quick Verification Commands

```powershell
# Full automated test suite (137 tests + JS syntax check, 0 warnings allowed):
.\scripts\test.ps1

# Run full suite and write release/TEST_REPORT.md:
.\scripts\test.ps1 -ReportPath release\TEST_REPORT.md

# Run a single test module:
.\scripts\test.ps1 -Pattern "test_required_30_scenarios.py"

# Isolated Hermes v0.23.6 verification probe (zero real mail, zero attached tools):
.\scripts\hermes-probe.ps1

# Reproducible Section 15 benchmarks (Simulation + Real Local Hermes):
.\scripts\benchmark.ps1 -IncludeHermesLocal -OutputMd docs\PERFORMANCE.md

# Corporate workstation benchmark mode (records real corporate latency separately):
.\scripts\benchmark.ps1 -CorporateMode -OutputMd docs\PERFORMANCE.md
```

---

## 2. Test Suite Structure (`tests/` — 12 Modules, 137 Tests)

| Test Module | Coverage Area |
| --- | --- |
| `tests/test_core_and_storage.py` | DPAPI `SecretStore` roundtrip & zero plaintext in `config.json`, `SimulatedClock` (`Asia/Tehran`), Jalali ↔ Gregorian & Sat–Wed working days, `detect_text_direction` (EN/FA + Jira keys), SQLite migrations `1 -> 2 -> 3` + rollback on failure, backup/restore checksum verification, `ActionLedger` atomic commit/replay/revision conflict. |
| `tests/test_security.py` | Autonomy Levels 1–5, auto-allowed vs approval-required actions, SHA-256 bound single-use approvals & edit voiding, EN/FA prompt injection detection & untrusted-source denial, executable/ADS/double-extension attachment blocking, `Redactor` secret/PII stripping, atomic audit rollback. |
| `tests/test_memory.py` | All 5 memory categories (`episodic`, `semantic`, `commitment`, `decision`, `procedural`), decision superseding, `EntityGraph` traversal, zero-embedding FTS5 hybrid retrieval (EN/FA), optional vector boost, hard delete leaving zero FTS5/embedding/edge remnants. |
| `tests/test_scheduling.py` | EN & FA natural-language scheduling, Jalali dates, Sat–Wed working days + holidays, combined conditions (`all predecessors closed AND successor still open`) + stale Jira guard, reminder create/reschedule/cancel with zero superseded fire, crash/restart & missed-trigger idempotency, meeting reschedule/cancel sync, 12-state `ObjectiveStore` + retry backoff + budget cap. |
| `tests/test_ai_and_hermes.py` | **Real Hermes Agent v0.23.6 isolated child worker** (`attached_tools == []`, isolated `HERMES_HOME`, warm reuse, purge, crash/timeout/cancel/backoff, `max_restarts`), `LiteLLMClient` capability detection, UTF-8 Persian SSE streaming, non-tool-calling JSON fallback, `CoordinatorRouter` production mock rejection, specialist role action scoping. |
| `tests/test_messaging_and_mvp.py` | End-to-end Phase 1 MVP workflow in both English and Persian (forward -> durable queued -> reminder -> postpone -> restart with Hermes stopped & LiteLLM disconnected -> single notification -> duplicate `request_id` replay idempotency), mixed-recipient blocking, prompt injection blocking, capture persistence failure input preservation. |
| `tests/test_adapters_and_simulation.py` | Adapter status taxonomy (`real`/`simulated`/`disconnected`/`unsupported`/`failed`), strict `PRODUCTION_MOCK_FORBIDDEN`, Jira dynamic custom field mapping & read-only guard, SQL Server approved-view whitelist & raw SQL rejection, Outlook validator & COM local PST / restart recovery, deterministic `ScenarioSimulator`, C# VSTO add-in source & `JarvisRibbon.xml` validation. |
| `tests/test_intelligence.py` | All 8 proactive intelligence services: commitments, unanswered follow-ups, contradiction detection, meeting prep, risk analysis, daily/weekly briefings, grounded personal knowledge Q&A, preference learning. |
| `tests/test_ipc_and_diagnostics.py` | Real Win32 Named Pipe (`\\.\pipe\Jarvis_<UserSID>`, owner-SID DACL, 4 MiB frame cap, framing errors, concurrent clients), all 28 diagnostic checks, deterministic preview-vs-ZIP parity, zero-secret diagnostic export verification. |
| `tests/test_app_and_ui.py` | `JarvisHost` non-blocking startup, loopback HTTP token auth & CSP headers, SSE streaming + cancellation + reconnect recovery, Win32 tray callbacks, settings validation before secret writes, locked DB restore upgrade, CLI `--version`/`--diagnose`, `app.js` syntax. |
| `tests/test_benchmarks.py` | Reproducible benchmark dataset determinism (seed `20261222`, exact 500-word EN/FA emails), latency percentile computation, markdown renderer, corporate `UNVERIFIED` separation. |
| `tests/test_required_30_scenarios.py` | All 30 mandatory acceptance scenarios (plus Scenarios 31 & 32 for non-blocking concurrency and streaming cancellation/duplicate submission resilience). |

---

## 3. Mandatory 30-Scenario Verification Matrix (`test_required_30_scenarios.py`)

Every required acceptance scenario is verified automatically on every `.\scripts\test.ps1` run:
1. Forward email to Jarvis (`test_01`)
2. Store memory (`test_02`)
3. Create reminder (`test_03`)
4. Receive local confirmation (`test_04`)
5. Reply to modify reminder (`test_05`)
6. Cancel reminder (`test_06`)
7. Restart without losing data (`test_07`)
8. Recover missed reminder (`test_08`)
9. Monitor unanswered email (`test_09`)
10. Cancel monitoring when response arrives (`test_10`)
11. Monitor Jira issue completion (`test_11`)
12. Monitor multiple predecessor issues (`test_12`)
13. Detect conflicting historical decision (`test_13`)
14. Generate meeting preparation summary (`test_14`)
15. Prevent duplicate execution (`test_15`)
16. Handle unavailable AI provider (`test_16`)
17. Handle malformed AI output (`test_17`)
18. Handle unavailable Outlook (`test_18`)
19. Recover after Outlook restarts (`test_19`)
20. Prevent unauthorized real email transmission (`test_20`)
21. Reject instructions embedded in forwarded content (`test_21`)
22. Prevent unauthorized Jira modifications (`test_22`)
23. Process Persian email content (`test_23`)
24. Process Jalali dates (`test_24`)
25. Handle configured working days (`test_25`)
26. Upgrade database without losing data (`test_26`)
27. Remove memory and retrieval index entries (`test_27`)
28. Verify diagnostics contain no secrets (`test_28`)
29. Handle model without native tool calling (`test_29`)
30. Verify production mode cannot return mock data (`test_30`)
31. Slow investigation cannot block interactive search or due reminders (`test_31`)
32. Cancellation during streaming and duplicate submission resilience (`test_32`)

---

## 4. TDD & Resource-Hygiene Discipline

1. Write failing tests before implementing any bug fix or feature; confirm RED, then GREEN.
2. Always run tests under `-W default -W error::ResourceWarning` so unclosed SQLite connections, HTTP sessions, sockets, file handles, or subprocess pipes fail immediately.
3. Never use real corporate credentials, real emails, or user profile paths inside tests — use `tempfile.TemporaryDirectory`, `SimulatedClock`, and local loopback `127.0.0.1` mock servers.
4. Preserve zero leftover temp files and zero orphaned Hermes worker processes after tests exit.
