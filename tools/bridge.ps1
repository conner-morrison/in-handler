# Teach bridge: lets Claude drive In-Handler while it is in Teach mode.
#
#   powershell -File tools\bridge.ps1 -Dir <folder>
#
# Listens on http://127.0.0.1:47615 (this machine only).
#   GET  /next             extension asks for the next command (held up to 20 s)
#   POST /result?id=ID     extension posts a command's result   -> <Dir>\outbox\ID.json
#   POST /shot?id=ID&n=N   extension posts a screenshot (PNG)   -> <Dir>\shots\ID\NN.png
#   POST /log              extension posts one activity-log line -> <Dir>\log.txt (and printed)
#   GET  /ping
# To send a command, drop a JSON file in <Dir>\inbox, e.g. {"id":"c1","cmd":"capture"}.
# Files are taken in name order.
param([int]$Port = 47615, [Parameter(Mandatory = $true)][string]$Dir)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Web
foreach ($d in "inbox", "outbox", "shots", "sent") { New-Item -ItemType Directory -Force (Join-Path $Dir $d) | Out-Null }

function Send-Reply($ctx, [int]$code, [string]$body = "", [string]$type = "application/json") {
  $res = $ctx.Response
  $res.StatusCode = $code
  $res.ContentType = $type
  $bytes = [Text.Encoding]::UTF8.GetBytes($body)
  $res.ContentLength64 = $bytes.Length
  if ($bytes.Length) { $res.OutputStream.Write($bytes, 0, $bytes.Length) }
  $res.Close()
}

function Read-Body($req) {
  $ms = New-Object IO.MemoryStream
  $req.InputStream.CopyTo($ms)
  return $ms.ToArray()
}

$listener = New-Object Net.HttpListener
$listener.Prefixes.Add("http://127.0.0.1:$Port/")
$listener.Start()
Write-Output "bridge listening on http://127.0.0.1:$Port (dir $Dir)"

$lastSeen = Get-Date 0
$pending = @{}   # id -> @{ body; at; tries } for commands sent and not yet answered
while ($listener.IsListening) {
  $ctx = $listener.GetContext()
  $req = $ctx.Request
  $path = $req.Url.AbsolutePath
  $q = [Web.HttpUtility]::ParseQueryString($req.Url.Query)
  try {
    switch ($path) {
      "/ping" { Send-Reply $ctx 200 '{"ok":true}' }
      "/next" {
        if (((Get-Date) - $lastSeen).TotalSeconds -gt 60) { Write-Output "$(Get-Date -Format HH:mm:ss) extension connected (v$($q['v']))" }
        $lastSeen = Get-Date
        $deadline = (Get-Date).AddSeconds(20)
        $f = $null
        # A command sent but never answered (the extension restarted while running
        # it) goes out again, up to 2 more times.
        foreach ($k in @($pending.Keys)) {
          $p = $pending[$k]
          if (Test-Path (Join-Path $Dir "outbox\$k.json")) { $pending.Remove($k); continue }
          if (((Get-Date) - $p.at).TotalSeconds -gt 40) {
            if ($p.tries -ge 3) { Write-Output "$(Get-Date -Format HH:mm:ss) gave up on $k (no answer after 3 tries)"; $pending.Remove($k); continue }
            $p.at = Get-Date; $p.tries++
            Write-Output "$(Get-Date -Format HH:mm:ss) resent $k (try $($p.tries), no answer before)"
            Send-Reply $ctx 200 $p.body
            $f = "resent"
            break
          }
        }
        if ($f -eq "resent") { $lastSeen = Get-Date; continue }
        while (-not $f -and (Get-Date) -lt $deadline) {
          $f = Get-ChildItem (Join-Path $Dir "inbox") -Filter *.json | Sort-Object Name | Select-Object -First 1
          if (-not $f) { Start-Sleep -Milliseconds 300 }
        }
        if ($f) {
          $body = [IO.File]::ReadAllText($f.FullName)
          Move-Item $f.FullName (Join-Path $Dir "sent\$($f.Name)") -Force
          Write-Output "$(Get-Date -Format HH:mm:ss) sent $($f.Name)"
          try { $cid = ($body | ConvertFrom-Json).id; if ($cid) { $pending[$cid -replace '[^\w.-]', '_'] = @{ body = $body; at = Get-Date; tries = 1 } } } catch {}
          Send-Reply $ctx 200 $body
        } else {
          Send-Reply $ctx 204
        }
        $lastSeen = Get-Date
      }
      "/result" {
        $id = $q["id"] -replace '[^\w.-]', '_'
        [IO.File]::WriteAllBytes((Join-Path $Dir "outbox\$id.json"), (Read-Body $req))
        Write-Output "$(Get-Date -Format HH:mm:ss) result $id"
        Send-Reply $ctx 200 '{"ok":true}'
      }
      "/shot" {
        $id = $q["id"] -replace '[^\w.-]', '_'
        $n = [int]$q["n"]
        $d = Join-Path $Dir "shots\$id"
        New-Item -ItemType Directory -Force $d | Out-Null
        [IO.File]::WriteAllBytes((Join-Path $d ("{0:D2}.png" -f $n)), (Read-Body $req))
        Write-Output "$(Get-Date -Format HH:mm:ss) shot $id #$n"
        Send-Reply $ctx 200 '{"ok":true}'
      }
      "/log" {
        $e = [Text.Encoding]::UTF8.GetString((Read-Body $req)) | ConvertFrom-Json
        $line = "{0} log {1} {2}" -f (Get-Date -Format HH:mm:ss), $e.level, ($e.text -replace '\s+', ' ')
        [IO.File]::AppendAllText((Join-Path $Dir "log.txt"), $line + "`r`n", [Text.Encoding]::UTF8)
        Write-Output $line
        Send-Reply $ctx 200 '{"ok":true}'
      }
      default { Send-Reply $ctx 404 '{"ok":false}' }
    }
  } catch {
    Write-Output "$(Get-Date -Format HH:mm:ss) error on ${path}: $($_.Exception.Message)"
    try { Send-Reply $ctx 500 '{"ok":false}' } catch {}
  }
}
