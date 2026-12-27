using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using Outlook = Microsoft.Office.Interop.Outlook;

namespace Jarvis.OutlookAddIn
{
    public sealed class MixedRecipientResult
    {
        public bool HasVirtual { get; set; }
        public bool HasReal { get; set; }
        public bool UnknownRecipient { get; set; }
        public bool IsMixed => HasVirtual && HasReal;
        public bool Blocked => HasVirtual;
        public List<string> VirtualRecipients { get; set; } = new List<string>();
        public List<string> RealRecipients { get; set; } = new List<string>();
        public string Reason { get; set; } = string.Empty;
    }

    /// <summary>
    /// Guards against sending virtual Jarvis identities (@ai.invalid) over SMTP.
    /// Blocks mixed virtual+real sends and offers a separate real-only draft
    /// with ALL virtual recipients removed, requiring explicit user confirmation.
    /// </summary>
    public class MixedRecipientGuard
    {
        private readonly HashSet<string> _configuredVirtualAddresses;

        public MixedRecipientGuard(IEnumerable<string> configuredVirtualAddresses = null)
        {
            _configuredVirtualAddresses = new HashSet<string>(
                (configuredVirtualAddresses ?? Enumerable.Empty<string>())
                    .Where(a => !string.IsNullOrWhiteSpace(a))
                    .Select(a => a.Trim().ToLowerInvariant()),
                StringComparer.OrdinalIgnoreCase);

            _configuredVirtualAddresses.Add("jarvis@ai.invalid");
            _configuredVirtualAddresses.Add("memory@ai.invalid");
            _configuredVirtualAddresses.Add("scrum@ai.invalid");
            _configuredVirtualAddresses.Add("secretary@ai.invalid");
            _configuredVirtualAddresses.Add("analyst@ai.invalid");
            _configuredVirtualAddresses.Add("critic@ai.invalid");
        }

        public bool IsVirtualAddress(string address)
        {
            if (string.IsNullOrWhiteSpace(address))
            {
                return false;
            }
            var normalized = address.Trim().ToLowerInvariant();
            if (_configuredVirtualAddresses.Contains(normalized))
            {
                return true;
            }
            return normalized.IndexOf("@ai.invalid", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        public MixedRecipientResult Inspect(Outlook.MailItem mailItem)
        {
            var result = new MixedRecipientResult();
            if (mailItem == null)
            {
                return result;
            }

            var recipients = mailItem.Recipients;
            if (recipients == null)
            {
                result.UnknownRecipient = true;
                return result;
            }

            for (int i = 1; i <= recipients.Count; i++)
            {
                var recipient = recipients[i];
                var addr = ExtractRecipientAddress(recipient);
                if (string.IsNullOrWhiteSpace(addr))
                {
                    result.UnknownRecipient = true;
                }
                else if (IsVirtualAddress(addr))
                {
                    result.HasVirtual = true;
                    result.VirtualRecipients.Add(addr);
                }
                else if (!string.IsNullOrWhiteSpace(addr))
                {
                    result.HasReal = true;
                    result.RealRecipients.Add(addr);
                }
            }

            if (result.IsMixed)
            {
                result.Reason =
                    "Blocked send mixing virtual Jarvis recipient(s) (" +
                    string.Join(", ", result.VirtualRecipients) +
                    ") with real email recipient(s).";
            }
            else if (result.HasVirtual)
            {
                result.Reason =
                    "Virtual Jarvis recipients (@ai.invalid) must use local Forward/Reply to Jarvis and cannot be sent over SMTP.";
            }

            return result;
        }

        /// <summary>
        /// Creates a separate real-only draft with ALL virtual recipients removed.
        /// Requires explicit user confirmation and NEVER sends MailItem via SMTP.
        /// </summary>
        public Outlook.MailItem CreateSanitizedRealOnlyDraft(
            Outlook.Application app,
            Outlook.MailItem source,
            Func<MixedRecipientResult, bool> confirmCallback)
        {
            if (app == null || source == null || confirmCallback == null)
            {
                return null;
            }

            var inspection = Inspect(source);
            if (!inspection.IsMixed)
            {
                return null;
            }

            if (!confirmCallback(inspection))
            {
                return null;
            }

            var cleanDraft = (Outlook.MailItem)app.CreateItem(Outlook.OlItemType.olMailItem);
            cleanDraft.Subject = source.Subject ?? string.Empty;
            cleanDraft.Body = source.Body ?? string.Empty;

            var recipients = source.Recipients;
            for (int i = 1; i <= recipients.Count; i++)
            {
                var r = recipients[i];
                var addr = ExtractRecipientAddress(r);
                if (!IsVirtualAddress(addr) && !string.IsNullOrWhiteSpace(addr))
                {
                    var added = cleanDraft.Recipients.Add(addr);
                    added.Type = r.Type;
                }
            }

            cleanDraft.Recipients.ResolveAll();
            cleanDraft.Save();
            return cleanDraft;
        }

        private const string PrSmtpAddress = "http://schemas.microsoft.com/mapi/proptag/0x39FE001E";

        private static string ExtractRecipientAddress(Outlook.Recipient recipient)
        {
            if (recipient == null)
            {
                return string.Empty;
            }
            try
            {
                var addr = recipient.Address;
                Outlook.AddressEntry addressEntry = null;
                try
                {
                    addressEntry = recipient.AddressEntry;
                }
                catch (COMException)
                {
                    addressEntry = null;
                }

                var isExchange =
                    (addressEntry != null && string.Equals(addressEntry.Type, "EX", StringComparison.OrdinalIgnoreCase)) ||
                    (!string.IsNullOrWhiteSpace(addr) && addr.TrimStart().StartsWith("/o=", StringComparison.OrdinalIgnoreCase));

                if (isExchange && addressEntry != null)
                {
                    try
                    {
                        var exchangeUser = addressEntry.GetExchangeUser();
                        var smtp = exchangeUser?.PrimarySmtpAddress;
                        if (!string.IsNullOrWhiteSpace(smtp) && smtp.Contains("@"))
                        {
                            return smtp.Trim();
                        }
                    }
                    catch (COMException)
                    {
                        // Fall through to MAPI PR_SMTP_ADDRESS property lookup.
                    }

                    try
                    {
                        var mapiSmtp = addressEntry.PropertyAccessor?.GetProperty(PrSmtpAddress) as string;
                        if (!string.IsNullOrWhiteSpace(mapiSmtp) && mapiSmtp.Contains("@"))
                        {
                            return mapiSmtp.Trim();
                        }
                    }
                    catch (COMException)
                    {
                        // Fall through to recipient PropertyAccessor and Address/Name.
                    }
                }

                if (!string.IsNullOrWhiteSpace(addr) && addr.Contains("@"))
                {
                    return addr.Trim();
                }

                try
                {
                    var recSmtp = recipient.PropertyAccessor?.GetProperty(PrSmtpAddress) as string;
                    if (!string.IsNullOrWhiteSpace(recSmtp) && recSmtp.Contains("@"))
                    {
                        return recSmtp.Trim();
                    }
                }
                catch (COMException)
                {
                    // Fall through to Name.
                }

                return (recipient.Name ?? string.Empty).Trim();
            }
            catch (COMException)
            {
                return string.Empty;
            }
        }
    }
}
