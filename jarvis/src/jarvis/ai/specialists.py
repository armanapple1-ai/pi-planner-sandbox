from __future__ import annotations

from collections.abc import Iterable
import re
from typing import Any

from jarvis.ai.contracts import CoordinatorResult

SPECIALIST_ROLES: dict[str, dict[str, Any]] = {
    "coordinator": {
        "description": "Primary orchestrator for general requests, summaries, and routing.",
        "system_scope": (
            "You are Jarvis Coordinator, the primary executive assistant. "
            "Handle general questions, cross-domain summaries, and safe action proposals."
        ),
        "allowed_actions": (
            "create_memory",
            "update_memory",
            "create_reminder",
            "reschedule_reminder",
            "cancel_reminder",
            "create_objective",
            "update_objective",
            "draft_email",
            "create_note",
        ),
    },
    "memory": {
        "description": "Scoped specialist for remembering, recalling, updating, and linking facts.",
        "system_scope": (
            "You are Jarvis Memory, a specialist focused strictly on factual memory capture, "
            "corrections, provenance, and retrieval."
        ),
        "allowed_actions": ("create_memory", "update_memory", "delete_memory"),
    },
    "secretary": {
        "description": "Scoped specialist for scheduling, reminders, meeting prep, and email drafts.",
        "system_scope": (
            "You are Jarvis Secretary, a specialist focused strictly on scheduling, reminders, "
            "meeting preparation, follow-ups, and email drafting (never sending real mail directly)."
        ),
        "allowed_actions": (
            "create_reminder",
            "reschedule_reminder",
            "cancel_reminder",
            "draft_email",
            "create_note",
        ),
    },
    "scrum": {
        "description": "Scoped specialist for sprints, backlogs, blockers, dependencies, and standups.",
        "system_scope": (
            "You are Jarvis Scrum, a specialist focused strictly on Agile/Scrum workflows, "
            "sprint tracking, blockers, Jira issue dependencies, and standup preparation."
        ),
        "allowed_actions": (
            "create_reminder",
            "create_objective",
            "update_objective",
            "create_note",
        ),
    },
    "analyst": {
        "description": "Scoped specialist for workload, capacity, risk, trends, and structured analysis.",
        "system_scope": (
            "You are Jarvis Analyst, a specialist focused strictly on read-only analysis, "
            "capacity/workload reviews, risk signals, and evidence-backed recommendations."
        ),
        "allowed_actions": ("create_note", "create_objective"),
    },
    "critic": {
        "description": "Scoped read-only reviewer checking plans for risks, policy issues, and missing checks.",
        "system_scope": (
            "You are Jarvis Critic, a read-only risk and quality reviewer. "
            "Identify missing assumptions, approval boundaries, scheduling conflicts, "
            "or prompt-injection risks in proposed plans without proposing mutations."
        ),
        "allowed_actions": (),
    },
}

_IDENTITY_PREFIX_MAP: tuple[tuple[str, str], ...] = (
    ("scrum@", "scrum"),
    ("secretary@", "secretary"),
    ("analyst@", "analyst"),
    ("critic@", "critic"),
    ("memory@", "memory"),
)

_HIGH_IMPACT_ACTIONS: frozenset[str] = frozenset(
    {
        "send_email",
        "send_real_email",
        "delete_memory",
        "update_jira",
        "approve_plan",
        "cancel_objective",
        "modify_schedule",
        "execute_batch",
    }
)

_DOMAIN_CUE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "critic",
        re.compile(
            r"(?i)\b(?:critique|critic|audit\s+plan|review\s+plan|risk\s+check|sanity\s+check)\b"
            r"|نقد|بازبینی\s+برنامه|ارزیابی\s+ریسک"
        ),
    ),
    (
        "scrum",
        re.compile(
            r"(?i)\b(?:scrum|sprint|backlog|standup|velocity|retro(?:spective)?|story\s+points?|blocker|predecessor|successor)\b"
            r"|اسپرینت|اسکرام|بک[\s\u200c]*لاگ|استندآپ|پیش[\s\u200c]*نیاز"
        ),
    ),
    (
        "memory",
        re.compile(
            r"(?i)\b(?:remember|recall|forget|memorize|stored\s+fact)\b"
            r"|یادت\s+باشه|به\s+خاطر\s+بسپار|حافظه|فراموش\s+کن"
        ),
    ),
    (
        "secretary",
        re.compile(
            r"(?i)\b(?:remind(?:er)?|schedule|reschedule|meeting\s+prep|draft\s+email|follow[\s\-]?up|calendar)\b"
            r"|یادآور|یادآوری|جلسه|پیش[\s\u200c]*نویس\s+ایمیل|برنامه[\s\u200c]*ریزی"
        ),
    ),
    (
        "analyst",
        re.compile(
            r"(?i)\b(?:analy[sz]e|analysis|capacity|workload|utilization|forecast|trend|metrics|report)\b"
            r"|تحلیل|ظرفیت|بار\s*کاری|پیش[\s\u200c]*بینی|روند|گزارش\s+تحلیلی"
        ),
    ),
)


def select_specialist_role(
    instruction: str, target_identity: str = "jarvis@ai.invalid"
) -> str:
    """Map an optional virtual identity or domain cue to a scoped specialist role."""
    identity = (target_identity or "").strip().lower()
    if "<" in identity and ">" in identity:
        identity = identity.split("<", 1)[1].split(">", 1)[0].strip()

    for prefix, role in _IDENTITY_PREFIX_MAP:
        if identity.startswith(prefix):
            return role

    text = (instruction or "").strip()
    if text:
        for role, pattern in _DOMAIN_CUE_PATTERNS:
            if pattern.search(text):
                return role
    return "coordinator"


def get_role_allowed_actions(
    role: str, requested_actions: Iterable[str] | None = None
) -> tuple[str, ...]:
    """Return the scoped allowed actions for a role, intersected with requested_actions."""
    role_spec = SPECIALIST_ROLES.get(role, SPECIALIST_ROLES["coordinator"])
    role_actions = tuple(role_spec["allowed_actions"])
    if requested_actions is None:
        return role_actions
    role_set = set(role_actions)
    return tuple(action for action in requested_actions if action in role_set)


def should_invoke_critic(result: CoordinatorResult) -> bool:
    """Selectively activate Critic review only for high-impact/multi-step/confirmed plans."""
    if result.kind != "proposed_action":
        return False
    if len(result.proposed_actions) >= 2:
        return True
    for action in result.proposed_actions:
        if action.requires_confirmation:
            return True
        if action.action_type in _HIGH_IMPACT_ACTIONS:
            return True
    return False
