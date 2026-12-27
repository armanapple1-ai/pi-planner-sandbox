# Microsoft Outlook Classic Integration Guide

Project Jarvis integrates with **Classic Microsoft Outlook** using a **safe-by-default local capture architecture** that prevents accidental SMTP transmission of virtual addresses (`jarvis@ai.invalid`), avoids Outlook UI-thread freezes, and isolates local assistant messages from corporate Exchange mailboxes.

---

## 1. Default Safe Architecture: `Forward to Jarvis` & `Reply to Jarvis`

Implemented across:
- C# VSTO Add-in source: `adapters/outlook_addin/` (`JarvisRibbon.xml`, `JarvisRibbon.cs`, `LocalInstructionPane.cs`, `NamedPipeClient.cs`, `MixedRecipientGuard.cs`, `ThisAddIn.cs`)
- Python Named Pipe Server: `src/jarvis/ipc/named_pipe.py`, `src/jarvis/ipc/protocol.py`
- Safe Local Capture & Inbox: `src/jarvis/messaging/capture.py`, `src/jarvis/messaging/inbox.py`
- Python COM Adapter & Read-Only Validator: `adapters/outlook/com_adapter.py`, `adapters/outlook/validator.py`

### How Capture Works
1. User selects or opens an email in Classic Outlook and clicks **Forward to Jarvis** (on `TabMail` Explorer or `TabReadMessage` Read Inspector) or **Reply to Jarvis** on a local Jarvis thread.
2. `LocalInstructionPane.cs` opens a lightweight local task pane where the user types their English or Persian instruction (e.g., `"Remember this and remind me tomorrow at 10"` or `"این را به خاطر بسپار و فردا ساعت ۱۰ یادآوری کن"`).
3. `NamedPipeClient.cs` sends the instruction + original email metadata/body asynchronously (`Task.Run`, never blocking Outlook's UI thread) over the current-user-SID Windows Named Pipe `\\.\pipe\Jarvis_<UserSID>` using 4-byte little-endian length-prefixed UTF-8 JSON framing.
4. `JarvisHost` writes the captured payload durably into SQLite (`captured_messages`) **first** and returns `{"ok": true, "status": "queued", "request_id": "..."}`.
5. **Only after receiving `"queued"`** does `LocalInstructionPane.cs` display `"Queued"`. If Jarvis is stopped, busy, or SQLite fails, the user's instruction text remains intact in the pane (zero input loss).
6. **Zero SMTP / Zero Mailbox Draft**: Neither `LocalInstructionPane.cs` nor `CaptureService` ever calls `MailItem.Send()`, never creates an Exchange Draft for a virtual capture, and never registers an Outlook contact (`register_outlook_contact = false` by default).

---

## 2. Why `ItemSend` Interception Stays Disabled by Default

The loaded add-in cancels sends to virtual recipients. The host setting `outlook.allow_itemsend_interception` defaults to false. Follow the [pilot guide](OUTLOOK_V02_PILOT.md) before enabling capture. Write instructions above original English or Persian headers. Native Reply requires a recognized Jarvis In-Reply-To header. Use the ribbon if Outlook omits it.
1. Classic Outlook automatically disables COM/VSTO add-ins that throw unhandled exceptions or exceed startup/event latency thresholds (`Resiliency\DisabledItems` or `LoadBehavior = 0`).
2. If users relied on typing `jarvis@ai.invalid` into a regular Compose `To:` field and clicking Outlook's native **Send**, any moment when the add-in was disabled by Outlook or Group Policy would transmit the message straight to corporate Exchange, triggering an NDR bounce and potentially leaking internal context into Sent Items / Exchange logs.
3. Explicit local ribbon actions (`Forward to Jarvis` / `Reply to Jarvis`) never enter Outlook's SMTP send pipeline.

---

## 3. Mixed-Recipient Protection (`MixedRecipientGuard.cs` & `CaptureService`)

If a user accidentally places both a virtual Jarvis identity (e.g., `jarvis@ai.invalid` or any configured `optional_identities`) AND a real human recipient (`colleague@corp.example`) on the same outgoing email:
- `MixedRecipientGuard` and `CaptureService.evaluate_mixed_recipients(...)` **block the send immediately** (no SMTP transmission).
- All virtual recipients (enabled, disabled, or any `@ai.invalid` address) are stripped via `partition_draft_recipients(...)`.
- Jarvis offers to create a separate **real-recipients-only draft** requiring **explicit user confirmation** before the user reviews and manually sends it.

---

## 4. Local PST delivery

Jarvis keeps the committed response in SQLite and mirrors it to Jarvis Local → Jarvis Inbox when available. Legacy main_inbox overrides cannot select an Exchange folder.

- **How Received `IPM.Note` Delivery Works (`adapters/outlook/msg_builder.py`)**:
  - Classic Outlook COM restricts setting `SenderEmailAddress` on unsent `MailItem`s created via `CreateItem(olMailItem)`.
  - When `config.outlook.use_received_email_msg_format` is `true` (default), `RealOutlookComAdapter.create_local_assistant_message(...)` builds a temporary MS-OXMSG OLE2 `.msg` file (`IPM.Note`, `PR_MESSAGE_FLAGS = 0` with **NO** `MSGFLAG_UNSENT`, `PR_SENDER_NAME_W = "Jarvis"`, `PR_SENDER_EMAIL_ADDRESS_W = "jarvis@ai.invalid"`, UTF-16LE body + UTF-8 HTML, recipient storage, and `PR_TRANSPORT_MESSAGE_HEADERS_W`) via `pywin32` (`pythoncom.StgCreateDocfile` / `win32com.storagecon`), imports it via `namespace.OpenSharedItem(...)`, sets `UnRead`, calls `.Move(target_folder)` then saves in the PST (never `.Send()`), and deletes the temporary `.msg` file.
  - If `OpenSharedItem` is unavailable or fails, Jarvis falls back cleanly to a local `PostItem` (`delivery_format = "post_item_fallback"`).
- **Threaded Unanswered-Email Follow-Up Nudges**:
  - When `config.outlook.auto_reply_unanswered_emails` is `true` (default) and an email goes unanswered past `unanswered_followup_business_hours` (default `48.0`), `JarvisHost.run_unanswered_followup_nudges()` (run automatically on `scheduler.tick()` or via `POST /api/followups/check`) delivers a threaded `RE: <Original Subject>` reply from `Jarvis <jarvis@ai.invalid>` onto that last email using `PR_CONVERSATION_TOPIC_W` + MS-OXOMSG 2.2.1.3 child `PR_CONVERSATION_INDEX` + `PR_IN_REPLY_TO_ID_W` / `PR_INTERNET_REFERENCES_W`, with Jarvis's reminder on top and the quoted last email below (`-----Original Message-----` / `-----پیام اصلی-----`).
  - Deduplicated by `(conversation_id, last_message_id)` (`notifications.dedup_key = "unanswered_nudge:<conv_id>:<last_msg_id>"`), stops cleanly if you already replied, and **never** sends SMTP mail to the real sender.

---

## 5. x86/x64 Bitness & Windows Session 0 Rules

1. **Read-Only Pre-Flight Validator**: Run `py -m adapters.outlook.validator` (never launches `OUTLOOK.EXE`, never writes to registry, never reads mail) to check:
   - `outlook_installed`, `outlook_path`, `outlook_version`
   - `outlook_bitness` (`x64` vs `x86`) vs `python_bitness` (`x64`)
   - `outlook_running`, `addin_registered`, `addin_load_behavior`, `addin_disabled`
   - `session_id` and `interactive_session`
2. **Bitness Matching**:
   - The standalone Jarvis host (`Jarvis.exe`) is 64-bit (`x64`).
   - Out-of-process **Named Pipe IPC** works cleanly even when Classic Outlook is 32-bit (`x86`), provided the C# VSTO add-in is compiled for `Release|x86`.
   - In-process **COM automation** (`pywin32` `RealOutlookComAdapter`) warns with `OUTLOOK_ARCHITECTURE_MISMATCH` if Outlook and Python bitness differ.
3. **Interactive Session Only (No Session 0)**:
   - Microsoft Outlook COM is unsupported in Windows Session 0 (Windows Services).
   - Jarvis runs strictly in the user's interactive desktop session (Tray / `HKCU\...\Run`). If launched in Session 0, `OutlookValidator` emits `COM_SESSION_0_BLOCKED` and disables COM automation cleanly.

---

## 6. Building & Per-User Registration of the VSTO Add-in

See `adapters/outlook_addin/README.md` and `docs/BUILD.md`:
1. Compile `adapters/outlook_addin/JarvisOutlookAddIn.csproj` in Visual Studio 2022 (`Office/SharePoint development` workload, `.NET Framework 4.8`) for `Release|x64` or `Release|x86` matching corporate Outlook.
2. Sign `JarvisOutlookAddIn.vsto` with your corporate code-signing certificate.
3. Register per-user in HKCU (no admin required):
   ```powershell
   .\adapters\outlook_addin\register-addin.ps1 -ManifestPath "file:///C:/path/to/JarvisOutlookAddIn.vsto|vstolocal"
   ```
4. To unregister cleanly:
   ```powershell
   .\adapters\outlook_addin\register-addin.ps1 -Unregister
   ```
