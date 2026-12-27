# Jarvis Classic Outlook VSTO Add-in

C# (.NET Framework 4.8) Classic Outlook VSTO add-in providing the safe local capture path for Jarvis.

## Security & Architecture Guarantees
- **Default capture path**: `Forward to Jarvis` and `Reply to Jarvis` buttons on Explorer (`TabMail`) and Read Inspector (`TabReadMessage`).
- **No SMTP sending**: `LocalInstructionPane.cs` never invokes `MailItem.Send()` and never creates a mailbox draft.
- **Durable ACK before `"Queued"`**: Displays `"Queued"` only after the Jarvis host returns `{"status":"queued","request_id":"..."}` over the Named Pipe.
- **Zero input loss**: Any pipe outage, timeout, or persistence error preserves the user's instruction text intact.
- **No UI-thread blocking**: All Named Pipe I/O runs asynchronously via `Task.Run` off Outlook's UI thread.
- **Native Send** requires host opt-in. The loaded guard cancels virtual sends regardless of opt-in. Read the [pilot guide](../../docs/OUTLOOK_V02_PILOT.md) before testing.
- **No default Outlook contact**: `ThisAddIn.RegisterOutlookContact = false`.
- **Mixed recipient guard**: `MixedRecipientGuard.cs` detects `@ai.invalid` / configured virtual identities, blocks mixed sends, and creates a separate real-only draft only after explicit user confirmation.
- **Current-user Named Pipe**: Connects to `\\.\pipe\Jarvis_<UserSID>` using 4-byte little-endian length-prefixed UTF-8 JSON framing.

## Building (Visual Studio 2022)
1. Install the **Office/SharePoint development** workload and **.NET Framework 4.8 Developer Pack**.
2. Open `JarvisOutlookAddIn.csproj` in Visual Studio.
3. Select the platform matching Classic Outlook (`x64` or `x86` — run `py -m adapters.outlook.validator` to check installed bitness).
4. Build in `Release|x64` or `Release|x86`.

## Per-User Registration (HKCU)
```powershell
.\register-addin.ps1 -ManifestPath "file:///C:/path/to/JarvisOutlookAddIn.vsto|vstolocal"
```
To unregister:
```powershell
.\register-addin.ps1 -Unregister
```

> Note: This repository intentionally ships source only; compile and sign with your corporate code-signing certificate before enterprise deployment.
