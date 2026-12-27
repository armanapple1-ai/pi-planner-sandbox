using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;

namespace Jarvis.OutlookAddIn
{
    [DataContract]
    public sealed class PipeCaptureRequest
    {
        [DataMember(Name = "request_id")]
        public string RequestId { get; set; }

        [DataMember(Name = "action")]
        public string Action { get; set; }

        [DataMember(Name = "target_identity")]
        public string TargetIdentity { get; set; }

        [DataMember(Name = "user_instruction")]
        public string UserInstruction { get; set; }

        [DataMember(Name = "outlook_message_id")]
        public string OutlookMessageId { get; set; }

        [DataMember(Name = "conversation_id")]
        public string ConversationId { get; set; }

        [DataMember(Name = "subject")]
        public string Subject { get; set; }

        [DataMember(Name = "sender")]
        public string Sender { get; set; }

        [DataMember(Name = "original_timestamp")]
        public string OriginalTimestamp { get; set; }

        [DataMember(Name = "body_text", EmitDefaultValue = false)]
        public string BodyText { get; set; }

        [DataMember(Name = "in_reply_to", EmitDefaultValue = false)]
        public string InReplyTo { get; set; }

        [DataMember(Name = "quoted_body")]
        public string QuotedBody { get; set; }
    }

    [DataContract]
    public sealed class HostCapabilities
    {
        [DataMember(Name = "allow_itemsend_interception")]
        public bool AllowItemSendInterception { get; set; }
    }

    [DataContract]
    public sealed class PipeAck
    {
        [DataMember(Name = "data")]
        public HostCapabilities Data { get; set; }

        [DataMember(Name = "status")]
        public string Status { get; set; }

        [DataMember(Name = "request_id")]
        public string RequestId { get; set; }

        [DataMember(Name = "conversation_id")]
        public string ConversationId { get; set; }

        [DataMember(Name = "error_code")]
        public string ErrorCode { get; set; }

        [DataMember(Name = "error_message")]
        public string ErrorMessage { get; set; }
    }

    /// <summary>
    /// Connects to \\.\pipe\Jarvis_&lt;UserSID&gt; (current-user restricted Named Pipe)
    /// using bounded timeouts and 4-byte length-prefixed UTF-8 JSON framing.
    /// </summary>
    public sealed class NamedPipeClient : IDisposable
    {
        private const int DefaultConnectTimeoutMs = 3000;
        private const int DefaultIoTimeoutMs = 10000;
        private const int MaxFrameBytes = 4 * 1024 * 1024;
        private bool _disposed;

        public string PipeName { get; }

        public NamedPipeClient()
            : this(BuildCurrentUserPipeName())
        {
        }

        public NamedPipeClient(string pipeName)
        {
            PipeName = pipeName ?? throw new ArgumentNullException(nameof(pipeName));
        }

        public static string BuildCurrentUserPipeName()
        {
            var identity = WindowsIdentity.GetCurrent();
            var sid = identity?.User?.Value;
            if (string.IsNullOrWhiteSpace(sid))
            {
                throw new InvalidOperationException(
                    "Unable to determine current Windows user SID for Jarvis Named Pipe.");
            }
            return $"Jarvis_{sid}";
        }

        public async Task<PipeAck> SubmitOutlookSendAsync(PipeCaptureRequest request)
        {
            // Do not transmit any draft text until the running host confirms opt-in.
            var ping = new PipeCaptureRequest { Action = "ping", RequestId = Guid.NewGuid().ToString("N") };
            var ack = await SendCaptureRequestAsync(ping, 1500, 3000).ConfigureAwait(false);
            if (ack?.Status != "ok" || ack.RequestId != ping.RequestId ||
                ack.Data?.AllowItemSendInterception != true)
            {
                return new PipeAck { Status = "error", ErrorMessage =
                    "Local Send capture is off. Enable it in Jarvis Outlook settings or use the Jarvis ribbon." };
            }
            return await SendCaptureRequestAsync(request, 1500, 5000).ConfigureAwait(false);
        }

        public async Task<PipeAck> SendCaptureRequestAsync(
            PipeCaptureRequest request,
            int connectTimeoutMs = DefaultConnectTimeoutMs,
            int ioTimeoutMs = DefaultIoTimeoutMs)
        {
            if (_disposed)
            {
                throw new ObjectDisposedException(nameof(NamedPipeClient));
            }
            if (request == null)
            {
                throw new ArgumentNullException(nameof(request));
            }

            using (var pipe = new NamedPipeClientStream(
                ".",
                PipeName,
                PipeDirection.InOut,
                PipeOptions.Asynchronous))
            using (var ioCts = new CancellationTokenSource(ioTimeoutMs))
            {
                await pipe.ConnectAsync(connectTimeoutMs, ioCts.Token).ConfigureAwait(false);

                var payload = SerializeJson(request);
                if (payload.Length > MaxFrameBytes)
                    throw new InvalidDataException("Message exceeds the Jarvis 4 MiB limit.");
                var lenPrefix = BitConverter.GetBytes(payload.Length);
                await pipe.WriteAsync(lenPrefix, 0, 4, ioCts.Token).ConfigureAwait(false);
                await pipe.WriteAsync(payload, 0, payload.Length, ioCts.Token).ConfigureAwait(false);
                await pipe.FlushAsync(ioCts.Token).ConfigureAwait(false);

                var header = await ReadExactAsync(pipe, 4, ioCts.Token).ConfigureAwait(false);
                var responseLen = BitConverter.ToInt32(header, 0);
                if (responseLen <= 0 || responseLen > MaxFrameBytes)
                {
                    throw new InvalidDataException($"Invalid Jarvis Named Pipe response length: {responseLen}");
                }

                var responseBytes = await ReadExactAsync(pipe, responseLen, ioCts.Token).ConfigureAwait(false);
                return DeserializeJson<PipeAck>(responseBytes);
            }
        }

        private static async Task<byte[]> ReadExactAsync(Stream stream, int length, CancellationToken token)
        {
            var buffer = new byte[length];
            var offset = 0;
            while (offset < length)
            {
                var read = await stream.ReadAsync(buffer, offset, length - offset, token).ConfigureAwait(false);
                if (read == 0)
                {
                    throw new EndOfStreamException("Jarvis Named Pipe closed before sending a complete frame.");
                }
                offset += read;
            }
            return buffer;
        }

        private static byte[] SerializeJson<T>(T value)
        {
            var serializer = new DataContractJsonSerializer(typeof(T));
            using (var ms = new MemoryStream())
            {
                serializer.WriteObject(ms, value);
                return ms.ToArray();
            }
        }

        private static T DeserializeJson<T>(byte[] data)
        {
            var serializer = new DataContractJsonSerializer(typeof(T));
            using (var ms = new MemoryStream(data))
            {
                var obj = serializer.ReadObject(ms);
                return (T)obj;
            }
        }

        public void Dispose()
        {
            _disposed = true;
        }
    }
}
