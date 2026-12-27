from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import pandas as pd
from datetime import datetime
from pathlib import Path
from openpyxl.styles import PatternFill, Font, Alignment, Border, Side
from openpyxl import load_workbook
from openpyxl.worksheet.datavalidation import DataValidation
import win32com.client as win32
import warnings
import re
import html

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # the bundled Python ignores the script folder

import automation_core as core

# ===================== CONFIGURATION =====================
MANAGER_EMAIL = "manager@example.com"

# Folder with the team Excel lists (the archive sub-folder is written next to them).
# Setting PI_AUTOMATION_ONCALL_FOLDER overrides it (used by tests and rehearsals).
FOLDER_PATH = r"C:\SampleShares\APM\On Call List"
FOLDER_ENV = 'PI_AUTOMATION_ONCALL_FOLDER'

RELEASE_NUMBER = "2603"
LIVE_DATE = "12 تیر"

# ===================== SAFETY CONFIGURATION =====================
# The script fails closed: any suspicious input, recipient, subject, or body
# stops the email before Outlook is opened.
SEND_CONFIRMATION_TEXT = "SEND"
MAX_SUBJECT_LENGTH = 180
MAX_DYNAMIC_TEXT_LENGTH = 100

PERSIAN_MONTHS = (
    "فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور",
    "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند"
)

# Detect common command/path fragments that must never appear in user-entered
# release/date/bank values or in an outgoing subject/body.
SUSPICIOUS_TEXT_PATTERN = re.compile(
    r"(?:python(?:\d+)?\.exe|python(?:\d+)?\b|\.py(?:\s|[\"']|$)|"
    r"appdata[\\/]|documents[\\/]|users[\\/]|"
    r"[a-zA-Z]:[\\/]|\\\\[^\s]+\\|"
    r"powershell|cmd\.exe|wscript|cscript|subprocess|os\.system)",
    re.IGNORECASE,
)

EMAIL_PATTERN = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@"
    r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)

X_TEMPLATE = "ریلیز {release} بانک {bank} {date}"
MANAGER_EMAIL_SUBJECT = "گزارش تجمیعی آنکال / آنسایت - {bank}"

MANAGER_EMAIL_BODY = """
<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Manager Summary</title>
    <style>
        /* --- Fluent UI Base & Reset --- */
        body {{ margin: 0; padding: 0; background-color: #F3F4F6; font-family: 'Segoe UI', 'B Nazanin', Tahoma, Arial, sans-serif; direction: rtl; -webkit-font-smoothing: antialiased; }}
        table {{ border-collapse: collapse; mso-table-lspace: 0pt; mso-table-rspace: 0pt; }}
        
        /* --- Reusable Components --- */
        .card {{ background: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 8px; overflow: hidden; }}
        .header-bg {{ background-color: #0F172A; }} /* Premium Dark Navy */
        .header-accent {{ height: 3px; background: linear-gradient(90deg, #0078D4, #38BDF8); }}
        
        .text-primary {{ color: #111827; font-size: 14px; line-height: 1.8; }}
        .text-secondary {{ color: #6B7280; font-size: 13px; line-height: 1.6; }}
        .text-white {{ color: #FFFFFF; }}
        .text-muted {{ color: #94A3B8; }}
        
        .stat-tile {{ border-radius: 8px; padding: 20px 16px; text-align: center; border: 1px solid transparent; }}
        .tile-blue {{ background-color: #EFF6FF; border-color: #BFDBFE; }}
        .tile-green {{ background-color: #ECFDF5; border-color: #A7F3D0; }}
        .tile-amber {{ background-color: #FFFBEB; border-color: #FDE68A; }}
        
        .stat-number {{ font-family: 'B Nazanin', B Nazanin, B Nazanin; font-size: 28px; font-weight: 700; display: block; margin-bottom: 4px; }}
        .stat-label {{ font-size: 12px; font-weight: 500; }}
    </style>
</head>
<body>

<!-- OUTER WRAPPER -->
<table width="100%" cellpadding="0" cellspacing="0" style="background-color: #F3F4F6; padding: 32px 16px;">
    <tr>
        <td align="center">
            <!-- MAIN CARD -->
            <table width="600" cellpadding="0" cellspacing="0" class="card">
                
                <!-- HEADER -->
                <tr>
                    <td class="header-bg" style="padding: 28px 32px;">
                        <table width="100%" cellpadding="0" cellspacing="0">
                            <tr>
                                <td>
                                    <span style="font-size: 20px; font-weight: 600; color: #FFFFFF;">📊 گزارش تجمیعی آنکال / آنسایت</span>
                                </td>
                            </tr>
                            <tr>
                                <td style="padding-top: 6px;">
                                    <span style="font-size: 13px; color: #94A3B8;">بانک {bank} | {x}</span>
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>
                <tr><td class="header-accent"></td></tr>

                <!-- BODY CONTENT -->
                <tr>
                    <td style="padding: 32px;">
                        <p class="text-primary" style="margin: 0 0 16px 0;">با سلام و احترام</p>
                        <p class="text-primary" style="margin: 0 0 24px 0;">
                            بدینوسیله لیست تجمیعی همکاران آنکال و آنسایت بانک <b>{bank}</b> مربوط به <b>{x}</b> تقدیم حضورتان می‌گردد.
                        </p>

                        <!-- STAT TILES -->
                        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
                            <tr>
                                <td width="33.33%" style="padding: 6px;">
                                    <table width="100%" cellpadding="0" cellspacing="0" class="stat-tile tile-blue">
                                        <tr><td>
                                            <span class="stat-number" style="color: #1D4ED8;">{total_count}</span>
                                            <span class="stat-label" style="color: #1E40AF;">تعداد کل</span>
                                        </td></tr>
                                    </table>
                                </td>
                                <td width="33.33%" style="padding: 6px;">
                                    <table width="100%" cellpadding="0" cellspacing="0" class="stat-tile tile-green">
                                        <tr><td>
                                            <span class="stat-number" style="color: #059669;">{on_call_count}</span>
                                            <span class="stat-label" style="color: #065F46;">آنکال</span>
                                        </td></tr>
                                    </table>
                                </td>
                                <td width="33.33%" style="padding: 6px;">
                                    <table width="100%" cellpadding="0" cellspacing="0" class="stat-tile tile-amber">
                                        <tr><td>
                                            <span class="stat-number" style="color: #D97706;">{on_site_count}</span>
                                            <span class="stat-label" style="color: #92400E;">آنسایت</span>
                                        </td></tr>
                                    </table>
                                </td>
                            </tr>
                        </table>

                        <p class="text-secondary" style="margin: 0;">
                            خواهشمند است دستور فرمایید اقدامات لازم در این خصوص مبذول گردد.
                        </p>
                        <p class="text-primary" style="margin: 24px 0 0 0; font-weight: 600;">با تشکر</p>
                    </td>
                </tr>

                <!-- FOOTER -->
                <tr>
                    <td style="background-color: #F9FAFB; border-top: 1px solid #E5E7EB; padding: 16px 32px; text-align: center;">
                        <span style="font-size: 11px; color: #9CA3AF;">
                            Northstar Delivery &bull; APM
                        </span>
                    </td>
                </tr>

            </table>
        </td>
    </tr>
</table>

</body>
</html>
"""

EMPLOYEE_TABLE_EMAIL_BODY = """
<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Employee List</title>
    <style>
        body {{ margin: 0; padding: 0; background-color: #F3F4F6; font-family: 'Segoe UI', 'B Nazanin', B Nazanin, B Nazanin, B Nazanin; direction: rtl; -webkit-font-smoothing: antialiased; }}
        table {{ border-collapse: collapse; mso-table-lspace: 0pt; mso-table-rspace: 0pt; }}
        
        .card {{ background: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 8px; overflow: hidden; }}
        .header-bg {{ background-color: #0F172A; }}
        .header-accent {{ height: 3px; background: linear-gradient(90deg, #0078D4, #38BDF8); }}
        
        .text-primary {{ color: #111827; font-size: 14px; line-height: 1.8; }}
        .text-secondary {{ color: #6B7280; font-size: 13px; }}
        
        .info-bar {{ background-color: #F8FAFC; border: 1px solid #E2E8F0; border-right: 3px solid #0078D4; border-radius: 6px; padding: 12px 16px; }}
        
        .stat-tile {{ border-radius: 8px; padding: 16px; text-align: center; border: 1px solid transparent; }}
        .tile-blue {{ background-color: #EFF6FF; border-color: #BFDBFE; }}
        .tile-green {{ background-color: #ECFDF5; border-color: #A7F3D0; }}
        .tile-amber {{ background-color: #FFFBEB; border-color: #FDE68A; }}
        .stat-number {{ font-family: 'Segoe UI', B Nazanin, B Nazanin; font-size: 24px; font-weight: 700; display: block; margin-bottom: 2px; }}
        .stat-label {{ font-size: 11px; font-weight: 500; }}

        /* Table Styles */
        .data-table {{ width: 100%; border-collapse: collapse; border: 1px solid #E5E7EB; border-radius: 6px; overflow: hidden; }}
        .data-table th {{ background-color: #F9FAFB; color: #374151; font-size: 12px; font-weight: 600; padding: 12px 16px; text-align: right; border-bottom: 1px solid #E5E7EB; }}
        .data-table td {{ font-size: 13px; color: #4B5563; padding: 12px 16px; text-align: right; border-bottom: 1px solid #F3F4F6; }}
        .data-table tr:last-child td {{ border-bottom: none; }}
        
        /* Status Pills */
        .pill {{ display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 11px; font-weight: 600; line-height: 1.5; }}
        .pill-call {{ background-color: #DBEAFE; color: #1E40AF; }}
        .pill-site {{ background-color: #D1FAE5; color: #065F46; }}
    </style>
</head>
<body>

<table width="100%" cellpadding="0" cellspacing="0" style="background-color: #F3F4F6; padding: 32px 16px;">
    <tr>
        <td align="center">
            <table width="700" cellpadding="0" cellspacing="0" class="card">
                
                <!-- HEADER -->
                <tr>
                    <td class="header-bg" style="padding: 28px 32px;">
                        <span style="font-size: 20px; font-weight: 600; color: #FFFFFF;">📋 لیست آنکال / آنسایت</span>
                        <br>
                        <span style="font-size: 13px; color: #94A3B8; margin-top: 4px; display: inline-block;">{x}</span>
                    </td>
                </tr>
                <tr><td class="header-accent"></td></tr>

                <!-- BODY -->
                <tr>
                    <td style="padding: 32px;">
                        <p class="text-primary" style="margin: 0 0 8px 0;">با سلام و احترام</p>
                        <p class="text-secondary" style="margin: 0 0 24px 0;">
                            همکاران گرامی، با توجه به <b>{x}</b>، لیست آنکال / آنسایت به شرح زیر می‌باشد:
                        </p>

                        <!-- FILE INFO BAR -->
                        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
                            <tr><td class="info-bar">
                                <span style="font-size: 12px; color: #64748B;">📄 لاین: </span>
                                <span style="font-size: 12px; font-weight: 600; color: #0F172A;">{file_name}</span>
                            </td></tr>
                        </table>

                        <!-- STAT TILES -->
                        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
                            <tr>
                                <td width="33.33%" style="padding: 4px;">
                                    <table width="100%" cellpadding="0" cellspacing="0" class="stat-tile tile-blue">
                                        <tr><td>
                                            <span class="stat-number" style="color: #1D4ED8;">{total_count}</span>
                                            <span class="stat-label" style="color: #1E40AF;">تعداد کل</span>
                                        </td></tr>
                                    </table>
                                </td>
                                <td width="33.33%" style="padding: 4px;">
                                    <table width="100%" cellpadding="0" cellspacing="0" class="stat-tile tile-green">
                                        <tr><td>
                                            <span class="stat-number" style="color: #059669;">{on_call_count}</span>
                                            <span class="stat-label" style="color: #065F46;">آنکال</span>
                                        </td></tr>
                                    </table>
                                </td>
                                <td width="33.33%" style="padding: 4px;">
                                    <table width="100%" cellpadding="0" cellspacing="0" class="stat-tile tile-amber">
                                        <tr><td>
                                            <span class="stat-number" style="color: #D97706;">{on_site_count}</span>
                                            <span class="stat-label" style="color: #92400E;">آنسایت</span>
                                        </td></tr>
                                    </table>
                                </td>
                            </tr>
                        </table>

                        <!-- DATA TABLE -->
                        {table_html}

                        <!-- FOOTER TEXT -->
                        <p class="text-secondary" style="margin: 24px 0 8px 0;">خواهشمند است نسبت به موارد فوق اقدام فرمایید.</p>
                        <p class="text-primary" style="margin: 0; font-weight: 600;">با تشکر</p>
                    </td>
                </tr>

                <!-- BOTTOM BAR -->
                <tr>
                    <td style="background-color: #F9FAFB; border-top: 1px solid #E5E7EB; padding: 16px 32px; text-align: center;">
                        <span style="font-size: 11px; color: #9CA3AF;">
                            Northstar Delivery &bull; APM
                        </span>
                    </td>
                </tr>

            </table>
        </td>
    </tr>
</table>

</body>
</html>
"""

def generate_employee_table_html(employees: list[dict]) -> str:
    """
    Generates the HTML table for the employees.
    Expected employee dict keys: 'name', 'personnel_id', 'department', 'status' ('on_call' or 'on_site')
    """
    
    # Table Header
    html = """
    <table class="data-table" cellpadding="0" cellspacing="0">
        <thead>
            <tr>
                <th style="width: 40%;">تیم</th>
                <th style="width: 20%;">شماره پرسنلی</th>
                <th style="width: 25%;">واحد سازمانی</th>
                <th style="width: 15%;">وضعیت</th>
            </tr>
        </thead>
        <tbody>
    """
    
    # Table Rows
    for emp in employees:
        # Determine Pill Class and Text based on status
        if emp.get('status') == 'on_call':
            pill_class = "pill pill-call"
            pill_text = "آنکال"
        else:
            pill_class = "pill pill-site"
            pill_text = "آنسایت"
            
        html += f"""
            <tr>
                <td style="font-weight: 500; color: #111827;">{emp.get('name', '-')}</td>
                <td>{emp.get('personnel_id', '-')}</td>
                <td>{emp.get('department', '-')}</td>
                <td><span class="{pill_class}">{pill_text}</span></td>
            </tr>
        """
        
    # Close Table
    html += """
        </tbody>
    </table>
    """
    
    return html

# ===================== SAFETY FUNCTIONS =====================

def _normalize_spaces(value):
    """Normalize whitespace without silently accepting multiline input."""
    if value is None:
        return ""
    return re.sub(r"[ \t]+", " ", str(value)).strip()


def _contains_control_characters(value):
    return any(ord(ch) < 32 and ch not in ("\t", "\n", "\r") for ch in str(value))


def _contains_suspicious_text(value):
    return bool(SUSPICIOUS_TEXT_PATTERN.search(str(value or "")))


def validate_release_number(value):
    value = _normalize_spaces(value)
    if not re.fullmatch(r"[0-9۰-۹]{1,10}", value):
        raise ValueError("Release number must contain digits only (maximum 10 digits).")
    return value


def validate_live_date(value):
    """
    Accept examples such as:
      12 تیر
      جمعه 16 مرداد
      جمعه 16 مرداد 1405
    Reject paths, commands, line breaks, quotes, and arbitrary text.
    """
    raw = str(value or "")

    if "\n" in raw or "\r" in raw or _contains_control_characters(raw):
        raise ValueError("Live date must be a single line.")

    value = _normalize_spaces(raw)

    if not value or len(value) > 40:
        raise ValueError("Live date is empty or too long.")

    if _contains_suspicious_text(value):
        raise ValueError("A command or file path was detected in the live date.")

    # These characters are never needed in the approved Persian date format.
    if re.search(r"[\\/:;|<>\"'`$&]", value):
        raise ValueError("Live date contains forbidden characters.")

    weekdays = (
        r"شنبه|یک[‌ -]?شنبه|دو[‌ -]?شنبه|سه[‌ -]?شنبه|"
        r"چهار[‌ -]?شنبه|پنج[‌ -]?شنبه|جمعه"
    )
    months = "|".join(map(re.escape, PERSIAN_MONTHS))
    date_pattern = re.compile(
        rf"^(?:(?:{weekdays})\s+)?[0-9۰-۹]{{1,2}}\s+(?:{months})"
        rf"(?:\s+[0-9۰-۹]{{4}})?$"
    )

    if not date_pattern.fullmatch(value):
        raise ValueError(
            "Invalid date format. Use a value such as '12 تیر' or 'جمعه 16 مرداد'."
        )

    return value


def validate_bank_name(value):
    raw = str(value or "")
    if "\n" in raw or "\r" in raw or _contains_control_characters(raw):
        raise ValueError("Bank name must be a single line.")

    value = _normalize_spaces(raw)
    if not value or len(value) > MAX_DYNAMIC_TEXT_LENGTH:
        raise ValueError("Bank name is empty or too long.")

    if _contains_suspicious_text(value):
        raise ValueError("A command or file path was detected in the bank name.")

    if re.search(r"[\\/:;|<>\"'`$]", value):
        raise ValueError("Bank name contains forbidden characters.")

    return value


def validate_email_address(value):
    email_value = str(value or "").strip()
    if not email_value or "\n" in email_value or "\r" in email_value:
        raise ValueError("Email address is empty or contains a line break.")
    if len(email_value) > 254 or not EMAIL_PATTERN.fullmatch(email_value):
        raise ValueError(f"Invalid email address: {email_value!r}")
    return email_value


def validate_recipient_string(recipient_string, field_name, required=False):
    raw = str(recipient_string or "").strip()
    if not raw:
        if required:
            raise ValueError(f"{field_name} recipient list is empty.")
        return []

    if "\n" in raw or "\r" in raw:
        raise ValueError(f"{field_name} recipient list contains a line break.")

    recipients = [part.strip() for part in raw.split(";") if part.strip()]
    if required and not recipients:
        raise ValueError(f"{field_name} recipient list is empty.")

    validated = []
    for recipient in recipients:
        email_value = validate_email_address(recipient)
        if email_value.lower() not in {item.lower() for item in validated}:
            validated.append(email_value)
    return validated


def validate_outgoing_email(to_recipients, cc_recipients, subject, html_body, attachment_path=None):
    """Validate the complete email before Outlook is opened."""
    to_list = validate_recipient_string(to_recipients, "TO", required=True)
    cc_list = validate_recipient_string(cc_recipients, "CC", required=False)

    subject_value = str(subject or "").strip()
    if not subject_value or len(subject_value) > MAX_SUBJECT_LENGTH:
        raise ValueError("Email subject is empty or too long.")
    if "\n" in subject_value or "\r" in subject_value or _contains_control_characters(subject_value):
        raise ValueError("Email subject contains a line break or control character.")
    if _contains_suspicious_text(subject_value):
        raise ValueError("A command or file path was detected in the email subject.")

    body_value = str(html_body or "")
    if not body_value:
        raise ValueError("Email body is empty.")
    if _contains_suspicious_text(body_value):
        raise ValueError("A command or file path was detected in the email body.")

    if attachment_path:
        attachment_path = os.path.abspath(str(attachment_path))
        if not os.path.isfile(attachment_path):
            raise ValueError(f"Attachment does not exist: {attachment_path}")
        if not attachment_path.lower().endswith((".xlsx", ".xlsm")):
            raise ValueError("Only .xlsx or .xlsm attachments are allowed.")

    return "; ".join(to_list), "; ".join(cc_list), subject_value, body_value


def read_release_number(default_value):
    while True:
        raw = input(f"Release Number [{default_value}]: ")
        candidate = raw.strip() or default_value
        try:
            return validate_release_number(candidate)
        except ValueError as exc:
            print(f"\nBLOCKED: {exc}")
            print("Nothing has been sent. Please enter the release number again.\n")


def read_live_date(default_value):
    while True:
        raw = input(f"Date of Live [{default_value}]: ")
        candidate = raw.strip() or default_value
        try:
            return validate_live_date(candidate)
        except ValueError as exc:
            print(f"\nBLOCKED: {exc}")
            print("Nothing has been sent. Please enter only the live date.\n")


def require_final_send_confirmation(release, live_date, selected_banks):
    print("\n" + "=" * 60)
    print("FINAL SAFETY CHECK - NO EMAIL HAS BEEN SENT YET")
    print("=" * 60)
    print(f"Release : {release}")
    print(f"Date    : {live_date}")
    print(f"Banks   : {', '.join(selected_banks)}")
    print("\nReview these values carefully.")
    confirmation = input(
        f"Type {SEND_CONFIRMATION_TEXT} exactly to allow Outlook to send emails: "
    ).strip()

    if confirmation != SEND_CONFIRMATION_TEXT:
        print("\nCANCELLED. No email was sent and no Excel data was cleared.")
        return False
    return True


# ===================== HELPER FUNCTIONS =====================

def parse_column_e(cell_value):
    if cell_value is None:
        return {}
    s = str(cell_value).strip()
    if not s or s.lower() in ('nan', 'none', ''):
        return {}
    result = {}
    lines = s.split('\n')
    for line in lines:
        line = line.strip()
        if not line:
            continue
        parts = re.split(r'\s*[|│]\s*', line, maxsplit=1)
        if len(parts) == 2:
            bank = parts[0].strip()
            status_raw = parts[1].strip()
            compact = re.sub(r'[^a-zA-Z]', '', status_raw).lower()
            if compact == 'oncall':
                result[bank] = 'On call'
            elif compact == 'onsite':
                result[bank] = 'On site'
            else:
                result[bank] = status_raw
        else:
            compact = re.sub(r'[^a-zA-Z]', '', line).lower()
            if compact == 'oncall':
                result['_default'] = 'On call'
            elif compact == 'onsite':
                result['_default'] = 'On site'
    return result

def get_status_for_bank(cell_value, bank_name):
    parsed = parse_column_e(cell_value)
    if bank_name in parsed:
        return parsed[bank_name]
    if '_default' in parsed:
        return parsed['_default']
    return None

def build_x_value(bank_name, release_number, live_date):
    return X_TEMPLATE.format(release=release_number, bank=bank_name, date=live_date)

def send_email_via_outlook(recipient_email, subject, html_body, attachment_path=None):
    try:
        safe_to, safe_cc, safe_subject, safe_body = validate_outgoing_email(
            recipient_email, "", subject, html_body, attachment_path
        )

        # Outlook is opened only after every safety check passes.
        outlook = win32.Dispatch("Outlook.Application")
        mail = outlook.CreateItem(0)
        mail.To = safe_to
        mail.Subject = safe_subject
        mail.HTMLBody = safe_body
        if attachment_path:
            mail.Attachments.Add(os.path.abspath(attachment_path))
        mail.Send()
        return True, "Sent successfully via Outlook"
    except Exception as e:
        return False, f"BLOCKED / FAILED: {e}"


def send_email_via_outlook_with_cc(to_recipients, cc_recipients, subject, html_body, attachment_path=None):
    try:
        safe_to, safe_cc, safe_subject, safe_body = validate_outgoing_email(
            to_recipients, cc_recipients, subject, html_body, attachment_path
        )

        # Outlook is opened only after every safety check passes.
        outlook = win32.Dispatch("Outlook.Application")
        mail = outlook.CreateItem(0)
        mail.To = safe_to
        if safe_cc:
            mail.CC = safe_cc
        mail.Subject = safe_subject
        mail.HTMLBody = safe_body
        if attachment_path:
            mail.Attachments.Add(os.path.abspath(attachment_path))
        mail.Send()
        return True, "Sent successfully via Outlook"
    except Exception as e:
        return False, f"BLOCKED / FAILED: {e}"

def find_excel_files(folder_path):
    excel_files = []
    try:
        for root, dirs, files in os.walk(folder_path):
            for file in files:
                if file.endswith(('.xlsx', '.xlsm')):
                    if not file.startswith("Combined_") and not file.startswith("لیست آنکال"):
                        full_path = os.path.join(root, file)
                        excel_files.append(full_path)
    except Exception as e:
        print(f"Error accessing folder: {e}")
    return excel_files

# ===================== CORE LOGIC =====================

def combine_excel_files(folder_path, release_number, live_date):
    """Combine all Excel files, parsing Column J (banks) and Column E (status)."""
    # Suppress the openpyxl data validation warning during pandas read
    warnings.filterwarnings('ignore', message="Data Validation extension")
    
    if not os.path.exists(folder_path):
        print(f"Folder not found: {folder_path}")
        return None, None, []

    excel_files = find_excel_files(folder_path)
    if not excel_files:
        print(f"No Excel files found in: {folder_path}")
        return None, None, []

    print(f"Found {len(excel_files)} Excel file(s)")
    print("=" * 50)

    all_data = []
    processed_files = set()

    for file_path in excel_files:
        file_name = os.path.basename(file_path)
        print(f"\nProcessing: {file_name}")
        try:
            excel_file = pd.ExcelFile(file_path)
            sheet_names = list(excel_file.sheet_names)
            excel_file.close()  # release the file handle (Windows keeps the file locked otherwise)
            file_has_matches = False

            for sheet_name in sheet_names:
                df = pd.read_excel(file_path, sheet_name=sheet_name)

                if len(df.columns) < 10:
                    print(f"  ⚠ Sheet '{sheet_name}': Not enough columns ({len(df.columns)})")
                    continue

                col_e = df.columns[4]  # Column E
                col_j = df.columns[9]  # Column J
                sheet_matches = 0

                for idx, row in df.iterrows():
                    cell_e_val = row[col_e]
                    cell_j_val = row[col_j]

                    status_dict = parse_column_e(cell_e_val)
                    if not status_dict:
                        continue

                    banks_str = str(cell_j_val).strip() if pd.notna(cell_j_val) else ''
                    banks_str = banks_str.replace('،', ',').replace('؛', ',').replace(';', ',').replace('/', ',')
                    banks_list = [b.strip() for b in banks_str.split(',') if b.strip() and b.strip() != 'nan']

                    if not banks_list:
                        continue

                    for bank in banks_list:
                        status = get_status_for_bank(cell_e_val, bank)
                        if status in ('On call', 'On site'):
                            new_row = row.copy()
                            new_row[col_j] = bank
                            new_row[col_e] = status
                            new_row['Source_File'] = file_path
                            all_data.append(new_row)
                            sheet_matches += 1

                if sheet_matches > 0:
                    file_has_matches = True
                    print(f"  ✓ Sheet '{sheet_name}': {sheet_matches} person-bank record(s)")
                else:
                    print(f"  - Sheet '{sheet_name}': No matching rows")

            if file_has_matches:
                processed_files.add(file_path)

        except Exception as e:
            print(f"  ✗ Error processing {file_name}: {str(e)}")

    if not all_data:
        print("\nNo data found with 'On call' or 'On site' in column E")
        return None, None, []

    combined_df = pd.DataFrame(all_data).drop_duplicates()
    col_e = combined_df.columns[4]
    on_call_count = len(combined_df[combined_df[col_e] == 'On call'])
    on_site_count = len(combined_df[combined_df[col_e] == 'On site'])

    print("\n" + "=" * 50)
    print(f"SUMMARY:")
    print(f"  Total person-bank records: {len(combined_df)}")
    print(f"  - On call: {on_call_count}")
    print(f"  - On site: {on_site_count}")
    print(f"  Files with matches: {len(processed_files)}")

    safe_label = re.sub(r'[<>:"/\\|?*]', '', f"ریلیز{release_number}_{live_date}")

    # Save generated combined files inside the archive folder.
    archive_folder = os.path.join(folder_path, "archive")
    os.makedirs(archive_folder, exist_ok=True)

    output_filename = f"لیست آنکال {safe_label}.xlsx"
    output_path = os.path.join(archive_folder, output_filename)
    
    if os.path.exists(output_path):
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        output_filename = f"لیست آنکال {safe_label}_{timestamp}.xlsx"
        output_path = os.path.join(archive_folder, output_filename)

    output_df = combined_df.drop(columns=['Source_File'], errors='ignore')
    save_styled_excel(output_df, output_path)
    print(f"\n✓ Combined file saved: {output_path}")

    banks = sorted(combined_df.iloc[:, 9].dropna().unique())
    print(f"\nBanks found: {banks}")

    return output_path, combined_df, list(processed_files)


def save_styled_excel(df, output_path):
    with pd.ExcelWriter(output_path, engine='openpyxl') as writer:
        df.to_excel(writer, sheet_name='Combined_Data', index=False)
        worksheet = writer.sheets['Combined_Data']
        worksheet.sheet_view.rightToLeft = True

        header_fill = PatternFill(start_color="2F5496", end_color="2F5496", fill_type="solid")
        header_font = Font(color="FFFFFF", bold=True, size=11, name='Calibri')
        header_alignment = Alignment(horizontal='center', vertical='center', readingOrder=2)
        green_fill = PatternFill(start_color="92D050", end_color="92D050", fill_type="solid")
        yellow_fill = PatternFill(start_color="FFD700", end_color="FFD700", fill_type="solid")
        thin_border = Border(
            left=Side(style='thin'), right=Side(style='thin'),
            top=Side(style='thin'), bottom=Side(style='thin')
        )

        for col in range(1, len(df.columns) + 1):
            cell = worksheet.cell(row=1, column=col)
            cell.fill = header_fill
            cell.font = header_font
            cell.alignment = header_alignment
            cell.border = thin_border

        col_e_index = 5
        for row in range(2, len(df) + 2):
            for col in range(1, len(df.columns) + 1):
                cell = worksheet.cell(row=row, column=col)
                if col == col_e_index:
                    val = str(cell.value) if cell.value else ''
                    if 'On call' in val:
                        cell.fill = green_fill
                    elif 'On site' in val:
                        cell.fill = yellow_fill
                cell.border = thin_border
                cell.alignment = Alignment(horizontal='right', vertical='center', readingOrder=2)

        for column in worksheet.columns:
            max_length = 0
            column_letter = column[0].column_letter
            for cell in column:
                try:
                    if cell.value and len(str(cell.value)) > max_length:
                        max_length = len(str(cell.value))
                except Exception:
                    pass
            worksheet.column_dimensions[column_letter].width = min(max_length + 2, 50)

        worksheet.freeze_panes = 'A2'
        worksheet.auto_filter.ref = worksheet.dimensions


def build_html_table(df):
    col_e = df.columns[4]
    on_call_count = len(df[df[col_e] == 'On call'])
    on_site_count = len(df[df[col_e] == 'On site'])

    table_html = """
    <table width="100%" cellpadding="0" cellspacing="0"
           style="border-collapse:collapse; direction:rtl;
                  font-family:B Nazanin,'B Nazanin',B Nazanin; font-size:11pt;
                  border:1px solid #d0d5dd;">
    <tr>
        <td style="background-color:#1a2744; color:#ffffff; font-weight:bold; padding:12px 10px; text-align:center; border:1px solid #1a2744; width:45px;">ردیف</td>
        <td style="background-color:#1a2744; color:#ffffff; font-weight:bold; padding:12px 14px; text-align:center; border:1px solid #1a2744;">نام</td>
        <td style="background-color:#1a2744; color:#ffffff; font-weight:bold; padding:12px 14px; text-align:center; border:1px solid #1a2744;">تیم</td>
        <td style="background-color:#1a2744; color:#ffffff; font-weight:bold; padding:12px 14px; text-align:center; border:1px solid #1a2744; width:110px;">وضعیت</td>
        <td style="background-color:#1a2744; color:#ffffff; font-weight:bold; padding:12px 14px; text-align:center; border:1px solid #1a2744;">محصول پشتیبانی‌شده</td>
        <td style="background-color:#1a2744; color:#ffffff; font-weight:bold; padding:12px 14px; text-align:center; border:1px solid #1a2744;">بانک</td>
    </tr>
    """

    for row_idx, (_, row) in enumerate(df.iterrows(), start=1):
        status = str(row.iloc[4]).strip() if len(df.columns) > 4 else ''
        row_bg = "#f8f9fb" if row_idx % 2 == 0 else "#ffffff"

        if status == 'On call':
            badge = '<span style="background-color:#dcfce7; color:#166534; font-weight:bold; padding:4px 14px; border:1px solid #86efac; font-family:B Nazanin,B Nazanin; font-size:10pt;">&#9679; آنکال</span>'
        elif status == 'On site':
            badge = '<span style="background-color:#fef9c3; color:#854d0e; font-weight:bold; padding:4px 14px; border:1px solid #fde047; font-family:B Nazanin,B Nazanin; font-size:10pt;">&#9679; آنسایت</span>'
        else:
            badge = html.escape(status)

        first_name = str(row.iloc[0]).strip() if len(df.columns) > 0 else ''
        last_name = str(row.iloc[1]).strip() if len(df.columns) > 1 else ''
        supported_product = str(row.iloc[7]).strip() if len(df.columns) > 7 else ''
        bank_name = str(row.iloc[9]).strip() if len(df.columns) > 9 else ''

        first_name = '' if first_name == 'nan' else html.escape(first_name)
        last_name = '' if last_name == 'nan' else html.escape(last_name)
        supported_product = '' if supported_product == 'nan' else html.escape(supported_product)
        bank_name = '' if bank_name == 'nan' else html.escape(bank_name)

        table_html += f"""
        <tr>
            <td style="background-color:{row_bg}; padding:10px; text-align:center; border:1px solid #e2e5ea; color:#6b7280; font-size:10pt;">{row_idx}</td>
            <td style="background-color:{row_bg}; padding:10px 14px; text-align:right; border:1px solid #e2e5ea; color:#1f2937;">{first_name}</td>
            <td style="background-color:{row_bg}; padding:10px 14px; text-align:right; border:1px solid #e2e5ea; color:#1f2937;">{last_name}</td>
            <td style="background-color:{row_bg}; padding:10px 14px; text-align:center; border:1px solid #e2e5ea;">{badge}</td>
            <td style="background-color:{row_bg}; padding:10px 14px; text-align:right; border:1px solid #e2e5ea; color:#1f2937;">{supported_product}</td>
            <td style="background-color:{row_bg}; padding:10px 14px; text-align:right; border:1px solid #e2e5ea; color:#1f2937; font-weight:bold;">{bank_name}</td>
        </tr>
        """

    table_html += "</table>"
    return table_html, on_call_count, on_site_count

def get_cc_emails_from_banks_sheet(file_path, bank_name):
    """
    Read the 'banks' sheet from an Excel file.
    Column A = Bank Name, Column B = Email Address
    Returns ALL emails from the sheet (regardless of bank name).
    """
    cc_emails = []
    try:
        excel_file = pd.ExcelFile(file_path)
        sheet_names = list(excel_file.sheet_names)
        excel_file.close()  # release the file handle (Windows keeps the file locked otherwise)

        # Find the 'banks' sheet (case-insensitive)
        banks_sheet = None
        for sheet in sheet_names:
            if sheet.lower().strip() in ('banks', 'bank'):
                banks_sheet = sheet
                break

        if banks_sheet is None:
            print(f"     ⚠ No 'banks' sheet found in {os.path.basename(file_path)}")
            return cc_emails

        # Read without header (raw data)
        df = pd.read_excel(file_path, sheet_name=banks_sheet, header=None)

        if len(df.columns) < 2:
            print(f"     ⚠ 'banks' sheet has less than 2 columns")
            return cc_emails

        print(f"     🔍 Reading ALL emails from banks sheet (ignoring bank name filter)...")

        # Column A (index 0) = Bank Name
        # Column B (index 1) = Email
        for idx, row in df.iterrows():
            # Skip the header row
            if idx == 0:
                continue

            email_val = str(row.iloc[1]).strip() if pd.notna(row.iloc[1]) else ''

            # Skip empty email cells
            if not email_val or email_val.lower() in ('nan', 'none', ''):
                continue

            # Handle multiple emails in one cell (separated by ; , etc.)
            emails = re.split(r'[,;،؛\s]+', email_val)
            for email in emails:
                email = email.strip()
                if '@' in email and email.lower() not in ('nan', 'none', ''):
                    if email not in cc_emails:
                        cc_emails.append(email)
                        bank_val = str(row.iloc[0]).strip() if pd.notna(row.iloc[0]) else '(unknown)'
                        print(f"       + Added email: {email} (bank: {bank_val})")

        if not cc_emails:
            print(f"     ⚠ No emails found in banks sheet")
        else:
            print(f"     ✓ Total CC emails collected: {len(cc_emails)}")

    except Exception as e:
        print(f"     ⚠ Could not read banks sheet: {e}")
        import traceback
        traceback.print_exc()

    return cc_emails

def send_combined_file_to_manager(output_path, combined_df, x_value, bank_name):
    print("\n" + "=" * 50)
    print(f"SENDING COMBINED FILE TO MANAGER - Bank: {bank_name}")
    print("=" * 50)

    if not output_path or not os.path.exists(output_path):
        print("✗ Combined file not found")
        return False

    col_e = combined_df.columns[4]
    on_call_count = len(combined_df[combined_df[col_e] == 'On call'])
    on_site_count = len(combined_df[combined_df[col_e] == 'On site'])
    total_count = len(combined_df)

    subject = MANAGER_EMAIL_SUBJECT.format(bank=bank_name)
    body = MANAGER_EMAIL_BODY.format(
        bank=html.escape(bank_name), x=html.escape(x_value),
        total_count=total_count,
        on_call_count=on_call_count,
        on_site_count=on_site_count
    )

    print(f"Recipient: {MANAGER_EMAIL}")
    print(f"Subject: {subject}")
    print(f"Counts: Total={total_count}, OnCall={on_call_count}, OnSite={on_site_count}")

    success, message = send_email_via_outlook(MANAGER_EMAIL, subject, body, output_path)
    print(f"{'✓' if success else '✗'} {message}")
    return success


def send_emails_per_file(bank_df, x_value, bank_name, folder_path):
    """Send ONE email per source Excel file with HTML table."""
    print("\n" + "=" * 50)
    print(f"SENDING EMAILS PER FILE - Bank: {bank_name}")
    print("=" * 50)

    if 'Source_File' not in bank_df.columns:
        print("✗ 'Source_File' column not found.")
        return False

    grouped = bank_df.groupby('Source_File')
    total_sent = 0
    total_failed = 0

    for source_file, group_df in grouped:
        # source_file is now the FULL PATH
        source_path = source_file
        if not os.path.isabs(source_path):
            source_path = os.path.join(folder_path, source_path)

        display_name = os.path.basename(source_path)
        print(f"\n  📄 File: {display_name} ({len(group_df)} row(s))")

        # ===== GET CC EMAILS FROM THE "BANKS" SHEET =====
        cc_emails = get_cc_emails_from_banks_sheet(source_path, bank_name)

        if cc_emails:
            print(f"     📋 Found CC emails from 'banks' sheet: {cc_emails}")
        else:
            print(f"     ⚠ No CC emails found in 'banks' sheet for bank '{bank_name}'")

        # ===== GET TO EMAILS FROM COLUMN C OF SHEET1 =====
        to_emails = []
        if len(group_df.columns) > 2:
            col_c = group_df.columns[2]
            for _, row in group_df.iterrows():
                raw_email = row[col_c]
                if pd.isna(raw_email):
                    continue
                email = str(raw_email).strip().rstrip(';,')
                if '@' in email and email.lower() not in ('nan', 'none', ''):
                    if email not in to_emails:
                        to_emails.append(email)

        print(f"     🔍 TO emails ({len(to_emails)}): {to_emails}")
        print(f"     🔍 CC emails ({len(cc_emails)}): {cc_emails}")

        # Fail closed: CC-only email is not allowed. A valid TO recipient is mandatory.
        if not to_emails:
            print(f"     ✗ BLOCKED: No valid TO email found. This file will not be sent.")
            total_failed += 1
            continue

        to_recipients = "; ".join(to_emails) if to_emails else ""
        cc_recipients = "; ".join(cc_emails) if cc_emails else ""

        table_html, on_call_count, on_site_count = build_html_table(group_df)
        file_name = os.path.splitext(display_name)[0]

        body = EMPLOYEE_TABLE_EMAIL_BODY.format(
            x=html.escape(x_value),
            file_name=html.escape(file_name),
            table_html=table_html,
            total_count=len(group_df),
            on_call_count=on_call_count,
            on_site_count=on_site_count
        )

        subject = x_value

        print(f"     → Sending To: {to_recipients}")
        if cc_recipients:
            print(f"     → Sending CC: {cc_recipients}")
        else:
            print(f"     ⚠ WARNING: CC list is EMPTY!")

        success, msg = send_email_via_outlook_with_cc(to_recipients, cc_recipients, subject, body)
        if success:
            print(f"     ✓ Sent successfully")
            total_sent += 1
        else:
            print(f"     ✗ Failed: {msg}")
            total_failed += 1

    print(f"\n  EMAILS SENT: {total_sent} | FAILED: {total_failed}")
    return total_sent > 0 and total_failed == 0

import time
import gc
import pythoncom

# Tracks workbooks whose previous-release name colors were already refreshed
# during this script run. This prevents clearing colors again when the same
# workbook contains more than one selected bank.
_LAST_RELEASE_COLORS_PREPARED = set()

def reset_columns_e_and_j(file_paths, bank_name):
    """
    Clear processed bank from columns E & J using Excel COM automation.
    Fixed: SaveAs → Save, retry logic, proper COM initialization.
    Returns the list of files that could NOT be updated (empty when every file was handled).
    """
    print("\n" + "=" * 50)
    print(f"CLEARING COLUMNS E & J for bank: {bank_name}")
    print("=" * 50)

    if not file_paths:
        print("No files to process.")
        return []

    # Deduplicate file paths (case-insensitive) to avoid processing same file twice
    seen = set()
    unique_paths = []
    for fp in file_paths:
        normalized = os.path.normcase(os.path.abspath(fp))
        if normalized not in seen:
            seen.add(normalized)
            unique_paths.append(fp)
    file_paths = unique_paths

    files_updated = 0
    excel_app = None
    failed_files = []
    handled = set()

    # Force garbage collection to release any pandas file handles
    gc.collect()
    time.sleep(1)

    try:
        # Initialize COM for this thread explicitly
        pythoncom.CoInitialize()

        excel_app = win32.DispatchEx("Excel.Application")
        excel_app.Visible = False
        excel_app.DisplayAlerts = False
        excel_app.AskToUpdateLinks = False
        # DO NOT set AutomationSecurity = 3 here; it interferes with .xlsm Save
        excel_app.ScreenUpdating = False

        for file_path in file_paths:
            file_name = os.path.basename(file_path)
            handled.add(file_path)

            if not os.path.exists(file_path):
                print(f"  ⚠ File not found, skipping: {file_name}")
                failed_files.append(file_path)
                continue

            wb = None
            try:
                abs_path = os.path.abspath(file_path)
                history_key = os.path.normcase(abs_path)
                prepare_last_release_colors = history_key not in _LAST_RELEASE_COLORS_PREPARED

                # Open workbook
                wb = excel_app.Workbooks.Open(
                    abs_path,
                    UpdateLinks=0,
                    ReadOnly=False,
                    IgnoreReadOnlyRecommended=True,
                    Notify=False
                )
                file_changed = False

                for ws in wb.Worksheets:
                    # Skip non-data sheets
                    if ws.Name.lower() in ('banks', 'bank', '_dv_oncall', 'banks1'):
                        continue

                    # Refresh the previous-release visual history once per workbook.
                    # Only remove the exact colors created by this script in Column A,
                    # leaving all unrelated Excel formatting untouched.
                    if prepare_last_release_colors:
                        last_name_row = ws.Cells(ws.Rows.Count, 1).End(-4162).Row  # xlUp
                        for name_row_idx in range(2, last_name_row + 1):
                            name_cell = ws.Cells(name_row_idx, 1)
                            try:
                                existing_color = int(name_cell.Interior.Color)
                            except Exception:
                                existing_color = None
                            if existing_color in (5296274, 55295):  # #92D050 / #FFD700
                                name_cell.Interior.ColorIndex = -4142  # xlColorIndexNone

                    rows_modified = 0
                    last_row = ws.Cells(ws.Rows.Count, 10).End(-4162).Row  # xlUp
                    if last_row < 2:
                        continue

                    for row_idx in range(2, last_row + 1):
                        cell_j = ws.Cells(row_idx, 10)  # Column J
                        cell_e = ws.Cells(row_idx, 5)   # Column E

                        j_val = cell_j.Value
                        if j_val is None:
                            continue

                        j_str = str(j_val).strip()
                        if not j_str or j_str.lower() == 'nan':
                            continue

                        banks_in_j = [b.strip() for b in re.split(r'[,،؛;/]', j_str) if b.strip()]
                        if bank_name not in banks_in_j:
                            continue

                        remaining_banks = [b for b in banks_in_j if b != bank_name]

                        e_val = cell_e.Value

                        # Save this release's assignment visually for the next release.
                        # Column A is the employee name.
                        previous_status = get_status_for_bank(e_val, bank_name)
                        name_cell = ws.Cells(row_idx, 1)
                        if previous_status == 'On call':
                            name_cell.Interior.Color = 5296274  # #92D050 green
                        elif previous_status == 'On site':
                            name_cell.Interior.Color = 55295    # #FFD700 yellow

                        e_str = str(e_val).strip() if e_val else ''
                        e_lines = e_str.split('\n')
                        new_e_lines = []

                        for line in e_lines:
                            line = line.strip()
                            if not line:
                                continue
                            parts = re.split(r'\s*[|│]\s*', line, maxsplit=1)
                            if len(parts) >= 1 and parts[0].strip() == bank_name:
                                continue
                            new_e_lines.append(line)

                        if len(remaining_banks) == 0:
                            cell_j.Value = ""
                            cell_e.Value = ""
                        else:
                            cell_j.Value = ', '.join(remaining_banks)
                            cell_e.Value = '\n'.join(new_e_lines) if new_e_lines else ""

                        rows_modified += 1

                    if rows_modified > 0:
                        print(f"  ✓ {file_name} / {ws.Name}: {rows_modified} row(s) updated")
                        file_changed = True

                if file_changed:
                    # ===== FIX: Use Save() instead of SaveAs() =====
                    # SaveAs can trigger hidden dialogs even with DisplayAlerts=False
                    # Save() keeps the original format and is safer
                    try:
                        wb.Save()
                        files_updated += 1
                        _LAST_RELEASE_COLORS_PREPARED.add(history_key)
                        print(f"  ✓ {file_name}: Saved successfully")
                    except Exception as save_err:
                        print(f"  ⚠ Save() failed: {save_err}")
                        # Fallback: try SaveAs with explicit format
                        try:
                            time.sleep(1)
                            if abs_path.lower().endswith('.xlsm'):
                                wb.SaveAs(abs_path, FileFormat=52)
                            else:
                                wb.SaveAs(abs_path, FileFormat=51)
                            files_updated += 1
                            _LAST_RELEASE_COLORS_PREPARED.add(history_key)
                            print(f"  ✓ {file_name}: Saved via SaveAs fallback")
                        except Exception as saveas_err:
                            print(f"  ✗ SaveAs also failed: {saveas_err}")
                            failed_files.append(file_path)

                wb.Close(False)
                wb = None
                time.sleep(0.5)  # Give COM time to release

            except Exception as e:
                print(f"  ✗ Error processing {file_name}: {e}")
                print(f"     → Make sure the file is NOT already open in Excel.")
                failed_files.append(file_path)
                if wb:
                    try:
                        wb.Close(False)
                    except Exception:
                        pass
                    wb = None

    except Exception as e:
        print(f"  ✗ Could not start Excel application: {e}")
        for file_path in file_paths:
            if file_path not in handled:
                failed_files.append(file_path)

    finally:
        if excel_app:
            try:
                while excel_app.Workbooks.Count > 0:
                    excel_app.Workbooks(1).Close(False)
                excel_app.DisplayAlerts = True
                excel_app.Quit()
            except Exception:
                pass
            excel_app = None

        # Release COM
        try:
            pythoncom.CoUninitialize()
        except Exception:
            pass

        # Force release any lingering COM references
        gc.collect()

    print(f"\n✓ Files updated: {files_updated}/{len(file_paths)}")
    return failed_files

# ===================== PREPARE / CLEAR =====================
# prepare() builds the whole plan (emails, archive files, what will be cleared) and sends nothing.
# clear() empties columns E and J for a bank only when every email that bank depends on was sent.

def _safe_console():
    """The progress messages use symbols; never let a narrow console encoding (or a pipe) stop the run."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors='replace')
        except Exception:
            pass


def normalize_bank(name):
    """Compare bank names regardless of Arabic/Persian letter forms and extra spaces."""
    text = str(name or "").replace("ي", "ی").replace("ك", "ک")
    return re.sub(r"\s+", " ", text).strip()


def _resolve_folder(folder_path=None):
    if folder_path is not None:
        return str(folder_path)
    return os.environ.get(FOLDER_ENV) or FOLDER_PATH


def _collect(folder_path, release, live_date):
    """Read and combine the team files (writes the combined archive file, as before)."""
    folder = str(folder_path)
    if not os.path.isdir(folder):
        raise RuntimeError(f"Folder not found: {folder}")
    sources = [p for p in find_excel_files(folder) if not os.path.basename(p).startswith("~$")]
    try:
        fingerprints = core.fingerprint(sources)
    except OSError as exc:
        raise RuntimeError(f"Could not read the on-call lists: {exc}") from exc
    output_path, combined_df, processed_files = combine_excel_files(folder, release, live_date)
    if combined_df is None or len(combined_df) == 0:
        raise RuntimeError("No data found with 'On call' or 'On site' in the on-call lists.")
    return {
        "folder": folder, "output_path": output_path, "combined_df": combined_df,
        "fingerprints": fingerprints,
    }


def _available_banks(combined_df):
    return sorted(str(b) for b in combined_df.iloc[:, 9].dropna().unique())


def _match_banks(wanted, available):
    """Banks of the data chosen by `wanted` ('all' or names), in the script's sorted order."""
    if wanted == "all":
        selected = list(available)
    else:
        if isinstance(wanted, str) or not wanted:
            raise RuntimeError("Choose 'all' or a list of banks.")
        selected = []
        for name in wanted:
            key = normalize_bank(name)
            matches = [b for b in available if normalize_bank(b) == key]
            if not matches:
                raise RuntimeError(f"Bank {str(name).strip()} was not found in today's lists")
            for b in matches:
                if b not in selected:
                    selected.append(b)
        selected = [b for b in available if b in selected]
    # One entry per bank: spellings that differ only in letter forms or spaces are the same bank (its rows
    # are found with normalize_bank, and the clear covers every spelling through data_names). The first
    # spelling, validated, is the bank's display name.
    banks, seen = [], set()
    for b in selected:
        try:
            name = validate_bank_name(b)
        except ValueError as exc:
            raise RuntimeError(f"Bank name rejected: {exc}") from exc
        key = normalize_bank(name)
        if key not in seen:
            seen.add(key)
            banks.append(name)
    return banks


def _checked(label, to_string, cc_string, subject, body, attachment_path=None):
    try:
        safe_to, safe_cc, safe_subject, safe_body = validate_outgoing_email(
            to_string, cc_string, subject, body, attachment_path)
    except ValueError as exc:
        raise RuntimeError(f"Email '{label}' failed the safety checks: {exc}") from exc
    to_list = [p for p in safe_to.split("; ") if p]
    cc_list = [p for p in safe_cc.split("; ") if p]
    return to_list, cc_list, safe_subject, safe_body


def _team_to_emails(group_df):
    to_emails = []
    if len(group_df.columns) > 2:
        col_c = group_df.columns[2]
        for _, row in group_df.iterrows():
            raw_email = row[col_c]
            if pd.isna(raw_email):
                continue
            email = str(raw_email).strip().rstrip(';,')
            if '@' in email and email.lower() not in ('nan', 'none', ''):
                if email not in to_emails:
                    to_emails.append(email)
    return to_emails


def _build_plan(collected, release, live_date, wanted_banks, run_dir, run_id, trigger, occurrence, now):
    run_dir = Path(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)
    folder = collected["folder"]
    combined_df = collected["combined_df"]
    banks = _match_banks(wanted_banks, _available_banks(combined_df))
    archive_folder = os.path.join(folder, "archive")
    os.makedirs(archive_folder, exist_ok=True)

    emails, blocked, clear_entries, after_sending = [], [], [], []
    archive_names = [os.path.basename(collected["output_path"])]

    def add_email(label, bank, to_list, cc_list, subject, body, attachments):
        number = len(emails) + 1
        html_file = f"email-{number}.html"
        (run_dir / html_file).write_text(body, encoding="utf-8")
        email_id = f"e{number}"
        emails.append({
            "id": email_id, "label": label, "group": bank, "to": to_list, "cc": cc_list,
            "subject": subject, "html_file": html_file, "attachments": attachments,
        })
        return email_id

    for bank in banks:
        x_value = build_x_value(bank, release, live_date)
        key = normalize_bank(bank)
        bank_df = combined_df[combined_df.iloc[:, 9].map(normalize_bank) == key].copy()
        if len(bank_df) == 0:
            raise RuntimeError(f"Bank {bank} has no rows in today's lists; nothing was prepared.")
        # The name as the team files write it (it may differ in spaces or letter forms): clear matches on it.
        data_names = sorted({str(b).strip() for b in bank_df.iloc[:, 9].dropna()})
        bank_email_ids = []

        # Bank-specific archive file (also the manager's attachment)
        safe_bank = re.sub(r'[<>:"/\\|?*]', '', bank)
        safe_x = re.sub(r'[<>:"/\\|?*]', '', x_value)
        bank_filename = f"لیست آنکال {safe_bank} {safe_x}.xlsx"
        bank_output_path = os.path.join(archive_folder, bank_filename)
        bank_df_output = bank_df.drop(columns=['Source_File'], errors='ignore')
        save_styled_excel(bank_df_output, bank_output_path)
        archive_names.append(bank_filename)
        attachment_copy = run_dir / bank_filename
        shutil.copyfile(bank_output_path, str(attachment_copy))

        # Manager email
        col_e = bank_df_output.columns[4]
        on_call_count = len(bank_df_output[bank_df_output[col_e] == 'On call'])
        on_site_count = len(bank_df_output[bank_df_output[col_e] == 'On site'])
        subject = MANAGER_EMAIL_SUBJECT.format(bank=bank)
        body = MANAGER_EMAIL_BODY.format(
            bank=html.escape(bank), x=html.escape(x_value), total_count=len(bank_df_output),
            on_call_count=on_call_count, on_site_count=on_site_count)
        label = f"Manager · {bank}"
        to_list, cc_list, subject, body = _checked(
            label, MANAGER_EMAIL, "", subject, body, attachment_copy)
        bank_email_ids.append(add_email(label, bank, to_list, cc_list, subject, body, [bank_filename]))

        # One email per source team file
        for source_file, group_df in bank_df.groupby('Source_File'):
            source_path = str(source_file)
            display_name = os.path.basename(source_path)
            label = f"{display_name} · {bank}"
            cc_emails = get_cc_emails_from_banks_sheet(source_path, bank)
            to_emails = _team_to_emails(group_df)
            if not to_emails:
                blocked.append({
                    "label": label, "group": bank,
                    "reason": "No valid To email in column C",
                    "consequence": f"Columns E and J for {bank} will not be cleared in any file.",
                })
                continue
            table_html, team_on_call, team_on_site = build_html_table(group_df)
            body = EMPLOYEE_TABLE_EMAIL_BODY.format(
                x=html.escape(x_value),
                file_name=html.escape(os.path.splitext(display_name)[0]),
                table_html=table_html, total_count=len(group_df),
                on_call_count=team_on_call, on_site_count=team_on_site)
            to_list, cc_list, subject, body = _checked(
                label, "; ".join(to_emails), "; ".join(cc_emails), x_value, body)
            bank_email_ids.append(add_email(label, bank, to_list, cc_list, subject, body, []))

        source_files = bank_df['Source_File'].dropna().astype(str).drop_duplicates().tolist()
        clear_entries.append({
            "kind": "oncall-bank", "bank": bank, "data_names": data_names, "files": source_files,
            "requires": bank_email_ids,
        })
        names = ", ".join(os.path.basename(f) for f in source_files)
        if any(b.get("group") == bank for b in blocked):
            after_sending.append(
                f"Columns E and J are NOT cleared for {bank} (a team file has no valid To email); "
                "nothing is cleared for this bank.")
        else:
            after_sending.append(
                f"Columns E and J are cleared for {bank} in {names}; "
                "names are coloured (green on call, yellow on site).")

    after_sending.append("Archive files written: " + ", ".join(archive_names) + ".")
    now = now or datetime.now()
    return {
        "version": 1,
        "run_id": run_id or "%s-oncall" % now.strftime("%Y%m%d-%H%M%S"),
        "script": "oncall",
        "trigger": trigger,
        "occurrence": occurrence,
        "prepared_at": now.isoformat(timespec="seconds"),
        "answers": {"release": release, "live_date": live_date,
                    "banks": "all" if wanted_banks == "all" else list(wanted_banks)},
        "emails": emails,
        "blocked": blocked,
        "clear": clear_entries,
        "after_sending": after_sending,
        "fingerprints": collected["fingerprints"],
    }


def prepare(answers, run_dir, folder_path=None, *, run_id=None, trigger='run-now',
            occurrence=None, now=None):
    """Build the plan for answers {"release", "live_date", "banks": "all" | [names]}. Sends nothing."""
    _safe_console()
    answers = answers or {}
    try:
        release = validate_release_number(answers.get("release"))
        live_date = validate_live_date(answers.get("live_date"))
    except ValueError as exc:
        raise RuntimeError(str(exc)) from exc
    wanted = answers.get("banks", "all")
    if wanted != "all" and (isinstance(wanted, str) or not wanted):
        raise RuntimeError("Choose 'all' or a list of banks.")
    collected = _collect(_resolve_folder(folder_path), release, live_date)
    return _build_plan(collected, release, live_date, wanted, run_dir, run_id, trigger, occurrence, now)


def clear(plan, sent_ids):
    """Clear columns E and J for each bank whose emails were all sent and that has no blocked team.
    Returns human messages for the banks and files that were not cleared."""
    _safe_console()
    sent = set(sent_ids)
    blocked_groups = [b.get('group') for b in plan.get('blocked', [])]
    messages = []
    for entry in plan.get('clear', []):
        if entry.get('kind') != 'oncall-bank':
            continue
        bank = entry['bank']
        if None in blocked_groups or any(normalize_bank(g) == normalize_bank(bank) for g in blocked_groups):
            messages.append(
                f"Columns E and J for {bank} were not cleared: a team file has no valid To email.")
            continue
        if not set(entry.get('requires', [])) <= sent:
            messages.append(
                f"Columns E and J for {bank} were not cleared: not every email for {bank} was sent.")
            continue
        failed_files = []
        for name in entry.get('data_names') or [bank]:
            for failed in reset_columns_e_and_j(entry.get('files', []), name):
                if failed not in failed_files:
                    failed_files.append(failed)
        for failed in failed_files:
            messages.append(
                f"Columns E and J for {bank} were not cleared in {os.path.basename(failed)}. "
                "Close it in Excel and clear them by hand.")
    return messages


def main():
    _safe_console()
    folder_path = _resolve_folder()

    print("=" * 60)
    print("ON CALL / ON SITE - AUTOMATED PROCESS")
    print("=" * 60)

    # Critical values are strictly validated. Suspicious terminal commands/paths are rejected.
    release = read_release_number(RELEASE_NUMBER)
    live_date = read_live_date(LIVE_DATE)

    print(f"\n  Release: {release} | Date: {live_date}")

    # Step 1: Combine
    try:
        collected = _collect(folder_path, release, live_date)
    except RuntimeError as exc:
        print(f"\n{exc}\nNo data. Exiting.")
        return 1
    combined_df = collected["combined_df"]

    # Step 2: Bank selection
    banks = _available_banks(combined_df)
    print(f"\nAvailable banks ({len(banks)}):")
    for i, bank in enumerate(banks):
        count = len(combined_df[combined_df.iloc[:, 9] == bank])
        print(f"  {i+1}. {bank} ({count} نفر)")

    choice = input("\nEnter bank numbers (comma-separated) or 'all': ").strip().lower()
    if choice == 'all':
        selected_banks = list(banks)
    else:
        try:
            indices = [int(x.strip()) for x in choice.split(',')]
            selected_banks = [banks[i-1] for i in indices if 1 <= i <= len(banks)]
        except Exception:
            print("Invalid input.")
            return 1

    if not selected_banks:
        print("No valid bank selected. Exiting without sending.")
        return 1

    try:
        selected_banks = [validate_bank_name(bank) for bank in selected_banks]
    except ValueError as exc:
        print(f"\nBLOCKED: {exc}")
        print("No email was sent and no Excel data was cleared.")
        return 1

    run_dir = Path(tempfile.mkdtemp(prefix='pi-planner-oncall-'))
    try:
        plan = _build_plan(collected, release, live_date, selected_banks, run_dir,
                           None, 'interactive', None, None)
    except RuntimeError as exc:
        print(f"\nBLOCKED: {exc}")
        print("No email was sent and no Excel data was cleared.")
        return 1

    print(f"\n{len(plan['emails'])} email(s) prepared.")
    for item in plan['blocked']:
        print(f"  BLOCKED: {item['label']} - {item['reason']}. {item['consequence']}")

    # A second independent barrier: sending is impossible without exact confirmation.
    if not require_final_send_confirmation(release, live_date, selected_banks):
        return 0

    changed = core.changed_files(plan['fingerprints'])
    if changed:
        print(f"\n{os.path.basename(changed[0])} changed after it was read. Nothing was sent. Run again.")
        return 1

    # Step 3: send every email, then clear each bank whose emails all went out
    results = core.send_emails(plan, run_dir)
    sent_ids = {r['id'] for r in results if r['ok']}
    for r in results:
        if not r['ok']:
            print(f"\n✗ Email failed: {r['error']}")
    if not results:
        print("\n✗ Outlook is not available. Nothing was sent.")
    print(f"\nEmails sent: {len(sent_ids)}/{len(plan['emails'])}")

    messages = clear(plan, sent_ids)
    for message in messages:
        print(f"  ✗ {message}")
    if not messages:
        for sentence in plan['after_sending']:
            print(f"  ✓ {sentence}")

    print("\n" + "=" * 60)
    print("ALL DONE." if not messages and len(sent_ids) == len(plan['emails']) else "FINISHED WITH PROBLEMS.")
    print("=" * 60)
    return 0 if not messages and len(sent_ids) == len(plan['emails']) else 1


if __name__ == "__main__":
    sys.exit(main())
