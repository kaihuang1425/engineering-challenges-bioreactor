# Used by "Upload to a board.cmd". Builds the sketch for the controller or the gateway and uploads it.
# - The board is chosen by its USB serial number (see boards.ps1), never by its COM number.
# - It builds first. The board is only touched if the build passed and the serial number still matches.
# - It never changes a firmware file or a *_COMMISSIONED switch. It shows them, so you can check them.
# - It never shows the Wi-Fi login in firmware/gateway/secrets.h, and deletes the built files that hold it.
# Keep this file plain ASCII: Windows PowerShell 5.1 garbles anything else.
# The options are for testing; the double-click uses none of them. -SampleFolder always means -DryRun.
param(
    [switch]$DryRun,                # build and check, but never open a COM port or write to a board
    [string]$SampleFolder = '',     # start.json, touched.json, written.json: what is plugged in at each step
    [string]$ArduinoConfig = "$env:USERPROFILE\.arduinoIDE\arduino-cli.yaml"
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'boards.ps1')
if ($SampleFolder) { $DryRun = $true }
$root = Split-Path -Parent $PSScriptRoot
$fqbn = 'esp32:esp32:nano_nora:PinNumbers=default'
$script:step = 'start'

function Stop-Here($text) { Say $text 'Yellow'; Say 'Nothing was uploaded.'; exit 1 }

function Read-Boards {
    if (-not $SampleFolder) { return @(Get-Boards @(Read-Devices)) }
    $sample = Join-Path $SampleFolder "$($script:step).json"
    if (Test-Path $sample) { @(Get-Boards @(Read-Devices $sample)) }
}

# The one board with this serial number, if it is in the mode we want and has a COM port. Otherwise nothing.
function Find-Board($target, $uploadMode) {
    $same = @(Read-Boards | Where-Object { $_.Serial -eq $target.Serial })
    if ($same.Count -eq 1 -and $same[0].Port -and $same[0].UploadMode -eq $uploadMode) { $same[0] }
}

function Wait-Board($target, $uploadMode, $seconds) {
    $deadline = (Get-Date).AddSeconds($(if ($SampleFolder) { 1 } else { $seconds }))
    do {
        $found = Find-Board $target $uploadMode
        if ($found) { return $found }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
}

# Opening the port at 1200 baud makes the board restart in upload mode. This is the only place a COM port is
# opened. DTR and RTS stay off, as in the uploads that worked on 9 December. Returns false if the port is in use.
function Start-UploadMode($port) {
    if ($DryRun) { Say "(test) would put the board on $port into upload mode" 'Magenta'; $script:step = 'touched'; return $true }
    $serial = New-Object IO.Ports.SerialPort $port, 1200
    $serial.DtrEnable = $false
    $serial.RtsEnable = $false
    try {
        $serial.Open()
        Start-Sleep -Milliseconds 300
        $serial.Close()
    } catch [UnauthorizedAccessException] {
        return $false
    } catch { }   # "device does not exist" is expected: the board restarts while the port is opening
    return $true
}

function Write-Board($port, $build, $sketch) {
    if ($DryRun) { Say "(test) would write the new program to the board on $port" 'Magenta'; $script:step = 'written'; return $true }
    $ErrorActionPreference = 'Continue'
    & $cli --config-file $ArduinoConfig upload --fqbn $fqbn -P esptool -p $port --input-dir $build $sketch | Out-Host
    return $LASTEXITCODE -eq 0
}

# Reads "constexpr type NAME = value;" lines. Stops if one is missing: what is shown must be what goes on.
function Get-Constants($file, $names) {
    $text = Get-Content -Raw $file
    $values = @{}
    foreach ($name in $names) {
        if ($text -notmatch "(?m)^\s*constexpr\s+[\w\s\*]+?\b$name\s*=\s*([^;]+);") { Stop-Here "I can't find $name in $(Split-Path -Leaf $file)." }
        $values[$name] = $Matches[1].Trim().Trim('"') -replace '(?<=\d)f$', '' -replace '\.0$', ''
    }
    $values
}

function Get-SketchHash($folder) {
    (Get-ChildItem $folder -File | Where-Object { $_.Extension -in '.ino', '.h', '.cpp', '.c' } | Sort-Object Name |
        ForEach-Object { $_.Name + (Get-FileHash $_.FullName).Hash }) -join ' '
}

function Show-Controller($folder) {
    $c = Get-Constants "$folder\config.h" 'HEAT_COMMISSIONED', 'PH_COMMISSIONED', 'STIR_COMMISSIONED', 'HEAT_TARGET_MIN_C', 'HEAT_TARGET_MAX_C', 'HEAT_CUTOFF_C'
    $k = Get-Constants "$folder\calibration.h" 'PH_MV4', 'PH_MV7', 'PH_MV10', 'STIR_PPR'
    $p = Get-Constants "$folder\pins.h" 'HEATER_PIN', 'STIR_MOTOR_PIN', 'PH_ACID_PIN', 'PH_BASE_PIN'
    foreach ($part in @('Heating', 'HEAT'), @('pH pumps', 'PH'), @('Stirring', 'STIR')) {
        $on = $c["$($part[1])_COMMISSIONED"] -eq 'true'
        Say ("{0,-19} {1}" -f "$($part[0]) switch:", $(if ($on) { 'ON, so the board can run it' } else { 'OFF, so the board will not run it' })) $(if ($on) { 'Yellow' } else { 'Gray' })
    }
    Say "Heating limit:      targets from $($c.HEAT_TARGET_MIN_C) to $($c.HEAT_TARGET_MAX_C) C. The heater cuts off at $($c.HEAT_CUTOFF_C) C."
    Say "pH numbers:         PH_MV4 $($k.PH_MV4), PH_MV7 $($k.PH_MV7), PH_MV10 $($k.PH_MV10)"
    Say "Stirring number:    STIR_PPR $($k.STIR_PPR)"
    Say "Output pins:        heater $($p.HEATER_PIN), motor $($p.STIR_MOTOR_PIN), acid pump $($p.PH_ACID_PIN), base pump $($p.PH_BASE_PIN)"
}

function Show-Gateway($folder) {
    if (-not (Test-Path "$folder\secrets.h")) {
        Say 'firmware/gateway/secrets.h is missing. Without it the gateway would lose its Wi-Fi.' 'Yellow'
        Stop-Here 'Copy secrets.example.h to secrets.h, fill in the login, then try again.'
    }
    if ((Get-Content -Raw "$folder\secrets.h") -match '(?m)^\s*#define\s+WIFI_CONFIGURED\s+0\b') {
        Say 'firmware/gateway/secrets.h is not filled in: WIFI_CONFIGURED is still 0.' 'Yellow'
        Stop-Here 'With it like that the gateway would lose its Wi-Fi. Fill it in, then try again.'
    }
    $g = Get-Constants "$folder\gateway_config.h" 'MQTT_HOST', 'MQTT_PORT'
    Say 'Wi-Fi login:        taken from firmware/gateway/secrets.h (not shown)'
    Say "Sends readings to:  $($g.MQTT_HOST), port $($g.MQTT_PORT)"
}

# Finds arduino-cli and checks the exact versions this project uses. It never installs or updates anything.
function Find-ArduinoTools($libraries) {
    $ErrorActionPreference = 'Continue'
    $inside = 'Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe'
    $tool = "$env:LOCALAPPDATA\Programs\$inside", "$env:ProgramFiles\$inside" | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $tool -or -not (Test-Path $ArduinoConfig)) {
        Stop-Here 'The Arduino IDE is missing. Install version 2 from https://www.arduino.cc/en/software, open it once, then try again.'
    }
    $problems = @()
    $cores = (& $tool --config-file $ArduinoConfig core list --json 2>$null | Out-String | ConvertFrom-Json).platforms
    $core = ($cores | Where-Object { $_.id -eq 'esp32:esp32' }).installed_version
    if ($core -ne '3.3.12') { $problems += "Tools > Board > Boards Manager: search esp32, take the one by Espressif Systems, version 3.3.12 (now: $(if ($core) { $core } else { 'none' }))" }
    $installed = (& $tool --config-file $ArduinoConfig lib list --json 2>$null | Out-String | ConvertFrom-Json).installed_libraries.library
    foreach ($name in $libraries.Keys) {
        $now = ($installed | Where-Object { $_.name -eq $name }).version
        if ("$now" -notmatch "^$([regex]::Escape($libraries[$name]))(\.0)?$") { $problems += "Tools > Manage Libraries: search $name, version $($libraries[$name]) (now: $(if ($now) { $now } else { 'none' }))" }
    }
    if ($problems.Count) {
        Say 'The Arduino IDE needs this first. Open it and install:' 'Yellow'
        foreach ($problem in $problems) { Say "  $problem" }
        Stop-Here 'Then try again.'
    }
    $tool
}

# Builds into a steady folder, so the next build is quick. Says why if it fails. Returns true or false.
function Build-Sketch($build, $sketch, $private) {
    $ErrorActionPreference = 'Continue'
    $log = @(& $cli --config-file $ArduinoConfig compile --no-color --fqbn $fqbn --build-path $build $sketch 2>&1 | ForEach-Object { "$_" })
    if ($LASTEXITCODE -eq 0) {
        $name = Split-Path -Leaf $sketch
        $parts = 'bin', 'bootloader.bin', 'partitions.bin' | Where-Object { -not (Test-Path "$build\$name.ino.$_") }
        if (-not $parts) { return $true }
        Say "The build left out: $($parts -join ', ')." 'Red'
        return $false
    }
    Say "The build failed, so I haven't touched the board." 'Red'
    if (-not $private) { $log | Where-Object { $_.Trim() } | Select-Object -Last 25 | ForEach-Object { Write-Host "  $_" }; return $false }
    # The compiler quotes the line it stopped at, and that can be the Wi-Fi password. So show only where it is.
    $secret = $log | Where-Object { $_ -match 'secrets\.h:(\d+)' } | Select-Object -First 1
    if ($secret) {
        $null = $secret -match 'secrets\.h:(\d+)'
        Say "Look at firmware/gateway/secrets.h, line $($Matches[1]). I'm not showing it, because that file holds the Wi-Fi login."
    } else {
        $errors = @($log | Where-Object { $_ -match '([^\\/:]+):(\d+):(?:\d+:)? (?:fatal )?error: (.*)$' } | ForEach-Object { $null = $_ -match '([^\\/:]+):(\d+):(?:\d+:)? (?:fatal )?error: (.*)$'; "$($Matches[1]), line $($Matches[2]): $($Matches[3])" })
        if ($errors.Count) { $errors | Select-Object -First 5 | ForEach-Object { Say $_ } } else { Say 'Open the sketch in the Arduino IDE and press Verify to see why.' }
    }
    return $false
}

function Show-Replug($name) {
    Say "Keep the heater's 12 V off." 'Red'
    Say "Unplug the $name's USB cable, wait five seconds and plug it back in. That gets it out of upload mode."
}

$lock = New-Object Threading.Mutex($false, 'Local\Group31Upload')
try { $mine = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
$loginFiles = ''
try {
    Write-Host ''
    Write-Host '  UPLOAD TO A BOARD' -ForegroundColor White
    if ($DryRun) { Say '(TEST: no board will be changed)' 'Magenta' }
    Write-Host ''
    if (-not $mine) { Stop-Here 'Another upload window is open. Finish that one first.' }
    if (-not $DryRun -and [Console]::IsInputRedirected) { Stop-Here 'A real upload needs a person at the keyboard. Double-click Upload to a board.' }

    # 1. The heater first.
    Say "Turn the heater's 12 V off at the battery." 'Yellow'
    Say 'The board restarts during an upload, and until it is done nothing controls the heater.'
    Write-Host ''
    $off = $false
    foreach ($try in 1..3) { if ("$(Read-Host '  Type OFF when the 12 V is off')".Trim() -eq 'OFF') { $off = $true; break } }
    if (-not $off) { Stop-Here 'You need to type OFF first.' }
    Write-Host ''

    # 2. Which board.
    $found = @(Read-Boards)
    foreach ($one in $found) {
        $where = if ($one.Port) { $one.Port } else { 'no COM port' }
        if (-not $one.Known) { Say "$($where): I don't know this board, so I won't upload to it." 'Red' }
        else { Say "$($one.Known.Name): plugged in ($where)$(if ($one.UploadMode) { ', already in upload mode' })" 'Green' }
    }
    if (-not @($found | Where-Object { $_.Known }).Count) { Stop-Here 'Neither of our two boards is plugged in. Plug one in with a USB cable that carries data.' }
    Write-Host ''
    $answer = "$(Read-Host '  Type C for the controller or G for the gateway')".Trim()
    $name = @{ c = 'CONTROLLER'; g = 'GATEWAY' }[$answer]
    if (-not $name) { Stop-Here "That wasn't C or G." }
    $target = Get-KnownBoards | Where-Object { $_.Name -eq $name }
    $now = @($found | Where-Object { $_.Serial -eq $target.Serial })
    if (-not $now.Count) { Stop-Here "The $name isn't plugged in." }
    if ($now.Count -gt 1 -or -not $now[0].Port) { Stop-Here "Windows hasn't given the $name a COM port. Unplug it, wait five seconds, plug it back in and try again." }

    # 3. What is about to go on.
    $sketch = Split-Path -Parent (Join-Path $root ($target.Sketch -replace '/', '\'))
    $build = Join-Path $root "build\upload\$($name.ToLower())"
    $before = Get-SketchHash $sketch
    Write-Host ''
    Say "About to go on the $($name):" 'White'
    if ($name -eq 'CONTROLLER') { Show-Controller $sketch } else { Show-Gateway $sketch; $loginFiles = $build }
    Write-Host ''
    Say 'This replaces everything on that board, including numbers someone else' 'Yellow'
    Say 'may have uploaded from their own laptop.' 'Yellow'
    Write-Host ''
    if ("$(Read-Host '  Press Enter to build and upload it, or type N to stop')".Trim()) { Stop-Here 'Stopped.' }

    # 4. Build. The board is not touched yet.
    Write-Host ''
    $libraries = if ($name -eq 'CONTROLLER') { @{ ArduinoJson = '7.4.2' } } else { @{ ArduinoJson = '7.4.2'; PubSubClient = '2.8' } }
    $cli = Find-ArduinoTools $libraries
    Say 'Building. The first time takes a few minutes, later builds are quicker...'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    if (-not (Build-Sketch $build $sketch ($name -eq 'GATEWAY'))) { Stop-Here 'Fix that, then try again.' }
    Say "Built in $([int]$clock.Elapsed.TotalSeconds) seconds." 'Green'
    if ((Get-SketchHash $sketch) -ne $before) { Stop-Here 'A firmware file changed while I was building, so it may not match the numbers above. Try again.' }

    # 5. Upload mode. Look the board up again first, by its serial number.
    if ($DryRun -and -not $SampleFolder) { Say '(TEST) Stopping here, before anything touches the board.' 'Magenta'; exit 0 }
    $ready = Find-Board $target $true
    if (-not $ready) {
        $running = Find-Board $target $false
        if (-not $running) { Stop-Here "The $name isn't there any more. Plug it back in and try again." }
        Say "Putting the $name into upload mode. Don't unplug it or close this window."
        if (-not (Start-UploadMode $running.Port)) { Stop-Here "Another program is using $($running.Port). Close the Serial Monitor in the Arduino IDE and try again." }
        $ready = Wait-Board $target $true 25
        if (-not $ready) {
            Say "The $name didn't come up in upload mode, so I haven't written anything to it." 'Red'
            Show-Replug $name
            Say 'Close the Serial Monitor in the Arduino IDE if it is open. Then try again.'
            exit 1
        }
        if (-not $SampleFolder) { Start-Sleep -Seconds 1 }
    }

    # 6. Write, after one last look at the serial number behind this COM port.
    $last = Find-Board $target $true
    if (-not $last -or $last.Port -ne $ready.Port) {
        Say "The $name moved or disappeared just before writing, so I haven't written anything to it." 'Red'
        Show-Replug $name
        exit 1
    }
    Say "Writing to the $name on $($last.Port)..."
    if (-not (Write-Board $last.Port $build $sketch)) {
        Write-Host ''
        Say "The upload to the $name didn't finish. Its program may be damaged." 'Red'
        Show-Replug $name
        Say 'Then double-click Upload to a board again.'
        exit 1
    }

    # 7. Wait for the same board to come back. Only Windows' list is read: the port stays closed.
    $back = Wait-Board $target $false 40
    Write-Host ''
    if (-not $back) {
        Say "The upload finished, but the $name hasn't come back." 'Red'
        Show-Replug $name
        Say 'Then double-click Which board is which. If it still says upload mode, upload again.'
        exit 1
    }
    Say "Done. The $name is back on $($back.Port) with its new program." 'Green'
    if ($name -eq 'CONTROLLER') { Say 'Check its readings on the dashboard before you turn the 12 V back on.' 'Yellow' }
} finally {
    # The built gateway program holds the Wi-Fi login. Keep only the parts that make the next build quick.
    if ($loginFiles -and (Test-Path $loginFiles)) {
        Get-ChildItem $loginFiles | Where-Object { $_.Name -eq 'sketch' -or $_.Name -like 'gateway.ino*' } | Remove-Item -Recurse -Force
    }
    if ($mine) { $lock.ReleaseMutex() }
}
