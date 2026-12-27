from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from jarvis.benchmarks.dataset import (
    DEFAULT_SEED,
    build_benchmark_dataset,
    generate_500_word_en_email,
    generate_500_word_fa_email,
    generate_synthetic_memories,
    seed_benchmark_memories,
)
from jarvis.benchmarks.runner import (
    SCENARIO_TARGETS_MS,
    compute_latency_stats,
    render_performance_markdown,
    run_benchmarks,
)
from jarvis.core.clock import SimulatedClock
from jarvis.memory.retrieval import HybridRetriever
from jarvis.storage.database import JarvisDatabase


REPO_ROOT = Path(__file__).resolve().parent.parent
PERF_DOC_PATH = REPO_ROOT / "docs" / "PERFORMANCE.md"


class TestBenchmarksDatasetAndRunner(unittest.TestCase):
    def test_dataset_500_word_emails_and_determinism(self) -> None:
        en1 = generate_500_word_en_email(seed=DEFAULT_SEED)
        en2 = generate_500_word_en_email(seed=DEFAULT_SEED)
        self.assertEqual(en1, en2)
        self.assertEqual(len(en1["body_text"].split()), 500)
        self.assertIn("DEV-1004", en1["body_text"])

        fa1 = generate_500_word_fa_email(seed=DEFAULT_SEED)
        fa2 = generate_500_word_fa_email(seed=DEFAULT_SEED)
        self.assertEqual(fa1, fa2)
        self.assertEqual(len(fa1["body_text"].split()), 500)
        self.assertIn("\u200c", fa1["body_text"])
        self.assertIn("DEV-1004", fa1["body_text"])

        mems1 = generate_synthetic_memories(count=50, seed=DEFAULT_SEED)
        mems2 = generate_synthetic_memories(count=50, seed=DEFAULT_SEED)
        self.assertEqual(len(mems1), 50)
        self.assertEqual(mems1, mems2)
        langs = {m["language"] for m in mems1}
        self.assertEqual(langs, {"en", "fa"})
        categories = {m["category"] for m in mems1}
        self.assertEqual(
            categories, {"episodic", "semantic", "commitment", "decision", "procedural"}
        )

        ds = build_benchmark_dataset(memory_count=40, seed=DEFAULT_SEED)
        self.assertEqual(ds["seed"], DEFAULT_SEED)
        self.assertEqual(ds["memory_count"], 40)
        self.assertEqual(ds["single_jira_issue"], "DEV-1004")
        self.assertEqual(len(ds["dependency_issues"]), 3)

    def test_fast_batched_memory_seeding_and_retrieval(self) -> None:
        with tempfile.TemporaryDirectory(prefix="jarvis_bmark_seed_") as td:
            clock = SimulatedClock(datetime(2026, 12, 22, 8, 0, tzinfo=timezone.utc))
            db = JarvisDatabase(Path(td) / "bench.db", clock=clock)
            try:
                summary = seed_benchmark_memories(db, clock, count=250, seed=DEFAULT_SEED)
                self.assertEqual(summary["memories_inserted"], 250)
                with db.transaction() as conn:
                    mem_cnt = int(conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0])
                    fts_cnt = int(conn.execute("SELECT COUNT(*) FROM memories_fts").fetchone()[0])
                    ent_cnt = int(conn.execute("SELECT COUNT(*) FROM entities").fetchone()[0])
                self.assertEqual(mem_cnt, 250)
                self.assertEqual(fts_cnt, 250)
                self.assertGreater(ent_cnt, 0)

                retriever = HybridRetriever(db, clock)
                en_hits = retriever.search("resilient token refresh DEV-1004", limit=10)
                fa_hits = retriever.search("یکپارچه‌سازی توکن DEV-1004", limit=10)
                self.assertGreater(len(en_hits), 0)
                self.assertGreater(len(fa_hits), 0)
            finally:
                db.close()

    def test_latency_percentile_math(self) -> None:
        samples = [float(i) for i in range(1, 101)]
        stats = compute_latency_stats(samples)
        self.assertAlmostEqual(stats["min_ms"], 1.0, places=2)
        self.assertAlmostEqual(stats["max_ms"], 100.0, places=2)
        self.assertAlmostEqual(stats["p50_ms"], 50.5, places=2)
        self.assertAlmostEqual(stats["p95_ms"], 95.05, places=2)
        self.assertAlmostEqual(stats["mean_ms"], 50.5, places=2)

    def test_runner_small_synthetic_run_and_markdown_tables(self) -> None:
        with tempfile.TemporaryDirectory(prefix="jarvis_bmark_run_") as td:
            out_json = Path(td) / "bench.json"
            out_md = Path(td) / "PERF.md"
            report = run_benchmarks(
                memory_count=200,
                warm_iterations=3,
                cold_runs=1,
                include_hermes_local=False,
                corporate_mode=False,
                seed=DEFAULT_SEED,
                output_json=out_json,
                output_md=out_md,
            )

            self.assertTrue(out_json.is_file())
            self.assertTrue(out_md.is_file())
            parsed_json = json.loads(out_json.read_text(encoding="utf-8"))
            self.assertEqual(parsed_json["dataset"]["memory_count"], 200)
            self.assertEqual(len(parsed_json["simulation"]["cold_runs"]), 1)
            if sys.platform == "win32":
                self.assertGreater(parsed_json["simulation"]["idle_rss_mb"], 0.0)
                self.assertGreater(parsed_json["simulation"]["peak_rss_mb"], 0.0)
                self.assertGreater(parsed_json["simulation"]["cold_runs"][0]["peak_rss_mb"], 0.0)

            sim_scenarios = parsed_json["simulation"]["scenarios"]
            for key in SCENARIO_TARGETS_MS:
                self.assertIn(key, sim_scenarios)
                sc = sim_scenarios[key]
                self.assertEqual(sc["iterations"], 3)
                self.assertGreaterEqual(sc["p95_ms"], sc["p50_ms"])
                self.assertEqual(sc["failures"], 0)
                phases = sc["phase_breakdown_ms"]
                for phase_key in ("queue_ms", "worker_ms", "model_ms", "tool_ms", "render_ms"):
                    self.assertIn(phase_key, phases)
                    self.assertGreaterEqual(phases[phase_key], 0.0)

            # Corporate results must never be fabricated.
            for sc in parsed_json["corporate"]["scenarios"].values():
                self.assertEqual(sc["status"], "UNVERIFIED")

            md = out_md.read_text(encoding="utf-8")
            self.assertIn("## 1. Simulation Mode Results", md)
            self.assertIn("## 2. Real Local Hermes v0.23.6 Worker Results", md)
            self.assertIn("## 3. Corporate Production Environment Results", md)
            self.assertIn("UNVERIFIED", md)
            self.assertIn("queue_ms", md)
            self.assertIn("render_ms", md)
            self.assertEqual(md, render_performance_markdown(report))

    def test_cli_entrypoint_smoke(self) -> None:
        with tempfile.TemporaryDirectory(prefix="jarvis_bmark_cli_") as td:
            out_json = Path(td) / "cli.json"
            out_md = Path(td) / "cli.md"
            env = dict(**__import__("os").environ)
            env["PYTHONPATH"] = f"{REPO_ROOT / 'src'};{REPO_ROOT}"
            proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "jarvis.benchmarks.runner",
                    "--memory-count",
                    "100",
                    "--warm-iterations",
                    "2",
                    "--cold-runs",
                    "1",
                    "--output-json",
                    str(out_json),
                    "--output-md",
                    str(out_md),
                ],
                cwd=str(REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"CLI failed: {proc.stderr}\n{proc.stdout}")
            self.assertTrue(out_json.is_file())
            self.assertTrue(out_md.is_file())

    def test_generated_performance_doc_contains_all_three_tables(self) -> None:
        self.assertTrue(
            PERF_DOC_PATH.is_file(),
            f"Expected generated benchmark report at {PERF_DOC_PATH}",
        )
        text = PERF_DOC_PATH.read_text(encoding="utf-8")
        self.assertIn("## 1. Simulation Mode Results", text)
        self.assertIn("## 2. Real Local Hermes v0.23.6 Worker Results", text)
        self.assertIn("## 3. Corporate Production Environment Results", text)
        self.assertIn("10,000", text)
        self.assertIn("500", text)
        self.assertIn("v0.23.6", text)
        self.assertIn("UNVERIFIED", text)
        # Ensure all 5 individual cold runs are reported.
        for idx in range(1, 6):
            self.assertIn(f"| Cold Run {idx} |", text)


if __name__ == "__main__":
    unittest.main()
