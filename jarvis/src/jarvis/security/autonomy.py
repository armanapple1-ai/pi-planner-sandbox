from __future__ import annotations

from enum import IntEnum

# Canonical action type constants — local auto-allowed actions.
PROCESS_INSTRUCTION = "process_instruction"
CREATE_PRIVATE_MEMORY = "create_private_memory"
UPDATE_PRIVATE_MEMORY = "update_private_memory"
DELETE_PRIVATE_MEMORY = "delete_private_memory"
CREATE_PRIVATE_REMINDER = "create_private_reminder"
RESCHEDULE_PRIVATE_REMINDER = "reschedule_private_reminder"
CANCEL_PRIVATE_REMINDER = "cancel_private_reminder"
GENERATE_LOCAL_MESSAGE = "generate_local_message"
READ_ONLY_QUERY = "read_only_query"
MONITOR_OBJECTIVE = "monitor_objective"
CREATE_OBJECTIVE = "create_objective"
UPDATE_OBJECTIVE = "update_objective"

# Draft / advisory actions (allowed at >= ASSISTANT).
CREATE_OUTLOOK_DRAFT = "create_outlook_draft"
PREPARE_MEETING_BRIEF = "prepare_meeting_brief"

# High-impact actions — ALWAYS require explicit bound approval by default.
SEND_REAL_EMAIL = "send_real_email"
MODIFY_JIRA_ISSUE = "modify_jira_issue"
CREATE_JIRA_ISSUE = "create_jira_issue"
MODIFY_SHARED_CALENDAR = "modify_shared_calendar"
CHANGE_SHARED_DATA = "change_shared_data"
DELETE_BUSINESS_RECORD = "delete_business_record"
EXPAND_MAILBOX_ACCESS = "expand_mailbox_access"
EXPORT_CONFIDENTIAL_INFO = "export_confidential_info"


class AutonomyLevel(IntEnum):
    """Configured autonomy levels (1=Observer through 5=Delegate)."""

    OBSERVER = 1
    ADVISOR = 2
    ASSISTANT = 3
    OPERATOR = 4
    DELEGATE = 5


OBSERVER_LOCAL_ACTIONS: frozenset[str] = frozenset(
    {
        PROCESS_INSTRUCTION,
        CREATE_PRIVATE_MEMORY,
        UPDATE_PRIVATE_MEMORY,
        DELETE_PRIVATE_MEMORY,
        GENERATE_LOCAL_MESSAGE,
        READ_ONLY_QUERY,
        MONITOR_OBJECTIVE,
    }
)

LOCAL_WRITE_ACTIONS: frozenset[str] = frozenset(
    {
        CREATE_PRIVATE_REMINDER,
        RESCHEDULE_PRIVATE_REMINDER,
        CANCEL_PRIVATE_REMINDER,
        CREATE_OBJECTIVE,
        UPDATE_OBJECTIVE,
    }
)

AUTO_ALLOWED_LOCAL_ACTIONS: frozenset[str] = (
    OBSERVER_LOCAL_ACTIONS | LOCAL_WRITE_ACTIONS
)

DRAFT_ACTIONS: frozenset[str] = frozenset(
    {
        CREATE_OUTLOOK_DRAFT,
        PREPARE_MEETING_BRIEF,
    }
)

APPROVAL_REQUIRED_ACTIONS: frozenset[str] = frozenset(
    {
        SEND_REAL_EMAIL,
        MODIFY_JIRA_ISSUE,
        CREATE_JIRA_ISSUE,
        MODIFY_SHARED_CALENDAR,
        CHANGE_SHARED_DATA,
        DELETE_BUSINESS_RECORD,
        EXPAND_MAILBOX_ACCESS,
        EXPORT_CONFIDENTIAL_INFO,
    }
)

ALL_KNOWN_ACTIONS: frozenset[str] = (
    AUTO_ALLOWED_LOCAL_ACTIONS | DRAFT_ACTIONS | APPROVAL_REQUIRED_ACTIONS
)


def classify_action_policy(
    action_type: str, autonomy_level: int
) -> tuple[str, str]:
    """Return (policy_mode, reason) for an action under the given autonomy level.

    policy_mode is one of "allow", "require_approval", or "deny".
    Unknown actions and invalid autonomy levels always fail closed with "deny".
    """
    if isinstance(autonomy_level, bool) or not isinstance(autonomy_level, int):
        return ("deny", f"Invalid autonomy level: {autonomy_level!r}")
    if autonomy_level < AutonomyLevel.OBSERVER or autonomy_level > AutonomyLevel.DELEGATE:
        return ("deny", f"Invalid autonomy level: {autonomy_level}")

    if action_type in APPROVAL_REQUIRED_ACTIONS:
        return (
            "require_approval",
            f"Action '{action_type}' always requires explicit bound user approval",
        )

    if action_type in OBSERVER_LOCAL_ACTIONS:
        return ("allow", "Allowed local read/memory action")

    if action_type in LOCAL_WRITE_ACTIONS:
        if autonomy_level >= AutonomyLevel.ASSISTANT:
            return ("allow", "Allowed local private write action")
        return (
            "deny",
            f"Autonomy level {autonomy_level} does not permit local write action '{action_type}'",
        )

    if action_type in DRAFT_ACTIONS:
        if autonomy_level >= AutonomyLevel.ASSISTANT:
            return ("allow", "Allowed draft/advisory action at ASSISTANT level or above")
        return (
            "deny",
            f"Autonomy level {autonomy_level} does not permit draft/advisory action '{action_type}'",
        )

    return ("deny", "Unknown action type")
