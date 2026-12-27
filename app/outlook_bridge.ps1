<#
  PI Planner's Outlook bridge for computers without pywin32 (see outlook_search.py, outlook_com.py).
  Reads one JSON request on stdin and writes one JSON answer on stdout.
  Attaches to the Outlook that is already running and never starts it. Reads the default mailbox only and
  changes nothing in it. The server kills this process when it runs too long or a newer search replaces it.
#>
param([string]$FakeOutlook = '')  # tests only: a script that sets $App to a fake Outlook object model

if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  Write-Output '{"ok":false,"code":"OUTLOOK_BLOCKED","detail":"PowerShell runs in constrained language mode."}'
  exit 0
}
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

$MkEUnavailable = -2147221021          # 0x800401E3: no running Outlook to attach to
$MailFolder = 0
# Deleted Items, Outbox, Drafts, Conflicts, Sync Issues, Local Failures, Server Failures, Junk, RSS Feeds
$SkippedFolders = 3, 4, 16, 19, 20, 21, 22, 23, 25
$ContentIdProperty = 'http://schemas.microsoft.com/mapi/proptag/0x3712001F'
$Columns = 'EntryID', 'Subject', 'SenderName', 'ReceivedTime', 'urn:schemas:httpmail:textdescription'

function Send-Answer($value) {
  [Console]::Out.Write((ConvertTo-Json -InputObject $value -Depth 6 -Compress))
  exit 0
}
function Send-Failure([string]$code, [string]$detail = '') {
  Send-Answer @{ ok = $false; code = $code; detail = $detail }
}
function Get-HResult($errorRecord) {
  $exception = $errorRecord.Exception
  while ($exception) {
    if ($exception -is [System.Runtime.InteropServices.COMException]) { return $exception.HResult }
    $exception = $exception.InnerException
  }
  return $errorRecord.Exception.HResult
}
function Read-Property($object, [string]$name, $default = '') {
  try { $value = $object.$name; if ($null -eq $value) { return $default }; return $value } catch { return $default }
}
function Format-Date($value) {
  if ($value -is [datetime]) { return $value.ToString('s') }
  return $null
}
function Get-Children($folder) {
  try { return @($folder.Folders) } catch { return @() }
}

function Open-Session {
  if (-not $script:App) {
    try { $script:App = [System.Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application') }
    catch {
      if ((Get-HResult $_) -eq $MkEUnavailable -or "$($_.Exception.Message)" -match '800401E3') { Send-Failure 'OUTLOOK_NOT_RUNNING' 'attach' }
      Send-Failure 'OUTLOOK_COM' 'attach'
    }
  }
  try { $namespace = $script:App.Session; $store = $namespace.DefaultStore; if ($null -eq $store) { throw 'No default store' } }
  catch { Send-Failure 'OUTLOOK_PROFILE' }
  return @($namespace, $store)
}

function Get-MailItem([string]$entryId) {
  $namespace = (Open-Session)[0]
  try { $item = $namespace.GetItemFromID($entryId); if ($null -eq $item) { throw 'Missing' }; return $item }
  catch { Send-Failure 'OUTLOOK_NOT_FOUND' }
}

function Find-Messages($request) {
  $store = (Open-Session)[1]
  $deadline = (Get-Date).AddSeconds([double]$request.budget)
  try { $root = $store.GetRootFolder() } catch { Send-Failure 'OUTLOOK_MAILBOX' }
  $indexed = [bool](Read-Property $store 'IsInstantSearchEnabled' $false)
  $skipped = @{}
  foreach ($kind in $SkippedFolders) {
    try { $skipped[[string]$store.GetDefaultFolder($kind).EntryID] = $true } catch { }
  }
  $messages = [ordered]@{}
  $folders = 0
  $partial = $false
  $queue = New-Object System.Collections.Queue
  foreach ($child in (Get-Children $root)) { $queue.Enqueue(@($child, 1)) }
  while ($queue.Count -gt 0) {
    if ((Get-Date) -gt $deadline -or $folders -ge $request.maxFolders -or $messages.Count -ge $request.maxMessages) { $partial = $true; break }
    $next = $queue.Dequeue(); $folder = $next[0]; $depth = $next[1]
    if ($skipped.ContainsKey([string](Read-Property $folder 'EntryID' ''))) { continue }
    if ($depth -lt $request.maxDepth) { foreach ($child in (Get-Children $folder)) { $queue.Enqueue(@($child, ($depth + 1))) } }
    if ((Read-Property $folder 'DefaultItemType' -1) -ne $MailFolder) { continue }
    $folders++
    foreach ($query in $request.queries) {
      try {
        $filter = if ($indexed) { $query.indexed } else { $query.scan }
        $table = $folder.GetTable($filter, 0)
        $table.Columns.RemoveAll()
        foreach ($column in $Columns) { [void]$table.Columns.Add($column) }
        $rows = 0
        while (-not $table.EndOfTable -and $rows -lt $request.maxRowsPerQuery) {
          $values = $table.GetNextRow().GetValues()
          $rows++
          $id = [string]$values[0]
          if (-not $messages.Contains($id)) {
            $preview = [string]$values[4]
            if ($preview.Length -gt 300) { $preview = $preview.Substring(0, 300) }
            $messages[$id] = [ordered]@{ id = $id; subject = [string]$values[1]; senderName = [string]$values[2]
                                         date = (Format-Date $values[3]); preview = $preview
                                         queries = (New-Object System.Collections.ArrayList) }
          }
          if (-not $messages[$id].queries.Contains($query.id)) { [void]$messages[$id].queries.Add($query.id) }
        }
      } catch { continue }  # one unreadable folder doesn't stop the search
    }
  }
  $list = New-Object System.Collections.ArrayList
  foreach ($value in $messages.Values) { [void]$list.Add($value) }
  return @{ ok = $true; messages = $list; folders = $folders; partial = $partial; indexed = $indexed }
}

function Get-MapiProperty($object, [string]$name) {
  try { return $object.PropertyAccessor.GetProperty($name) } catch { return $null }
}

# The email for reading in PI Planner: headers, text and HTML body, attachments. Inline images that the
# HTML shows (cid:) are saved as files in $request.saveDir, a folder the server deletes.
function Read-Message($request) {
  $item = Get-MailItem $request.id
  $email = [string](Read-Property $item 'SenderEmailAddress')
  if ((Read-Property $item 'SenderEmailType') -eq 'EX') {
    try { $smtp = $item.Sender.GetExchangeUser().PrimarySmtpAddress; if ($smtp) { $email = [string]$smtp } } catch { }
  }
  $html = [string](Read-Property $item 'HTMLBody')
  if ($html.Length -gt [int]$request.htmlLimit) { $html = $html.Substring(0, [int]$request.htmlLimit) }
  $attachments = New-Object System.Collections.ArrayList
  $saved = 0
  try {
    for ($index = 1; $index -le $item.Attachments.Count; $index++) {
      $attachment = $item.Attachments.Item($index)
      $size = [int](Read-Property $attachment 'Size' 0)
      $cid = ([string](Get-MapiProperty $attachment $ContentIdProperty)).Trim('<', '>')
      $inline = [bool]$cid -and $html.IndexOf('cid:' + $cid, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
      $entry = [ordered]@{ index = $index; name = [string](Read-Property $attachment 'FileName'); size = $size; contentId = $cid; inline = $inline }
      if ($inline -and $request.saveDir -and $size -le [int]$request.inlineLimit -and ($saved + $size) -le [int]$request.inlineTotal) {
        try {
          $attachment.SaveAsFile((Join-Path $request.saveDir "inline-$index.bin"))
          $entry.file = "inline-$index.bin"; $saved += $size
        } catch { }
      }
      [void]$attachments.Add($entry)
    }
  } catch { }
  $body = [string](Read-Property $item 'Body')
  if ($body.Length -gt 200000) { $body = $body.Substring(0, 200000) }
  $date = Read-Property $item 'ReceivedTime' $null
  if (-not ($date -is [datetime])) { $date = Read-Property $item 'SentOn' $null }
  return @{ ok = $true; message = @{
      subject = [string](Read-Property $item 'Subject'); from = [string](Read-Property $item 'SenderName')
      fromEmail = $(if ($email -match '@') { $email } else { '' }); to = [string](Read-Property $item 'To'); cc = [string](Read-Property $item 'CC')
      date = (Format-Date $date); body = $body; html = $html; attachments = $attachments } }
}

# Saves one attachment to $request.path, a file in a folder the server deletes.
function Save-Attachment($request) {
  $item = Get-MailItem $request.id
  try { $attachment = $item.Attachments.Item([int]$request.index); if ($null -eq $attachment) { throw 'Missing' } }
  catch { Send-Failure 'OUTLOOK_NOT_FOUND' 'attachment' }
  try { $attachment.SaveAsFile([string]$request.path) } catch { Send-Failure 'OUTLOOK_COM' 'save attachment' }
  return @{ ok = $true; name = [string](Read-Property $attachment 'FileName'); size = [int](Read-Property $attachment 'Size' 0) }
}

function Show-Message($request) {
  $item = Get-MailItem $request.id
  try { $item.Display($false) } catch { Send-Failure 'OUTLOOK_COM' 'display' }
  return @{ ok = $true }
}

try { $request = [Console]::In.ReadToEnd() | ConvertFrom-Json } catch { Send-Failure 'OUTLOOK_COM' 'Unreadable request' }
if ($FakeOutlook) { . $FakeOutlook }
try {
  switch ([string]$request.op) {
    'search' { Send-Answer (Find-Messages $request) }
    'message' { Send-Answer (Read-Message $request) }
    'attachment' { Send-Answer (Save-Attachment $request) }
    'open' { Send-Answer (Show-Message $request) }
    default { Send-Failure 'OUTLOOK_COM' 'Unknown operation' }
  }
} catch {
  Send-Failure 'OUTLOOK_COM' 'Outlook call failed.'
}
