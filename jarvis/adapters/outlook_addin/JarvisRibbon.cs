using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Office = Microsoft.Office.Core;
using Outlook = Microsoft.Office.Interop.Outlook;

namespace Jarvis.OutlookAddIn
{
    /// <summary>
    /// Ribbon extensibility host for Explorer (TabMail) and Read Inspector (TabReadMessage).
    /// Provides the default safe local capture path without ever sending MailItem over SMTP.
    /// </summary>
    [ComVisible(true)]
    public class JarvisRibbon : Office.IRibbonExtensibility
    {
        private readonly ThisAddIn _addIn;
        private Office.IRibbonUI _ribbon;

        public JarvisRibbon(ThisAddIn addIn)
        {
            _addIn = addIn ?? throw new ArgumentNullException(nameof(addIn));
        }

        public string GetCustomUI(string ribbonId)
        {
            var assembly = Assembly.GetExecutingAssembly();
            const string resourceName = "Jarvis.OutlookAddIn.JarvisRibbon.xml";
            using (var stream = assembly.GetManifestResourceStream(resourceName))
            {
                if (stream == null)
                {
                    return string.Empty;
                }
                using (var reader = new StreamReader(stream))
                {
                    return reader.ReadToEnd();
                }
            }
        }

        public void Ribbon_Load(Office.IRibbonUI ribbonUi)
        {
            _ribbon = ribbonUi;
        }

        public void OnForwardToJarvis(Office.IRibbonControl control)
        {
            var snapshot = ExtractSelectedMailSnapshot(control);
            if (snapshot == null)
            {
                MessageBox.Show(
                    "Select a message first to forward it locally to Jarvis.",
                    "Jarvis",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                return;
            }
            _addIn.OpenInstructionPane("forward_to_jarvis", snapshot);
        }

        public void OnReplyToJarvis(Office.IRibbonControl control)
        {
            var snapshot = ExtractSelectedMailSnapshot(control);
            if (snapshot == null)
            {
                MessageBox.Show(
                    "Select a Jarvis message or thread first to reply locally.",
                    "Jarvis",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                return;
            }
            _addIn.OpenInstructionPane("reply_to_jarvis", snapshot);
        }

        public void OnCheckRecipients(Office.IRibbonControl control)
        {
            var inspector = control?.Context as Outlook.Inspector;
            var mail = inspector?.CurrentItem as Outlook.MailItem;
            if (mail == null)
            {
                return;
            }
            var result = _addIn.RecipientGuard.Inspect(mail);
            if (!result.Blocked)
            {
                MessageBox.Show(
                    "No virtual Jarvis recipients (@ai.invalid) detected in this draft.",
                    "Jarvis Recipient Guard",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                return;
            }

            if (result.IsMixed)
            {
                var choice = MessageBox.Show(
                    result.Reason + "\n\nCreate a separate real-only draft with all virtual recipients removed?",
                    "Jarvis Recipient Guard",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning);
                if (choice == DialogResult.Yes)
                {
                    _addIn.RecipientGuard.CreateSanitizedRealOnlyDraft(
                        _addIn.Application,
                        mail,
                        _ => true);
                }
            }
            else
            {
                MessageBox.Show(
                    result.Reason,
                    "Jarvis Recipient Guard",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
        }

        private SelectedMessageSnapshot ExtractSelectedMailSnapshot(Office.IRibbonControl control)
        {
            try
            {
                object item = null;
                if (control?.Context is Outlook.Inspector inspector)
                {
                    item = inspector.CurrentItem;
                }
                else
                {
                    var explorer = _addIn.Application?.ActiveExplorer();
                    if (explorer?.Selection != null && explorer.Selection.Count > 0)
                    {
                        item = explorer.Selection[1];
                    }
                }

                if (item is Outlook.MailItem mail)
                {
                    return new SelectedMessageSnapshot
                    {
                        OutlookMessageId = mail.EntryID ?? string.Empty,
                        ConversationId = mail.UserProperties?.Find("JarvisConversationId")?.Value as string
                            ?? mail.ConversationID ?? string.Empty,
                        Subject = mail.Subject ?? string.Empty,
                        Sender = mail.SenderEmailAddress ?? mail.SenderName ?? string.Empty,
                        OriginalTimestamp = mail.ReceivedTime.ToUniversalTime().ToString("o"),
                        BodyText = mail.Body ?? string.Empty
                    };
                }

                if (item is Outlook.PostItem post)
                {
                    string jarvisConvId = null;
                    try
                    {
                        var prop = post.UserProperties?.Find("JarvisConversationId");
                        jarvisConvId = prop?.Value as string ?? prop?.Value?.ToString();
                    }
                    catch (COMException)
                    {
                        jarvisConvId = null;
                    }
                    var convId = !string.IsNullOrWhiteSpace(jarvisConvId)
                        ? jarvisConvId.Trim()
                        : (post.ConversationID ?? string.Empty);
                    return new SelectedMessageSnapshot
                    {
                        OutlookMessageId = post.EntryID ?? string.Empty,
                        ConversationId = convId,
                        Subject = post.Subject ?? string.Empty,
                        Sender = post.SenderEmailAddress ?? post.SenderName ?? string.Empty,
                        OriginalTimestamp = post.ReceivedTime.ToUniversalTime().ToString("o"),
                        BodyText = post.Body ?? string.Empty
                    };
                }
            }
            catch (COMException)
            {
                return null;
            }
            return null;
        }
    }

    public sealed class SelectedMessageSnapshot
    {
        public string OutlookMessageId { get; set; }
        public string ConversationId { get; set; }
        public string Subject { get; set; }
        public string Sender { get; set; }
        public string OriginalTimestamp { get; set; }
        public string BodyText { get; set; }
    }
}
