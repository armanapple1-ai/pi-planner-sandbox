"""Reproducible Section 15 performance benchmark suite for Jarvis."""

from jarvis.benchmarks.dataset import (
    DEFAULT_SEED,
    build_benchmark_dataset,
    generate_500_word_en_email,
    generate_500_word_fa_email,
    generate_synthetic_memories,
    seed_benchmark_memories,
)

__all__ = [
    "DEFAULT_SEED",
    "build_benchmark_dataset",
    "generate_500_word_en_email",
    "generate_500_word_fa_email",
    "generate_synthetic_memories",
    "seed_benchmark_memories",
]
