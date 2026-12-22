# Runs one request against SQL Server and prints the outcome as JSON. Started by main.js:
#   powershell -File runner.ps1 <request.json>
# The request is deleted once read. It never holds the password, only the name of the
# .env variable that does. A <request>.cancel file next to it cancels the query.
# Keep this file ASCII: Windows PowerShell reads scripts without a BOM as ANSI.
param([Parameter(Mandatory = $true)][string]$RequestPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Data
Add-Type -AssemblyName System.Web
$inv = [Globalization.CultureInfo]::InvariantCulture
$MaxCell = 4000        # characters kept per cell
$MaxChars = 6000000    # characters kept per run (Herdr reads at most 8 MiB)
$MaxCounted = 100000   # rows counted past the kept ones before giving up (never while committing)

$req = [IO.File]::ReadAllText($RequestPath) | ConvertFrom-Json
[IO.File]::Delete($RequestPath)
$cancelPath = "$RequestPath.cancel"

$state = @{ messages = New-Object Collections.ArrayList; batch = $null; quiet = $false; errors = 0; stored = 0 }
$results = New-Object Collections.ArrayList
$ended = 'nothing ran'
$escaped = $false
$fatal = $null
$cancelled = $false
$watch = [Diagnostics.Stopwatch]::StartNew()

function Quote([string]$s) { '"' + [Web.HttpUtility]::JavaScriptStringEncode($s) + '"' }

function Read-Variable([string]$path, [string]$name) {
  if (-not [IO.File]::Exists($path)) { throw "$path not found" }
  foreach ($line in [IO.File]::ReadAllLines($path)) {
    if ($line -match ('^\s*(?:export\s+)?' + [regex]::Escape($name) + '\s*=\s*(.*)$')) {
      $v = $matches[1]
      if ($v -match '^"((?:[^"\\]|\\.)*)"') { return ($matches[1] -replace '\\(["\\$])', '$1') }
      if ($v -match "^'([^']*)'") { return $matches[1] }
      return ($v -replace '\s+#.*$', '').Trim()
    }
  }
  return $null
}

function Add-Message([string]$kind, $number, $class, $line, [string]$procedure, [string]$text) {
  [void]$state.messages.Add(@{ kind = $kind; number = $number; class = $class; line = $line; procedure = $procedure; text = $text })
}

function Add-SqlErrors($errors) {
  foreach ($e in $errors) {
    # A line inside a procedure is the procedure's; otherwise it is moved to the editor's.
    $line = $e.LineNumber
    if (-not $e.Procedure -and $state.batch) { $line = $line + $state.batch.line - 1 }
    $kind = 'info'
    if ($e.Class -gt 10) { $kind = 'error'; $state.errors++ }
    Add-Message $kind $e.Number $e.Class $line $e.Procedure $e.Message
  }
}

function Format-Value($reader, [int]$i, [string]$type) {
  if ($reader.IsDBNull($i)) { return $null }
  try { $v = $reader.GetValue($i) } catch {
    try { return [string]$reader.GetSqlValue($i) } catch { return "<$type>" }
  }
  if ($v -is [string]) { $s = $v }
  elseif ($v -is [bool]) { if ($v) { return '1' } else { return '0' } }
  elseif ($v -is [datetime]) {
    if ($type -eq 'date') { return $v.ToString('yyyy-MM-dd', $inv) }
    return $v.ToString('yyyy-MM-dd HH:mm:ss.FFFFFFF', $inv)
  }
  elseif ($v -is [DateTimeOffset]) { return $v.ToString('yyyy-MM-dd HH:mm:ss.FFFFFFF zzz', $inv) }
  elseif ($v -is [byte[]]) {
    $n = [Math]::Min($v.Length, 128)
    $s = '0x' + [BitConverter]::ToString($v, 0, $n).Replace('-', '')
    if ($v.Length -gt $n) { $s += "... ($($v.Length) bytes)" }
  }
  elseif ($v -is [double] -or $v -is [single]) { return $v.ToString('R', $inv) }
  elseif ($v -is [IFormattable]) { return $v.ToString($null, $inv) }
  else { $s = [string]$v }
  if ($s.Length -gt $MaxCell) { $s = $s.Substring(0, $MaxCell) + "... ($($s.Length) characters)" }
  return $s
}

# A query of our own, whose messages aren't the person's. Null when it fails.
function Invoke-Own([string]$sql) {
  $state.quiet = $true
  $c = $conn.CreateCommand()
  try { $c.CommandText = $sql; $c.CommandTimeout = 30; return $c.ExecuteScalar() } catch { return $null } finally { $c.Dispose(); $state.quiet = $false }
}

$conn = $null
$watcher = $null
try {
  $b = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
  $source = [string]$req.host
  if ($req.port -and $source -notmatch '[\\,]') { $source = "$source,$($req.port)" }
  $b['Data Source'] = $source
  if ($req.database) { $b['Initial Catalog'] = [string]$req.database }
  if ($req.username) {
    $password = Read-Variable $req.envPath $req.passwordKey
    if ($null -eq $password) { throw "$($req.passwordKey) is not in $($req.envPath)" }
    $b['User ID'] = [string]$req.username
    $b['Password'] = $password
  } else { $b['Integrated Security'] = $true }
  $b['Connect Timeout'] = 10
  $b['Application Name'] = 'herdr-sqlserver'
  $b['Pooling'] = $false
  $b['Encrypt'] = [bool]$req.encrypt
  $b['TrustServerCertificate'] = [bool]$req.trustCertificate
  $conn = New-Object System.Data.SqlClient.SqlConnection $b.ConnectionString
  # Errors up to level 16 come as messages: the batch goes on and earlier results survive.
  $conn.FireInfoMessageEventOnUserErrors = $true
  $conn.add_InfoMessage({ param($from, $e) if (-not $state.quiet) { Add-SqlErrors $e.Errors } })
  $conn.Open()

  $wrapped = $req.mode -ne 'direct'
  $transaction = $null
  if ($wrapped) {
    [void](Invoke-Own 'BEGIN TRANSACTION')
    if ((Invoke-Own 'SELECT @@TRANCOUNT') -ne 1) { throw 'Could not open the transaction, so nothing ran' }
    $transaction = Invoke-Own 'SELECT CURRENT_TRANSACTION_ID()' # SQL Server 2016 and later
  }

  # The command being run, shared with the thread that watches for the cancel file.
  $shared = [hashtable]::Synchronized(@{ command = $null; done = $false; cancelled = $false; path = $cancelPath })
  $watcher = [PowerShell]::Create()
  [void]$watcher.AddScript({
    param($shared)
    while (-not $shared.done) {
      if ([IO.File]::Exists($shared.path)) {
        $shared.cancelled = $true
        $c = $shared.command
        if ($c) { try { $c.Cancel() } catch {} }
      }
      Start-Sleep -Milliseconds 100
    }
  }).AddArgument($shared)
  [void]$watcher.BeginInvoke()

  $stop = $false
  foreach ($batch in $req.batches) {
    for ($run = 0; $run -lt $batch.count -and -not $stop; $run++) {
      $state.batch = $batch
      $cmd = $conn.CreateCommand()
      $cmd.CommandText = $batch.sql
      $cmd.CommandTimeout = [int]$req.timeout
      $cmd.add_StatementCompleted({ param($from, $e) if ($e.RecordCount -ge 0) { Add-Message 'count' 0 0 0 '' ([string]$e.RecordCount) } })
      $shared.command = $cmd
      $reader = $null
      try {
        $reader = $cmd.ExecuteReader()
        do {
          $n = $reader.FieldCount
          if ($n -eq 0) { continue }
          $types = New-Object string[] $n
          $cols = New-Object string[] $n
          for ($i = 0; $i -lt $n; $i++) {
            $types[$i] = $reader.GetDataTypeName($i)
            $cols[$i] = '{"name":' + (Quote $reader.GetName($i)) + ',"type":' + (Quote $types[$i]) + '}'
          }
          $rows = New-Object Text.StringBuilder
          $kept = 0; $count = 0; $more = $false
          while ($reader.Read()) {
            $count++
            if ($kept -lt $req.maxRows -and $state.stored -lt $MaxChars) {
              if ($kept) { [void]$rows.Append(',') }
              $before = $rows.Length
              [void]$rows.Append('[')
              for ($i = 0; $i -lt $n; $i++) {
                if ($i) { [void]$rows.Append(',') }
                $v = Format-Value $reader $i $types[$i]
                if ($null -eq $v) { [void]$rows.Append('null') } else { [void]$rows.Append((Quote $v)) }
              }
              [void]$rows.Append(']')
              $state.stored += $rows.Length - $before
              $kept++
            } elseif ($req.mode -eq 'rollback' -and $count -ge $kept + $MaxCounted) {
              $more = $true; $stop = $true
              Add-Message 'info' 0 0 0 '' "Stopped reading after $count rows."
              $state.quiet = $true
              $cmd.Cancel()
              break
            }
          }
          [void]$results.Add('{"columns":[' + ($cols -join ',') + '],"rows":[' + $rows.ToString() + '],"count":' + $count + ',"more":' + $more.ToString().ToLower() + '}')
        } while (-not $stop -and $reader.NextResult())
      } catch {
        $x = $_.Exception
        while ($x -and $x -isnot [System.Data.SqlClient.SqlException]) { $x = $x.InnerException }
        if (-not $x) { throw }
        if ($shared.cancelled) { $state.errors++ } else { Add-SqlErrors $x.Errors }
        $stop = $true
      } finally {
        $shared.command = $null
        if ($reader) { try { $reader.Dispose() } catch {} }
        $cmd.Dispose()
        $state.quiet = $false
      }
      if ($shared.cancelled -or $state.errors) { $stop = $true }
      if ($conn.State -ne 'Open') { $stop = $true; break }
      # Did the batch (or a procedure it called) end our transaction? Then what it did is out of our hands.
      if ($wrapped) {
        $open = Invoke-Own 'SELECT @@TRANCOUNT'
        if ($open -eq 0 -or ($null -ne $transaction -and (Invoke-Own 'SELECT CURRENT_TRANSACTION_ID()') -ne $transaction)) { $escaped = $true; $stop = $true }
      }
    }
    if ($stop) { break }
  }
  $cancelled = [bool]$shared.cancelled

  if ($conn.State -ne 'Open') { $ended = 'connection lost, the server rolls back what was open' }
  elseif ($wrapped) {
    if ($req.mode -eq 'commit' -and -not $state.errors -and -not $cancelled -and -not $escaped) {
      [void](Invoke-Own 'WHILE @@TRANCOUNT > 0 COMMIT TRANSACTION')
      if ((Invoke-Own 'SELECT @@TRANCOUNT') -eq 0) { $ended = 'committed' } else { $ended = 'commit failed'; [void](Invoke-Own 'ROLLBACK TRANSACTION') }
    } else {
      [void](Invoke-Own 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION')
      $ended = 'rolled back'
    }
  } else {
    $ended = 'ran without a transaction of ours'
    if ((Invoke-Own 'SELECT @@TRANCOUNT') -gt 0) { [void](Invoke-Own 'ROLLBACK TRANSACTION'); $ended = 'left a transaction open, which was rolled back' }
  }
} catch {
  $x = $_.Exception
  while ($x.InnerException) { $x = $x.InnerException }
  $fatal = $x.Message
} finally {
  # Stopped here so the process ends by itself: [Environment]::Exit takes 2 s in Windows PowerShell.
  if ($shared) { $shared.done = $true }
  if ($watcher) { try { $watcher.Stop(); $watcher.Dispose() } catch {} }
  if ($conn) { $conn.Dispose() }
  try { [IO.File]::Delete($cancelPath) } catch {}
}

$list = foreach ($m in $state.messages) {
  '{"kind":' + (Quote $m.kind) + ',"number":' + [int]$m.number + ',"class":' + [int]$m.class + ',"line":' + [int]$m.line + ',"procedure":' + (Quote $m.procedure) + ',"text":' + (Quote $m.text) + '}'
}
$error1 = 'null'
if ($fatal) { $error1 = Quote $fatal }
[Console]::Out.Write('{"fatal":' + $error1 + ',"cancelled":' + $cancelled.ToString().ToLower() + ',"escaped":' + $escaped.ToString().ToLower() +
  ',"ended":' + (Quote $ended) + ',"ms":' + $watch.ElapsedMilliseconds + ',"messages":[' + ($list -join ',') + '],"results":[' + ($results -join ',') + ']}')
[Console]::Out.Flush()
