using System;
using System.Drawing;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Jarvis.OutlookAddIn
{
    /// <summary>
    /// Lightweight local instruction window supporting RTL/LTR text.
    /// Captures over the user-restricted Named Pipe ONLY: never sends MailItem via SMTP,
    /// never creates mailbox drafts, displays "Queued" ONLY after durable host ACK,
    /// and preserves unsaved user input on any pipe or persistence failure.
    /// </summary>
    public class LocalInstructionPane : Form
    {
        private static readonly Regex RtlLetterRegex = new Regex(
            @"[\u0621-\u064A\u066E-\u06D5\u06EE-\u06EF\u06FA-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]",
            RegexOptions.Compiled);
        private static readonly Regex LatinLetterRegex = new Regex(@"[A-Za-z]", RegexOptions.Compiled);

        private readonly string _captureAction;
        private readonly SelectedMessageSnapshot _snapshot;
        private readonly NamedPipeClient _pipeClient;
        private readonly TextBox _previewBox;
        private readonly TextBox _instructionBox;
        private readonly ComboBox _identityBox;
        private readonly Button _sendButton;
        private readonly Button _closeButton;
        private readonly Label _statusLabel;
        private bool _isSubmitting;
        private string _pendingRequestId;

        public LocalInstructionPane(
            string captureAction,
            SelectedMessageSnapshot snapshot,
            NamedPipeClient pipeClient)
        {
            _captureAction = captureAction ?? "forward_to_jarvis";
            _snapshot = snapshot ?? new SelectedMessageSnapshot();
            _pipeClient = pipeClient ?? throw new ArgumentNullException(nameof(pipeClient));

            Text = _captureAction == "reply_to_jarvis"
                ? "Reply to Jarvis (Local)"
                : "Forward to Jarvis (Local)";
            Size = new Size(560, 460);
            MinimumSize = new Size(440, 360);
            StartPosition = FormStartPosition.CenterScreen;

            var identityLabel = new Label
            {
                Text = "Target Jarvis identity (local only — never emailed):",
                Dock = DockStyle.Top,
                Height = 20,
                Padding = new Padding(4, 4, 4, 0)
            };

            _identityBox = new ComboBox
            {
                Dock = DockStyle.Top,
                DropDownStyle = ComboBoxStyle.DropDownList
            };
            _identityBox.Items.AddRange(new object[]
            {
                "jarvis@ai.invalid",
                "memory@ai.invalid",
                "scrum@ai.invalid",
                "secretary@ai.invalid",
                "analyst@ai.invalid",
                "critic@ai.invalid"
            });
            _identityBox.SelectedIndex = 0;
            _identityBox.SelectedIndexChanged += (s, e) => _pendingRequestId = null;

            var previewLabel = new Label
            {
                Text = $"Selected message preview: {_snapshot.Subject}",
                Dock = DockStyle.Top,
                Height = 22,
                Padding = new Padding(4, 4, 4, 0)
            };

            _previewBox = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                Dock = DockStyle.Top,
                Height = 120,
                Text = BuildPreviewText(_snapshot)
            };
            ApplyTextDirection(_previewBox, _previewBox.Text);

            var instructionLabel = new Label
            {
                Text = "Your instruction for Jarvis (preserved automatically if host is offline):",
                Dock = DockStyle.Top,
                Height = 22,
                Padding = new Padding(4, 6, 4, 0)
            };

            _instructionBox = new TextBox
            {
                Multiline = true,
                AcceptsReturn = true,
                ScrollBars = ScrollBars.Vertical,
                Dock = DockStyle.Fill
            };
            _instructionBox.TextChanged += (s, e) =>
            {
                _pendingRequestId = null;
                ApplyTextDirection(_instructionBox, _instructionBox.Text);
            };

            var footerPanel = new Panel
            {
                Dock = DockStyle.Bottom,
                Height = 64,
                Padding = new Padding(6)
            };

            _statusLabel = new Label
            {
                Text = "Ready (local Named Pipe capture; no SMTP send).",
                Dock = DockStyle.Top,
                Height = 24,
                ForeColor = Color.FromArgb(40, 40, 40)
            };

            var buttonRow = new FlowLayoutPanel
            {
                Dock = DockStyle.Bottom,
                FlowDirection = FlowDirection.RightToLeft,
                Height = 32
            };

            _closeButton = new Button { Text = "Close", Width = 90 };
            _closeButton.Click += (s, e) => Close();

            _sendButton = new Button { Text = "Send to Jarvis (Local)", Width = 160 };
            _sendButton.Click += async (s, e) => await SubmitLocallyAsync();

            buttonRow.Controls.Add(_closeButton);
            buttonRow.Controls.Add(_sendButton);
            footerPanel.Controls.Add(_statusLabel);
            footerPanel.Controls.Add(buttonRow);

            // Dock order: Fill first, then Top/Bottom controls in reverse visual order.
            Controls.Add(_instructionBox);
            Controls.Add(instructionLabel);
            Controls.Add(_previewBox);
            Controls.Add(previewLabel);
            Controls.Add(_identityBox);
            Controls.Add(identityLabel);
            Controls.Add(footerPanel);
        }

        private static string BuildPreviewText(SelectedMessageSnapshot snap)
        {
            var body = snap.BodyText ?? string.Empty;
            if (body.Length > 1500)
            {
                body = body.Substring(0, 1500) + "\r\n...[truncated preview]";
            }
            return $"From: {snap.Sender}\r\nSubject: {snap.Subject}\r\n\r\n{body}";
        }

        private static void ApplyTextDirection(TextBox control, string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                control.RightToLeft = RightToLeft.No;
                return;
            }
            var rtlCount = RtlLetterRegex.Matches(text).Count;
            var latinCount = LatinLetterRegex.Matches(text).Count;
            var total = rtlCount + latinCount;
            control.RightToLeft = (rtlCount > 0 && total > 0 && ((double)rtlCount / total) >= 0.25)
                ? RightToLeft.Yes
                : RightToLeft.No;
        }

        private async Task SubmitLocallyAsync()
        {
            if (_isSubmitting)
            {
                return;
            }

            var instruction = _instructionBox.Text ?? string.Empty;
            if (string.IsNullOrWhiteSpace(instruction))
            {
                _statusLabel.ForeColor = Color.DarkOrange;
                _statusLabel.Text = "Enter an instruction before submitting.";
                return;
            }

            _isSubmitting = true;
            _sendButton.Enabled = false;
            _statusLabel.ForeColor = Color.SteelBlue;
            _statusLabel.Text = "Sending over local Named Pipe...";

            if (string.IsNullOrWhiteSpace(_pendingRequestId))
            {
                _pendingRequestId = Guid.NewGuid().ToString("N");
            }

            var request = new PipeCaptureRequest
            {
                RequestId = _pendingRequestId,
                Action = _captureAction,
                TargetIdentity = _identityBox.SelectedItem?.ToString() ?? "jarvis@ai.invalid",
                UserInstruction = instruction,
                OutlookMessageId = _snapshot.OutlookMessageId ?? string.Empty,
                ConversationId = _snapshot.ConversationId ?? string.Empty,
                Subject = _snapshot.Subject ?? string.Empty,
                Sender = _snapshot.Sender ?? string.Empty,
                OriginalTimestamp = _snapshot.OriginalTimestamp ?? string.Empty,
                QuotedBody = _snapshot.BodyText ?? string.Empty
            };

            try
            {
                // Run pipe I/O off Outlook's UI thread to prevent UI stalls.
                var ack = await Task.Run(() => _pipeClient.SendCaptureRequestAsync(request));

                // Display "Queued" ONLY after a durable host acknowledgment.
                if (ack != null &&
                    string.Equals(ack.Status, "queued", StringComparison.OrdinalIgnoreCase) &&
                    !string.IsNullOrWhiteSpace(ack.RequestId))
                {
                    _pendingRequestId = null;
                    _statusLabel.ForeColor = Color.DarkGreen;
                    _statusLabel.Text = $"Queued (ID: {ack.RequestId}). You may close this window.";
                    _instructionBox.ReadOnly = true;
                }
                else
                {
                    var reason = ack?.ErrorMessage ?? "Host did not confirm durable persistence.";
                    _statusLabel.ForeColor = Color.Firebrick;
                    _statusLabel.Text = $"NOT queued — input preserved. {reason}";
                }
            }
            catch (Exception ex)
            {
                // Preserve unsaved user input completely on any pipe or host outage.
                _statusLabel.ForeColor = Color.Firebrick;
                _statusLabel.Text = $"Jarvis host unavailable — input preserved. ({ex.Message})";
            }
            finally
            {
                _isSubmitting = false;
                if (!_instructionBox.ReadOnly)
                {
                    _sendButton.Enabled = true;
                }
            }
        }
    }
}
