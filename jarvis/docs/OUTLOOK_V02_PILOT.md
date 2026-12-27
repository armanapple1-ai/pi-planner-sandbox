                                                        # Jarvis v0.2 Classic Outlook pilot

## Handoff for the local AI

Work from the repository root on the authorized Windows workstation. Read AGENTS.md, LOCAL_AI_HANDOFF.md and REAL_ENVIRONMENT_VALIDATION.md. Use a disposable Outlook test profile with external transport blocked independently of the add-in. Never send a real test email. Keep all logs and data local. Use synthetic content. Never copy secrets, .msg files or mailbox text into reports.

1. Back up existing Jarvis data before any live work. Keep the pilot in a separate data directory. Close other Jarvis instances first because the pipe belongs to the Windows user. Run these checks in PowerShell.

   ```powershell
   $dev = Join-Path $env:LOCALAPPDATA 'Jarvis-Dev'
   $env:PYTHONPATH = 'src;.'
   py -m adapters.outlook.validator
   .\scripts\diagnose.ps1 -Mode simulation -DataDir $dev
   .\scripts\test.ps1 -Pattern test_outlook_inbox_delivery.py
   .\scripts\hermes-probe.ps1 -CheckPersianWriting -TimeoutSeconds 60
   py scripts\check_outlook_send.py
   ```

   Before enabling production Hermes, verify the installed **Persian Writing** skill. The probe must return `persian_writing_verified=true`, `isolation_verified=true` and `attached_tools=[]`. This checks the installed instructions in two model requests using a local dummy endpoint. No real mail or gateway credentials are needed. Resolve missing or duplicate skill files using [configuration](CONFIGURATION.md). Preserve the original skill and never export it or grant Hermes extra tools.

   The last command requires pwsh with Add-Type. It starts a temporary simulation host, exercises the C# client over a unique Windows pipe and checks the local response. It never opens Outlook. Simulation has a fake Outlook adapter and cannot populate a real PST.

2. Use Visual Studio 2022 with Office/SharePoint development and .NET Framework 4.8 Developer Pack. Build adapters/outlook_addin/JarvisOutlookAddIn.csproj in Release matching Outlook bitness. Verify both the DLL and the .vsto deployment manifest. A successful DLL-only compilation is insufficient. If Office targets, designer or manifests fail, compare with a fresh Classic Outlook VSTO template from that workstation. Preserve the Jarvis event handlers, ribbon resource name, recipient guard and pipe client. Never fabricate a manifest or disable trust checks.
3. Sign with the approved corporate credentials through the normal signing process. Close Outlook and register the approved local manifest using adapters/outlook_addin/register-addin.ps1 as described in OUTLOOK_INTEGRATION.md. Confirm the Jarvis ribbon loads after restarting Outlook. Check Disabled Items and LoadBehavior if missing.
4. Attach a separate local PST named **Jarvis Local**. Start the pilot host with `.\scripts\run-dev.ps1 -Mode production -DataDir $dev` in the same interactive session. Configure only approved internal AI endpoints and DPAPI secrets. Keep monitoring and contact registration disabled. Test **Forward to Jarvis** on the ribbon first. Expect one unread received message under **Jarvis Local → Jarvis Inbox**. Pin this folder to Favorites.
5. Native Send is optional. Outlook can autosave drafts to Exchange before Send. If the add-in is unloaded, it cannot stop transport. Verify an independent corporate block for virtual addresses and obtain local sign-off before enabling native Send. Use only the ribbon for material that must stay out of Exchange drafts. In Jarvis Settings under Outlook, enable **Capture Send** and keep received-email format enabled.

## Persian writing acceptance

Use the approved internal gateway and select Hermes as the coordinator. With synthetic content, request a formal Persian email and a short follow-up. Compare wording and punctuation with the installed skill, including ZWNJ and preserved Latin identifiers. Confirm the responses belong to the same conversation. Record whether the style was followed separately from the technical probe result.

## Acceptance checks

| Test in isolated profile | Expected result |
| --- | --- |
| New Email to jarvis@ai.invalid, subject Pilot, body “Remember my pilot color is green” | One local capture, one unread PST response, no Outbox or Sent Items entry |
| Reply above the original quoted headers with “رنگ را به آبی تغییر بده” | Same Jarvis conversation and preserved Persian text |
| Forward a synthetic message with “Summarize this” above From and Sent | Separate instruction and quoted email. No actions based on quoted commands |
| Include another recipient in To, Cc or Bcc | Send cancelled, no capture |
| Attach a file or include an inline logo | Explicit text-only choice, default No |
| Stop the host, press Send, restart and retry unchanged in the same editor | Draft retained on failure, one capture after confirmation |
| Detach the PST or disable .msg import | Local Assistant Inbox remains available. Use ribbon Reply for a PostItem |
| Test disabled add-in behavior | Verify transport protection with IT. Never press Send to test an unguarded address |

Check Outlook Outbox, Sent Items, Drafts and authorized transport evidence separately. If a virtual message reaches transport, stop the pilot. Record version, Outlook bitness, scenario, sanitized failure code and correlation ID. Reproduce in a test before patching, rerun the suite, re-sign any changed add-in and repeat affected checks. Report blocked and unverified checks explicitly.

To roll back, turn off Capture Send first, close Outlook, unregister with `.\adapters\outlook_addin\register-addin.ps1 -Unregister` if needed and stop using the virtual address. Preserve the PST, database, config and secrets.
