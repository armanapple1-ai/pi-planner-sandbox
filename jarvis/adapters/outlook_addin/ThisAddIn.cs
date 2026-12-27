using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using Office = Microsoft.Office.Core;
using Outlook = Microsoft.Office.Interop.Outlook;

namespace Jarvis.OutlookAddIn
{
    /// <summary>
    /// Classic Outlook VSTO Add-in entry point.
    /// Security invariants:
    ///   - AllowItemSendInterception is FALSE by default (Section 4.1).
    ///   - RegisterOutlookContact is FALSE by default (never creates an Outlook contact).
    ///   - No long-running AI calls ever execute on Outlook's UI thread.
    /// </summary>
    public sealed partial class ThisAddIn
    {
        // The host checks AllowItemSendInterception before accepting any draft.
        public bool RegisterOutlookContact { get; set; } = false;

        internal NamedPipeClient PipeClient { get; private set; }
        internal MixedRecipientGuard RecipientGuard { get; private set; }
        private JarvisRibbon _ribbon;
        private bool _itemSendAttached;

        private void ThisAddIn_Startup(object sender, EventArgs e)
        {
            PipeClient = new NamedPipeClient();
            RecipientGuard = new MixedRecipientGuard();

            // The SMTP guard must also protect users when local capture is disabled.
            if (Application != null)
            {
                Application.ItemSend += OnApplicationItemSend;
                _itemSendAttached = true;
            }
        }

        private void ThisAddIn_Shutdown(object sender, EventArgs e)
        {
            if (_itemSendAttached && Application != null)
            {
                Application.ItemSend -= OnApplicationItemSend;
                _itemSendAttached = false;
            }
            PipeClient?.Dispose();
            PipeClient = null;
        }

        protected override Office.IRibbonExtensibility CreateRibbonExtensibilityObject()
        {
            _ribbon = new JarvisRibbon(this);
            return _ribbon;
        }

        internal void OpenInstructionPane(string captureAction, SelectedMessageSnapshot snapshot)
        {
            try
            {
                var pane = new LocalInstructionPane(captureAction, snapshot, PipeClient);
                pane.Show();
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Could not open the Jarvis local instruction window: " + ex.Message,
                    "Jarvis",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
        }

        private sealed class DraftState
        {
            public PipeCaptureRequest Request;
            public bool Pending;
        }

        private readonly ConditionalWeakTable<Outlook.MailItem, DraftState> _drafts =
            new ConditionalWeakTable<Outlook.MailItem, DraftState>();

        private static string ReadParent(Outlook.MailItem mail)
        {
            // PR_IN_REPLY_TO_ID, Unicode and ANSI. A compose item has neither.
            foreach (var tag in new[] { "0x1042001F", "0x1042001E" })
            {
                try
                {
                    var value = mail.PropertyAccessor.GetProperty(
                        "http://schemas.microsoft.com/mapi/proptag/" + tag) as string;
                    if (!string.IsNullOrWhiteSpace(value)) return value.Trim();
                }
                catch (COMException) { }
            }
            return "";
        }

        private void OnApplicationItemSend(object item, ref bool cancel)
        {
            if (!(item is Outlook.MailItem mail) || cancel) return;
            try
            {
                var check = RecipientGuard.Inspect(mail);
                if (!check.HasVirtual && !check.UnknownRecipient) return;
                // Cancel synchronously, before any IPC or UI. No path calls Send.
                cancel = true;
                if (check.UnknownRecipient || check.IsMixed || check.VirtualRecipients.Count != 1)
                {
                    MessageBox.Show("Use one Jarvis recipient only. Check To, Cc and Bcc. Nothing was sent.", "Jarvis");
                    return;
                }
                if (mail.Attachments.Count > 0 && MessageBox.Show(
                    "Jarvis can read the message text only. Continue without attachments and inline images?",
                    "Jarvis", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                    MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;

                var state = _drafts.GetValue(mail, _ => new DraftState());
                if (state.Pending) return;
                var address = check.VirtualRecipients[0].Trim().ToLowerInvariant();
                var body = mail.Body ?? "";
                var subject = mail.Subject ?? "";
                var parent = ReadParent(mail);
                var prior = state.Request;
                if (prior == null || prior.BodyText != body || prior.Subject != subject ||
                    prior.TargetIdentity != address || prior.InReplyTo != parent)
                {
                    state.Request = new PipeCaptureRequest {
                        Action = "outlook_send", RequestId = Guid.NewGuid().ToString("N"),
                        TargetIdentity = address, BodyText = body, Subject = subject,
                        InReplyTo = parent, ConversationId = mail.ConversationID ?? ""
                    };
                }
                var client = PipeClient;
                var request = state.Request;
                state.Pending = true;
                var work = Task.Run(() => client.SubmitOutlookSendAsync(request));
                // Windows Forms timer returns to Outlook's STA after ItemSend has unwound.
                var timer = new Timer { Interval = 120 };
                timer.Tick += (s, e) =>
                {
                    if (!work.IsCompleted) return;
                    timer.Stop();
                    timer.Dispose();
                    state.Pending = false;
                    if (PipeClient == null) return;
                    PipeAck ack;
                    try { ack = work.GetAwaiter().GetResult(); }
                    catch (Exception)
                    {
                        MessageBox.Show("No local confirmation. Check Jarvis and retry this unchanged draft if needed. No SMTP send.", "Jarvis");
                        return;
                    }
                    if (ack == null || ack.Status != "queued" || ack.RequestId != request.RequestId ||
                        string.IsNullOrWhiteSpace(ack.ConversationId))
                    {
                        MessageBox.Show(ack?.ErrorMessage ?? "Check the Jarvis host and Outlook settings.", "Jarvis");
                        return;
                    }
                    try
                    {
                        var inspector = Application.ActiveInspector();
                        if (inspector != null && ReferenceEquals(inspector.CurrentItem, mail) &&
                            mail.Attachments.Count == 0 && (mail.Body ?? "") == body &&
                            (mail.Subject ?? "") == subject && mail.Recipients.Count == 1 &&
                            RecipientGuard.Inspect(mail).VirtualRecipients.Contains(check.VirtualRecipients[0]))
                        {
                            mail.Close(Outlook.OlInspectorClose.olDiscard);
                            return;
                        }
                    }
                    catch (COMException) { }
                    MessageBox.Show("Queued locally. You can close the draft. Replies appear in Jarvis Inbox.", "Jarvis");
                };
                timer.Start();
            }
            catch (Exception)
            {
                cancel = true;
                MessageBox.Show("Could not verify or capture the draft. Nothing sent. Check recipients or use the Jarvis ribbon.", "Jarvis");
            }
        }
    }
}
