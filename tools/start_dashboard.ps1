# Used by "Start dashboard.cmd". Starts main.py on the real rig, waits for the page, opens the browser.
# It only ever stops a dashboard when the person asks for a restart AND the program on the port is this
# folder's main.py. Keep this file plain ASCII: Windows PowerShell 5.1 garbles anything else.
# The options are for testing on spare ports; the double-click uses the defaults.
param(
    [int]$HttpPort = 18000,
    [int]$WsPort = 8765,
    [string]$Broker = 'engf0001.cs.ucl.ac.uk',
    [int]$BrokerPort = 1883,
    [string]$TopicRoot = 'group31/bioreactor',
    [string]$Settings = '',
    [string]$Readings = '',
    [switch]$NoBrowser
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$mainPy = Join-Path $root 'main.py'

function Say($text, $colour = 'Gray') { Write-Host "  $text" -ForegroundColor $colour }

function Get-PageAddress($ws) {
    if ($ws -eq 8765) { "http://127.0.0.1:$HttpPort" } else { "http://127.0.0.1:$HttpPort/?ws=$ws" }
}

function Open-Page($address) {
    if ($NoBrowser) { Say "(test) would open $address"; return }
    try { Start-Process $address } catch { Say "The browser didn't open. Type this address into it: $address" 'Yellow' }
}

function Test-PortBusy($port) {
    @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq $port }).Count -gt 0
}

# The ids of the programs listening on a port. Empty when the port is free.
function Get-PortOwner($port) {
    if (-not (Test-PortBusy $port)) { return }   # quick; asking Windows who owns it takes about a second
    @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique)
}

function Get-ProgramName($id) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p) { "$($p.ProcessName), process $id" } else { "process $id" }
}

function Get-PageBytes($port) {
    $request = [Net.WebRequest]::Create("http://127.0.0.1:$port/")
    $request.Proxy = $null
    $request.Timeout = 3000
    try {
        $response = $request.GetResponse()
        $buffer = New-Object IO.MemoryStream
        $response.GetResponseStream().CopyTo($buffer)
        $response.Close()
        return ,$buffer.ToArray()
    } catch { return $null }
}

# True when the page on this port is the index.html in this folder, byte for byte.
function Test-OurPage($port) {
    $local = Join-Path $root 'interface\web\index.html'
    foreach ($try in 1..3) {
        $served = Get-PageBytes $port
        if ($served -and [Convert]::ToBase64String($served) -eq [Convert]::ToBase64String([IO.File]::ReadAllBytes($local))) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

# Describes the dashboard with this process id, or returns nothing if it isn't this folder's main.py.
function Get-OurDashboard($id) {
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
    if (-not $info -or $info.Name -notmatch '^python[\d.]*\.exe$' -or -not $info.CommandLine) { return }
    if ($info.CommandLine -notmatch '\s(?:"(?<s>[^"]*)"|(?<s>\S*main\.py))(?=\s|$)') { return }
    $script = $Matches['s']
    if ((Split-Path -Leaf $script) -ne 'main.py') { return }
    if ([IO.Path]::IsPathRooted($script)) {
        if ([IO.Path]::GetFullPath($script) -ne $mainPy) { return }
    } elseif (-not (Test-OurPage $HttpPort)) { return }   # started as plain "main.py": check the page it serves
    $ws = if ($info.CommandLine -match '--ws-port[=\s]+(\d+)') { [int]$Matches[1] } else { 8765 }
    [pscustomobject]@{ Id = $id; Started = $info.CreationDate; Ws = $ws }
}

# The first Python on this laptop that can run the dashboard. Says what to do if there is none.
function Find-Python {
    $probe = @'
import sys
if sys.version_info < (3, 10): sys.exit(4)
print(sys.executable)
try:
    import paho.mqtt.client
    from websockets.asyncio.server import serve
except ImportError: sys.exit(3)
'@
    $ErrorActionPreference = 'Continue'
    $noPackages = $null
    foreach ($name in 'python', 'py') {
        if (-not (Get-Command $name -CommandType Application -ErrorAction SilentlyContinue)) { continue }
        $found = @(& $name -c $probe 2>$null)[0]   # not Select-Object -First: that loses the exit code
        if ($LASTEXITCODE -eq 0 -and $found) { return $found }
        if ($LASTEXITCODE -eq 3 -and $found -and -not $noPackages) { $noPackages = $found }
    }
    if ($noPackages) {
        $list = Join-Path $root 'requirements.txt'
        Say 'Python is here, but two packages the dashboard needs are missing: paho-mqtt and websockets.' 'Yellow'
        $null = Read-Host '  Press Enter to install them now (this needs the internet), or close this window'
        & $noPackages -m pip install --disable-pip-version-check -r $list | Out-Host
        Write-Host ''
        $null = & $noPackages -c $probe 2>$null
        if ($LASTEXITCODE -eq 0) { Say 'The packages are installed.' 'Green'; return $noPackages }
        Say "The packages didn't install. The lines above say why." 'Red'
        Say 'Check that this laptop is online, then double-click Start dashboard again.'
        Say 'If it keeps failing, open PowerShell, paste this line and press Enter:'
        Write-Host ''
        Write-Host "& `"$noPackages`" -m pip install -r `"$list`""
    } else {
        Say "This laptop doesn't have Python 3.10 or newer." 'Yellow'
        Say 'Install it from https://www.python.org/downloads/ and tick "Add python.exe to PATH".'
        Say 'Then double-click Start dashboard again.'
    }
}

# Starts asking UCL's server to answer, without waiting. Show-BrokerCheck reads the result later.
function Start-BrokerCheck {
    $client = New-Object Net.Sockets.TcpClient
    try { $attempt = $client.BeginConnect($Broker, $BrokerPort, $null, $null) } catch { $attempt = $null }
    [pscustomobject]@{ Client = $client; Attempt = $attempt; Asked = [Diagnostics.Stopwatch]::StartNew() }
}

function Show-BrokerCheck($check) {
    $left = [Math]::Max(0, 4000 - $check.Asked.ElapsedMilliseconds)
    $answered = $check.Attempt -and $check.Attempt.AsyncWaitHandle.WaitOne([int]$left) -and $check.Client.Connected
    $check.Client.Close()
    if ($answered) {
        Say "UCL's server answers." 'Green'
    } else {
        Say "This laptop isn't on UCL's network yet. Join eduroam." 'Yellow'
        Say "The dashboard connects by itself once you're on eduroam."
    }
}

# Starts main.py in this window and waits for the page. Returns the process, or nothing if it didn't start.
function Start-Dashboard($python) {
    $arguments = @("`"$mainPy`"", '--live', '--broker', $Broker, '--port', $BrokerPort, '--topic-root', $TopicRoot, '--http-port', $HttpPort)
    if ($WsPort -ne 8765) { $arguments += '--ws-port', $WsPort }
    if ($Settings) { $arguments += '--settings', "`"$Settings`"" }
    if ($Readings) { $arguments += '--readings', "`"$Readings`"" }
    $process = Start-Process -FilePath $python -ArgumentList $arguments -WorkingDirectory $root -NoNewWindow -PassThru
    $null = $process.Handle   # without this, Windows PowerShell can't read the exit code later
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline -and -not $process.HasExited) {
        # The page answers slightly before the link it gets its readings from, so wait for both.
        if ((Test-PortBusy $WsPort) -and (Get-PageBytes $HttpPort) -and -not $process.HasExited) { return $process }
        Start-Sleep -Milliseconds 100
    }
    if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force }
}

# One start at a time, so a second impatient double-click waits for the first instead of racing it.
$lock = New-Object Threading.Mutex($false, "Local\Group31Dashboard$HttpPort")
$script:locked = $false
function Enter-Lock {
    try { $script:locked = $lock.WaitOne(45000) } catch [Threading.AbandonedMutexException] { $script:locked = $true }
}
function Exit-Lock { if ($script:locked) { $lock.ReleaseMutex(); $script:locked = $false } }

Write-Host ''
Write-Host '  GROUP 31 DASHBOARD' -ForegroundColor White
Write-Host ''
if (-not (Test-Path $mainPy)) {
    Say "I can't find main.py. Keep Start dashboard.cmd in the project folder, next to main.py." 'Yellow'
    exit 1
}

try {
    Enter-Lock
    $owner = @(Get-PortOwner $HttpPort)
    if ($owner.Count) {
        $running = if ($owner.Count -eq 1) { Get-OurDashboard $owner[0] }
        if (-not $running) {
            Say "Another program is using port $HttpPort ($(Get-ProgramName $owner[0]))." 'Yellow'
            Say "I can't tell that it's this dashboard, so I haven't touched it."
            Say 'Close that program yourself, then double-click Start dashboard again.'
            exit 1
        }
        Exit-Lock
        $day = if ($running.Started.Date -eq (Get-Date).Date) { 'today' } else { 'on ' + $running.Started.ToString('d MMMM') }
        Say "The dashboard is already running. It started at $($running.Started.ToString('HH:mm')) $day." 'Green'
        $code = @(Get-Item $mainPy) + @(Get-ChildItem (Join-Path $root 'interface') -Recurse -Filter *.py)
        if (($code | Measure-Object LastWriteTime -Maximum).Maximum -gt $running.Started) {
            Say 'Its code has changed since then. Restart it to use the newest version.' 'Yellow'
        }
        Write-Host ''
        Say 'Press Enter to open the page.'
        Say 'Or type R and press Enter to restart it. This does not switch the rig off:'
        Say 'if anything is running and should stop, press "Idle all" on the page first.'
        Write-Host ''
        do { $answer = "$(Read-Host '  Enter or R')".Trim() } until ($answer -in '', 'r')
        if ($answer -eq '') {
            Open-Page (Get-PageAddress $running.Ws)
            Say 'Opened the page. The dashboard keeps running in its own window, so you can close this one.'
            exit 0
        }
    }

    $python = Find-Python
    if (-not $python) { exit 1 }

    if ($owner.Count) {
        Enter-Lock
        # Look again: the port may have changed hands while the question was on screen.
        $now = @(Get-PortOwner $HttpPort)
        if ($now.Count) {
            $again = if ($now.Count -eq 1) { Get-OurDashboard $now[0] }
            if (-not $again -or $again.Id -ne $running.Id -or $again.Started -ne $running.Started) {
                Say "The program on port $HttpPort changed while I was asking, so I haven't stopped anything." 'Yellow'
                Say 'Double-click Start dashboard again.'
                exit 1
            }
            Say 'Stopping the old one...'
            Stop-Process -Id $running.Id -Force
            foreach ($wait in 1..40) {
                if (-not (Get-PortOwner $HttpPort).Count -and -not (Get-PortOwner $running.Ws).Count) { break }
                Start-Sleep -Milliseconds 250
            }
        }
    }

    foreach ($port in $HttpPort, $WsPort) {
        $busy = @(Get-PortOwner $port)
        if ($busy.Count) {
            Say "The dashboard needs port $port, but another program is using it ($(Get-ProgramName $busy[0]))." 'Yellow'
            Say 'Close that program, then double-click Start dashboard again.'
            exit 1
        }
    }

    $check = Start-BrokerCheck
    Say 'Starting the dashboard...'
    Write-Host ''
    $process = Start-Dashboard $python
    Exit-Lock
    Write-Host ''
    if (-not $process) {
        Say "The dashboard didn't start. The lines above say why." 'Red'
        Say 'Send a photo of this window to Eric or Ebaad.'
        exit 1
    }
    $address = Get-PageAddress $WsPort
    Open-Page $address
    Say "The dashboard is running at $address" 'Green'
    Say 'Keep this window open. To stop the dashboard, close this window.'
    Say 'Stopping it does not switch the rig off. Press "Idle all" on the page first.' 'Yellow'
    Write-Host ''
    Show-BrokerCheck $check
    $process.WaitForExit()
    Write-Host ''
    Say 'The dashboard in this window has stopped.' 'Yellow'
    Say 'If you restarted it from another window, you can close this one.'
    Say 'If not, double-click Start dashboard to start it again.'
} finally {
    Exit-Lock
}
