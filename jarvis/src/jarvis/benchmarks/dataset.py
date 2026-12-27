from __future__ import annotations

from datetime import timedelta
import json
import random
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.text_utils import preserve_zwnj
from jarvis.storage.database import JarvisDatabase

DEFAULT_SEED = 20261222

_TEAMS: tuple[str, ...] = ("Framework", "Platform", "Security", "DevOps", "Payments", "QA")
_EN_PEOPLE: tuple[tuple[str, str], ...] = (
    ("Ali Rezaei", "ali.rezaei@example.invalid"),
    ("Mina Rahimi", "mina.rahimi@example.invalid"),
    ("Omid Farhadi", "omid.farhadi@example.invalid"),
    ("Sara Ahmadi", "sara.ahmadi@example.invalid"),
    ("Neda Nouri", "neda.nouri@example.invalid"),
    ("Reza Mohammadi", "reza.mohammadi@example.invalid"),
)
_FA_PEOPLE: tuple[tuple[str, str], ...] = (
    ("علی رضایی", "ali.rezaei@example.invalid"),
    ("مینا رحیمی", "mina.rahimi@example.invalid"),
    ("امید فرهادی", "omid.farhadi@example.invalid"),
    ("سارا احمدی", "sara.ahmadi@example.invalid"),
    ("ندا نوری", "neda.nouri@example.invalid"),
    ("رضا محمدی", "reza.mohammadi@example.invalid"),
)
_CATEGORIES: tuple[str, ...] = (
    "episodic",
    "semantic",
    "commitment",
    "decision",
    "procedural",
)
_EN_TOPICS: tuple[str, ...] = (
    "token refresh retry backoff and circuit breaker alignment",
    "sprint capacity reconciliation across backend microservices",
    "audit logging schema migration and retention policy verification",
    "in-memory TTL cache invalidation and latency telemetry budget",
    "staging TLS certificate rotation and gateway failover drill",
    "predecessor dependency closure and release readiness signoff",
    "SQL Server reporting view optimization and row-limit guardrails",
    "Outlook COM recovery workflow and local archive isolation",
)
_FA_TOPICS: tuple[str, ...] = (
    "به‌روزرسانی سرویس بازیابی توکن و تنظیم مکانیزم تلاش مجدد",
    "برنامه‌ریزی ظرفیت اسپرینت و متعادل‌سازی بار کاری تیم‌ها",
    "ممیزی لاگ‌های امنیتی و راستی‌آزمایی سیاست نگهداری داده‌ها",
    "بهینه‌سازی کش حافظه داخلی و پایش تاخیر درخواست‌های حساس",
    "تمدید گواهی امنیتی محیط تست و بررسی آمادگی انتشار نسخه جدید",
    "پیگیری بسته شدن پیش‌نیازهای کلیدی و ارزیابی ریسک‌های تحویل",
    "پایش کوئری‌های تاییدشده پایگاه داده و محدودسازی خروجی گزارش‌ها",
    "بازیابی اتصال اوتلوک و تفکیک کامل پیام‌های محلی دستیار هوشمند",
)


def _pad_or_trim_exact_words(paragraphs: list[str], filler_sentences: list[str], target_words: int) -> str:
    """Build deterministic multi-paragraph prose with EXACTLY target_words whitespace tokens."""
    text = "\n\n".join(paragraphs)
    words = text.split()
    idx = 0
    while len(words) < target_words:
        sentence = filler_sentences[idx % len(filler_sentences)]
        paragraphs.append(sentence)
        text = "\n\n".join(paragraphs)
        words = text.split()
        idx += 1

    if len(words) == target_words:
        return preserve_zwnj(text)

    # Trim excess tokens cleanly from the final paragraph while keeping earlier paragraphs intact.
    excess = len(words) - target_words
    while excess > 0 and paragraphs:
        last_tokens = paragraphs[-1].split()
        if len(last_tokens) <= excess:
            excess -= len(last_tokens)
            paragraphs.pop()
        else:
            trimmed = last_tokens[:-excess]
            paragraphs[-1] = " ".join(trimmed)
            excess = 0

    result = preserve_zwnj("\n\n".join(paragraphs))
    assert len(result.split()) == target_words, (
        f"Expected exactly {target_words} words, got {len(result.split())}"
    )
    return result


def generate_500_word_en_email(seed: int = DEFAULT_SEED) -> dict[str, Any]:
    """Return a deterministic synthetic English engineering email with EXACTLY 500 words."""
    rng = random.Random(seed + 101)
    sprint_tag = "2026-S14"
    base_paragraphs = [
        (
            f"Hello engineering leads, this weekly alignment note summarizes delivery status, "
            f"dependency blockers, capacity trade-offs, and verification milestones for Sprint {sprint_tag}. "
            f"Our primary release item DEV-1004 implements the resilient token refresh workflow across "
            f"authentication gateways and remains in active development by Ali Rezaei on the Framework team. "
            f"Automated regression currently covers eighty-five percent of expiry and renewal edge cases, "
            f"while final integration verification is scheduled to complete ahead of Wednesday afternoon review."
        ),
        (
            "Two upstream predecessors must close cleanly before DEV-1004 can enter final production staging. "
            "First, DEV-1001 tracks the database token schema migration led by Omid Farhadi in Platform "
            "and DBA, which has finished design analysis and entered code review with four hours of validation remaining. "
            "Second, DEV-1002 covers audit logging endpoint hardening owned by Mina Rahimi in Security, "
            "where structured redaction rules and rate limits are being finalized so no bearer token or credential "
            "can ever reach diagnostic logs. Downstream successor DEV-1006 represents the phased production rollout "
            "led by Sara Ahmadi and currently sits in Blocked status until DEV-1004 passes full load testing."
        ),
        (
            "Capacity pressure on the Framework team requires an explicit scope decision during tomorrow's "
            "Framework Planning Meeting. Combined commitments for DEV-1004, DEV-1006, FWK-1024, and unplanned "
            "maintenance push Framework allocation to one hundred eighteen percent for this sprint, whereas Platform "
            "sits comfortably at eighty-five percent. Mina Rahimi requested that we review whether FWK-1025 worker "
            "pool load benchmarking can remain deferred into Sprint 2026-S15 without jeopardizing stability targets. "
            "Keeping FWK-1024 inside the current sprint protects startup memory reductions while preserving buffer "
            "for integration bug fixes discovered during staging rehearsals."
        ),
        (
            "Architecture alignment also recorded an important caching decision update following Tuesday's sync. "
            "Instead of provisioning a cross-region Redis cluster during Sprint 2026-S14, the group proposed "
            "switching DEV-1004 session verification to a bounded in-memory TTL cache to eliminate failover jitter "
            "and simplify operations. Because that recommendation reverses the December fifteenth Redis freeze, "
            "we need documented confirmation from Architecture and Security before merging configuration changes. "
            "Please highlight any compliance impact, invalidation edge case, or observability gap prior to approval."
        ),
        (
            "Finally, DevOps has not yet responded to our forty-eight hour follow-up regarding staging TLS "
            "certificate renewal, which gates end-to-end validation of cache invalidation policy tuning under "
            "DEV-1005. Neda Nouri confirmed that UX documentation and rollout checklists remain on track for "
            "Thursday delivery once the staging endpoint becomes reachable. Action owners should reply with updated "
            "completion estimates, confirm whether any external vendor dependency threatens our release window, "
            "and flag unresolved blockers before noon Tehran time so the steering summary reflects verified facts."
        ),
    ]
    fillers = [
        (
            "During release readiness checks, each squad lead must validate rollback procedures, confirm monitoring "
            "alert thresholds, review database backup verification logs, verify zero secret exposure in exported "
            "support bundles, and record explicit sign-off evidence in the sprint tracking ledger before deployment."
        ),
        (
            "Cross-team coordination notes confirm that Platform, Security, Framework, DevOps, and QA share one "
            "deterministic escalation schedule so unresolved blockers surface early without interrupting active "
            "sprint execution or delaying scheduled stakeholder checkpoints across the production release calendar."
        ),
    ]
    # Deterministic minor shuffle of filler order tied to seed while keeping exact 500-word guarantee.
    ordered_fillers = list(fillers)
    if rng.random() < 0.5:
        ordered_fillers.reverse()
    body = _pad_or_trim_exact_words(list(base_paragraphs), ordered_fillers, 500)
    return {
        "message_id": "bench_en_500w",
        "conversation_id": "conv_bench_en_500w",
        "subject": "Sprint 2026-S14 delivery status, DEV-1004 dependencies, and capacity plan",
        "sender": "sara.ahmadi@example.invalid",
        "original_timestamp": "2026-12-22T07:00:00+00:00",
        "body_text": body,
        "jira_keys": ["DEV-1004", "DEV-1001", "DEV-1002", "DEV-1006", "DEV-1005", "FWK-1024", "FWK-1025"],
        "word_count": len(body.split()),
    }


def generate_500_word_fa_email(seed: int = DEFAULT_SEED) -> dict[str, Any]:
    """Return a deterministic synthetic Persian engineering email with EXACTLY 500 words and ZWNJ."""
    rng = random.Random(seed + 202)
    base_paragraphs = [
        (
            "سلام همکاران گرامی، این گزارش هفتگی خلاصه‌ای دقیق از وضعیت تحویل تسک‌ها، "
            "پیش‌نیازهای فنی، چالش‌های ظرفیت تیم و تصمیم‌های معماری اسپرینت 2026-S14 را ارائه می‌دهد. "
            "تسک اصلی DEV-1004 که پیاده‌سازی جریان مقاوم بازیابی توکن را در درگاه‌های احراز هویت پوشش می‌دهد، "
            "توسط علی رضایی در تیم Framework در حال تکمیل است و تا این لحظه هشتاد و پنج درصد سناریوهای "
            "تست یکپارچه‌سازی به‌صورت خودکار پوشش داده شده است. گزارش نهایی آزمایش‌های پایداری پیش از جلسه "
            "بازبینی روز چهارشنبه برای تمام ذی‌نفعان ارسال خواهد شد تا تصمیم‌گیری نهایی بر پایه داده‌های تاییدشده انجام شود."
        ),
        (
            "برای ورود DEV-1004 به مرحله استقرار آزمایشی، بسته شدن کامل دو پیش‌نیاز بالادستی ضروری است. "
            "پیش‌نیاز اول یعنی DEV-1001 مربوط به مهاجرت ساختار جدول توکن‌ها در پایگاه داده است که توسط "
            "امید فرهادی در تیم Platform و گروه DBA پیش می‌رود و هم‌اکنون در مرحله بازبینی کد قرار دارد. "
            "پیش‌نیاز دوم یعنی DEV-1002 به مقاوم‌سازی نقاط پایانی ثبت لاگ ممیزی مربوط می‌شود که مینا رحیمی "
            "در تیم Security آن را پیگیری می‌کند تا هیچ کلید یا توکن محرمانه‌ای در خروجی خطاها ثبت نشود. "
            "همچنین تسک پس‌نیاز DEV-1006 برای انتشار مرحله‌ای نسخه جدید توسط سارا احمدی آماده شده ولی تا "
            "تکمیل آزمون بار DEV-1004 در وضعیت مسدود باقی می‌ماند."
        ),
        (
            "از نظر برنامه‌ریزی ظرفیت، بار کاری تیم Framework در اسپرینت جاری به صد و هجده درصد رسیده است "
            "که ناشی از هم‌زمانی تسک‌های DEV-1004، DEV-1006، FWK-1024 و کارهای نگهداری پیش‌بینی‌نشده است. "
            "در مقابل، ظرفیت تیم Platform حدود هشتاد و پنج درصد برآورد شده و فضای مناسبی برای پشتیبانی فنی دارد. "
            "مینا رحیمی پیشنهاد کرده است که در جلسه برنامه‌ریزی فردا درباره انتقال تسک FWK-1025 به اسپرینت "
            "بعدی تصمیم‌گیری شود تا تمرکز تیم روی کاهش مصرف حافظه در FWK-1024 و رفع خطاهای احتمالی محیط تست "
            "حفظ گردد. بازتوزیع هوشمندانه وظایف باعث می‌شود کیفیت تحویل بدون فشار فرسایشی روی مهندسان تضمین شود."
        ),
        (
            "در جلسه همگام‌سازی معماری همچنین یک تغییر مهم درباره سیاست کشینگ مطرح شد. به‌جای راه‌اندازی "
            "کلاستر چندمنطقه‌ای Redis در اسپرینت فعلی، تیم فنی استفاده از کش حافظه داخلی با زمان انقضای "
            "محدود را برای DEV-1004 پیشنهاد داده است تا تاخیر شبکه و پیچیدگی بازیابی خطا کاهش یابد. "
            "با توجه به اینکه این پیشنهاد با تصمیم قبلی تاریخ بیست و پنجم آذر درباره تثبیت Redis تعارض دارد، "
            "لازم است تاییدیه مکتوب تیم معماری و واحد امنیت پیش از ادغام تغییرات پیکربندی ثبت شود. لطفاً "
            "هرگونه ریسک عملیاتی یا نیاز پایش جدید را پیش از تایید نهایی در همین زنجیره ایمیل مستند نمایید."
        ),
        (
            "در پایان، درخواست تمدید گواهی امنیتی TLS محیط تست که چهل و هشت ساعت پیش برای تیم DevOps ارسال "
            "شد هنوز بدون پاسخ مانده و اجرای تست‌های نهایی DEV-1005 را متوقف کرده است. ندا نوری اعلام "
            "کرده که مستندات تجربه کاربری و چک‌لیست انتشار تا پنج‌شنبه آماده تحویل است به شرط آنکه دسترسی "
            "محیط آزمایشی بازیابی شود. از تمام مسئولان تسک‌ها تقاضا می‌شود برآورد به‌روزرسانی‌شده، وضعیت "
            "وابستگی‌های باز و موانع احتمالی را پیش از ساعت دوازده به وقت تهران اعلام کنند تا جمع‌بندی "
            "مدیریتی با دقت کامل و بدون گمانه‌زنی تهیه و در صندوق محلی ثبت گردد."
        ),
    ]
    fillers = [
        (
            "در بررسی آمادگی انتشار، مسئول هر تیم باید مراحل بازگشت سریع به نسخه پایدار، صحت پشتیبان‌گیری "
            "پایگاه داده، آستانه هشدارهای پایش، نبود هرگونه اطلاعات محرمانه در بسته عیب‌یابی و ثبت شواهد "
            "ممیزی را پیش از شروع عملیات استقرار به‌طور کامل راستی‌آزمایی و مستندسازی کند."
        ),
        (
            "هماهنگی مستمر میان تیم‌های فنی، امنیت، زیرساخت و تضمین کیفیت باعث می‌شود تمام موانع پنهان "
            "پیش از پایان اسپرینت شناسایی شده و برنامه تحویل محصول طبق زمان‌بندی تقویم کاری رسمی با کمترین "
            "ریسک عملیاتی و شفافیت کامل برای تمام مدیران پروژه اجرا شود."
        ),
    ]
    ordered_fillers = list(fillers)
    if rng.random() < 0.5:
        ordered_fillers.reverse()
    body = _pad_or_trim_exact_words(list(base_paragraphs), ordered_fillers, 500)
    return {
        "message_id": "bench_fa_500w",
        "conversation_id": "conv_bench_fa_500w",
        "subject": "گزارش وضعیت اسپرینت 2026-S14، وابستگی‌های DEV-1004 و برنامه‌ریزی ظرفیت",
        "sender": "sara.ahmadi@example.invalid",
        "original_timestamp": "2026-12-22T07:05:00+00:00",
        "body_text": body,
        "jira_keys": ["DEV-1004", "DEV-1001", "DEV-1002", "DEV-1006", "DEV-1005", "FWK-1024", "FWK-1025"],
        "word_count": len(body.split()),
    }


def generate_synthetic_memories(
    count: int = 10000,
    seed: int = DEFAULT_SEED,
) -> list[dict[str, Any]]:
    """Generate a deterministic EN/FA corpus of indexed memory records."""
    if count <= 0:
        return []
    rng = random.Random(seed)
    records: list[dict[str, Any]] = []

    anchors: list[dict[str, Any]] = [
        {
            "id": "mem_bench_anchor_en_01",
            "category": "decision",
            "language": "en",
            "title": "DEV-1004 resilient token refresh in-memory TTL cache decision",
            "content": (
                "Architecture decided that DEV-1004 will evaluate an in-memory TTL cache "
                "for resilient token refresh once predecessors DEV-1001 and DEV-1002 close."
            ),
            "provenance": "explicit_fact",
            "confidence": 0.95,
            "pinned": True,
            "source_ref": "email:bench_anchor_en_01",
            "jira_key": "DEV-1004",
            "person": "Omid Farhadi",
            "age_days": 1,
        },
        {
            "id": "mem_bench_anchor_en_02",
            "category": "commitment",
            "language": "en",
            "title": "Ali Rezaei integration test report commitment for DEV-1004",
            "content": (
                "Ali Rezaei committed to deliver the integration test report for DEV-1004 "
                "covering resilient token refresh scenarios before Sprint 2026-S14 review."
            ),
            "provenance": "explicit_fact",
            "confidence": 0.92,
            "pinned": False,
            "source_ref": "email:bench_anchor_en_02",
            "jira_key": "DEV-1004",
            "person": "Ali Rezaei",
            "age_days": 2,
        },
        {
            "id": "mem_bench_anchor_fa_01",
            "category": "decision",
            "language": "fa",
            "title": "تصمیم معماری یکپارچه‌سازی کشینگ توکن برای تسک DEV-1004",
            "content": (
                "تیم معماری درباره یکپارچه‌سازی توکن و استفاده از کش حافظه داخلی برای تسک "
                "DEV-1004 پس از تکمیل پیش‌نیازهای DEV-1001 و DEV-1002 توافق کرد."
            ),
            "provenance": "explicit_fact",
            "confidence": 0.95,
            "pinned": True,
            "source_ref": "email:bench_anchor_fa_01",
            "jira_key": "DEV-1004",
            "person": "امید فرهادی",
            "age_days": 1,
        },
        {
            "id": "mem_bench_anchor_fa_02",
            "category": "commitment",
            "language": "fa",
            "title": "تعهد علی رضایی برای گزارش تست یکپارچه‌سازی DEV-1004",
            "content": (
                "علی رضایی متعهد شد گزارش تست یکپارچه‌سازی توکن تسک DEV-1004 را تا تاریخ "
                "۱۴۰۵/۱۰/۰۳ برای بررسی تیم Framework و Security ارسال کند."
            ),
            "provenance": "explicit_fact",
            "confidence": 0.91,
            "pinned": False,
            "source_ref": "email:bench_anchor_fa_02",
            "jira_key": "DEV-1004",
            "person": "علی رضایی",
            "age_days": 2,
        },
    ]

    for anchor in anchors[:count]:
        records.append(anchor)

    prefixes = ("DEV", "FWK", "SEC", "OPS", "PAY")
    for idx in range(len(records), count):
        is_fa = (idx % 2) == 1
        cat = _CATEGORIES[idx % len(_CATEGORIES)]
        team = _TEAMS[idx % len(_TEAMS)]
        prefix = prefixes[idx % len(prefixes)]
        issue_num = 1001 + (idx % 180) if prefix == "DEV" else 1000 + (idx % 250)
        jira_key = f"{prefix}-{issue_num}"
        age_days = rng.randint(1, 180)
        conf = round(rng.uniform(0.68, 0.98), 2)
        pinned = (idx % 500) == 0

        if is_fa:
            person_name, person_email = _FA_PEOPLE[idx % len(_FA_PEOPLE)]
            topic = _FA_TOPICS[(idx // 2) % len(_FA_TOPICS)]
            title = preserve_zwnj(f"[{team}] {jira_key} — {topic[:54]} (#{idx})")
            content = preserve_zwnj(
                f"یادداشت {cat} شماره {idx} از {person_name} برای تیم {team} مرتبط با {jira_key}: "
                f"{topic}. بررسی دوره‌ای وضعیت اسپرینت و پیگیری پیش‌نیازها انجام‌شده است."
            )
        else:
            person_name, person_email = _EN_PEOPLE[idx % len(_EN_PEOPLE)]
            topic = _EN_TOPICS[(idx // 2) % len(_EN_TOPICS)]
            title = f"[{team}] {jira_key} - {topic[:54]} (#{idx})"
            content = (
                f"{cat.capitalize()} record #{idx} from {person_name} ({person_email}) for {team} "
                f"referencing {jira_key}: {topic}. Verified milestone notes and tracking context."
            )

        records.append(
            {
                "id": f"mem_bench_{idx:05d}",
                "category": cat,
                "language": "fa" if is_fa else "en",
                "title": title,
                "content": content,
                "provenance": "explicit_fact" if idx % 4 != 0 else "user_confirmed",
                "confidence": conf,
                "pinned": pinned,
                "source_ref": f"bench:seed:{seed}:rec:{idx:05d}",
                "jira_key": jira_key,
                "person": person_name,
                "age_days": age_days,
            }
        )
    return records


def seed_benchmark_memories(
    db: JarvisDatabase,
    clock: Clock,
    *,
    count: int = 10000,
    seed: int = DEFAULT_SEED,
) -> dict[str, int]:
    """Seed `count` memories + FTS5 + entity graph via a fast batched SQLite transaction."""
    records = generate_synthetic_memories(count=count, seed=seed)
    now_dt = clock.now_utc()
    now_iso = now_dt.isoformat()

    mem_rows: list[tuple[Any, ...]] = []
    fts_rows: list[tuple[Any, ...]] = []
    entity_map: dict[tuple[str, str], tuple[str, str, str, str | None, str, str]] = {}
    mem_entity_rows: list[tuple[str, str, str]] = []

    def _ensure_entity(etype: str, name: str, ext_key: str | None) -> str:
        key = (etype, ext_key or name)
        existing = entity_map.get(key)
        if existing is not None:
            return existing[0]
        eid = f"ent_bench_{len(entity_map) + 1:05d}"
        entity_map[key] = (eid, etype, name, ext_key, "{}", now_iso)
        return eid

    for rec in records:
        ts = (now_dt - timedelta(days=int(rec["age_days"]))).isoformat()
        meta_json = json.dumps(
            {"language": rec["language"], "jira_key": rec["jira_key"], "benchmark_seed": seed},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        mem_rows.append(
            (
                rec["id"],
                rec["category"],
                rec["title"],
                rec["content"],
                rec["provenance"],
                float(rec["confidence"]),
                1 if rec["pinned"] else 0,
                1,
                None,
                rec["source_ref"],
                meta_json,
                1,
                ts,
                ts,
            )
        )
        fts_rows.append((rec["id"], rec["title"], rec["content"], rec["category"]))

        jira_key = str(rec["jira_key"])
        if jira_key:
            j_eid = _ensure_entity("jira_issue", jira_key, jira_key)
            mem_entity_rows.append((rec["id"], j_eid, "mentions"))
        person = str(rec["person"])
        if person:
            p_eid = _ensure_entity("person", person, None)
            mem_entity_rows.append((rec["id"], p_eid, "mentions"))

    # Ensure core dependency graph entities & 1-hop edges exist for DEV-1004.
    e_335 = _ensure_entity("jira_issue", "DEV-1001", "DEV-1001")
    e_336 = _ensure_entity("jira_issue", "DEV-1002", "DEV-1002")
    e_338 = _ensure_entity("jira_issue", "DEV-1004", "DEV-1004")
    e_340 = _ensure_entity("jira_issue", "DEV-1006", "DEV-1006")

    entity_links = [
        ("elink_bench_1", e_338, "depends_on", e_335, "bench:jira", now_iso),
        ("elink_bench_2", e_338, "depends_on", e_336, "bench:jira", now_iso),
        ("elink_bench_3", e_338, "blocks", e_340, "bench:jira", now_iso),
    ]

    with db.transaction() as conn:
        conn.executemany(
            """
            INSERT INTO memories (
                id, category, title, content, provenance, confidence,
                pinned, valid, superseded_by, source_ref, metadata_json,
                revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            mem_rows,
        )
        conn.executemany(
            """
            INSERT INTO memories_fts (memory_id, title, content, category)
            VALUES (?, ?, ?, ?)
            """,
            fts_rows,
        )
        conn.executemany(
            """
            INSERT OR IGNORE INTO entities (
                id, entity_type, canonical_name, external_key, metadata_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            list(entity_map.values()),
        )
        conn.executemany(
            """
            INSERT OR IGNORE INTO memory_entities (memory_id, entity_id, role)
            VALUES (?, ?, ?)
            """,
            mem_entity_rows,
        )
        conn.executemany(
            """
            INSERT OR IGNORE INTO entity_links (
                id, src_entity_id, rel_type, dst_entity_id, source_ref, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            entity_links,
        )

    return {
        "memories_inserted": len(mem_rows),
        "fts_rows_inserted": len(fts_rows),
        "entities_inserted": len(entity_map),
        "memory_entity_links": len(mem_entity_rows),
    }


def build_benchmark_dataset(
    *,
    memory_count: int = 10000,
    seed: int = DEFAULT_SEED,
) -> dict[str, Any]:
    """Assemble the deterministic Section 15 synthetic dataset descriptor."""
    en_email = generate_500_word_en_email(seed=seed)
    fa_email = generate_500_word_fa_email(seed=seed)
    return {
        "seed": seed,
        "memory_count": int(memory_count),
        "en_email": en_email,
        "fa_email": fa_email,
        "en_search_query": "resilient token refresh cache DEV-1004",
        "fa_search_query": "یکپارچه‌سازی کشینگ توکن DEV-1004",
        "single_jira_issue": "DEV-1004",
        "dependency_issues": ["DEV-1001", "DEV-1002", "DEV-1006"],
    }
