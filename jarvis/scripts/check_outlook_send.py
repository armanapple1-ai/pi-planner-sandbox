"""Exercise the actual C# pipe client and Python host without launching Outlook."""
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "src"), str(ROOT)]

from jarvis.app import JarvisHost
from jarvis.ipc.named_pipe import NamedPipeServer


CLIENT = r"""
$ErrorActionPreference = 'Stop'
Add-Type -Path .\adapters\outlook_addin\NamedPipeClient.cs
$client = [Jarvis.OutlookAddIn.NamedPipeClient]::new('PIPE_NAME')
try {
    $request = [Jarvis.OutlookAddIn.PipeCaptureRequest]::new()
    $request.RequestId = 'outlook_smoke'
    $request.Action = 'outlook_send'
    $request.TargetIdentity = 'jarvis@ai.invalid'
    $request.Subject = 'FW: Planning'
    $request.BodyText = "Summarize this.`r`nFrom: Test`r`nSent: Monday`r`nبرنامه‌ریزی"
    $ack = $client.SubmitOutlookSendAsync($request).GetAwaiter().GetResult()
    if ($ack.Status -ne 'queued' -or $ack.RequestId -ne $request.RequestId -or !$ack.ConversationId) {
        throw 'Missing capture confirmation'
    }
} finally {
    $client.Dispose()
}
"""


def main() -> None:
    name = "JarvisTest_" + uuid.uuid4().hex
    with tempfile.TemporaryDirectory() as folder:
        host = JarvisHost(Path(folder), mode="simulation", enable_ipc=False,
                          enable_http=False, start_scheduler=False)
        host.config.outlook.allow_itemsend_interception = True
        server = NamedPipeServer(r"\\.\pipe" + "\\" + name, host._handle_ipc_request)
        try:
            server.start()
            subprocess.run(["pwsh", "-NoProfile", "-NonInteractive", "-Command",
                            CLIENT.replace("PIPE_NAME", name)], cwd=ROOT, timeout=30, check=True)
            task = host.get_request_task("outlook_smoke")
            if not task or not task.thread:
                raise RuntimeError("Host never captured the message")
            task.thread.join(10)
            record = host.capture_service.get_captured_by_request_id("outlook_smoke")
            if (not task.done or task.error or not record or
                    record["user_instruction"] != "Summarize this." or
                    "برنامه‌ریزی" not in record["quoted_content"] or
                    not host.inbox.get_final_by_request_id("outlook_smoke")):
                raise RuntimeError("Capture, text separation or local response failed")
            print("PASS - C# client, Windows pipe, simulated capture and local response")
        finally:
            server.stop()
            host.stop()


if __name__ == "__main__":
    main()
