# Used by "Which board is which.cmd". Says which COM port is the controller and which is the gateway.
# READ ONLY: it reads Windows' device list and nothing else. It must never open a COM port, because that can
# drop these boards into upload mode, where nothing controls the heater. It never uploads.
# A board is known only by its USB serial number, because COM numbers change each time it is plugged in.
# Keep this file plain ASCII: Windows PowerShell 5.1 garbles anything else.
# The options are for testing without boards; the double-click uses none of them.
param(
    [string]$DeviceFile = '',       # sample devices as JSON, instead of this laptop's
    [switch]$IncludeUnplugged,      # also list boards Windows remembers from before
    [switch]$Once
)
$ErrorActionPreference = 'Stop'

$boards = @(
    [pscustomobject]@{ Serial = '48CA432F6524'; Name = 'CONTROLLER'; Job = 'runs the heating, stirring and pH'; Sketch = 'firmware/bioreactor_main/bioreactor_main.ino' }
    [pscustomobject]@{ Serial = 'E4B063AF4224'; Name = 'GATEWAY'; Job = 'sends the readings on over Wi-Fi'; Sketch = 'firmware/gateway/gateway.ino' }
)

function Say($text, $colour = 'Gray') { Write-Host "  $text" -ForegroundColor $colour }

# Windows' list of USB devices: every COM port, and every Arduino or ESP32 board even if it has no COM port.
function Read-Devices {
    if ($DeviceFile) { return @(Get-Content -Raw $DeviceFile | ConvertFrom-Json | ForEach-Object { $_ }) }
    $list = if ($IncludeUnplugged) { Get-PnpDevice } else { Get-PnpDevice -PresentOnly }
    $list | Where-Object { $_.InstanceId -match '^(USB|FTDIBUS)\\' -and ($_.Class -eq 'Ports' -or $_.InstanceId -match 'VID_(2341|303A)&') } | ForEach-Object {
        $parent = (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_Parent' -ErrorAction SilentlyContinue).Data
        [pscustomobject]@{ InstanceId = $_.InstanceId; Class = $_.Class; FriendlyName = $_.FriendlyName; Parent = $parent }
    }
}

# Turns that list into one entry per board: its serial number, its COM port, and whether it is in upload mode.
function Get-Boards($devices) {
    $found = [ordered]@{}
    foreach ($device in $devices) {
        # A COM port is one part (&MI_..) of a board. The board itself, its parent, holds the serial number.
        $isPart = $device.InstanceId -match '&MI_\d' -or $device.InstanceId -notmatch '^USB\\'
        $board = if ($isPart) { "$($device.Parent)" } else { $device.InstanceId }
        if ($board -notmatch '^USB\\VID_') { $board = $device.InstanceId }
        if (-not $found.Contains($board)) {
            $last = ($board -split '\\')[-1]
            # Windows makes up an id with & in it when a device has no serial number, so that isn't one.
            $serial = if ($last -match '&') { '' } else { ($last -replace '[:-]', '').ToUpper() }
            $found[$board] = [pscustomobject]@{
                Serial = $serial
                Port = ''
                UploadMode = $board -match 'VID_303A&PID_1001'
                Known = $boards | Where-Object { $_.Serial -eq $serial }
            }
        }
        if ($device.Class -eq 'Ports' -and $device.FriendlyName -match '\((COM\d+)\)') { $found[$board].Port = $Matches[1] }
    }
    $found.Values
}

function Show-Boards($found) {
    $ready = 0
    foreach ($board in $boards) {
        $here = @($found | Where-Object { $_.Known -and $_.Known.Serial -eq $board.Serial })
        if (-not $here.Count) {
            Say "$($board.Name): not plugged in." 'Yellow'
        }
        foreach ($one in $here) {
            if ($one.UploadMode) {
                $where = if ($one.Port) { " ($($one.Port))" } else { '' }
                Say "$($board.Name): in upload mode$where. Its program isn't running." 'Red'
                if ($board.Name -eq 'CONTROLLER') { Say "Nothing is controlling the heater. Turn the heater's 12 V off now." 'Red' }
                Say 'To get it out of upload mode, unplug its USB cable and plug it back in.'
            } elseif (-not $one.Port) {
                Say "$($board.Name): plugged in, but Windows hasn't given it a COM port." 'Yellow'
                Say 'Unplug its USB cable, wait five seconds and plug it back in.'
            } else {
                $ready++
                Say "$($one.Port) is the $($board.Name). It $($board.Job)." 'Green'
                Say "Upload only this to it: $($board.Sketch)"
            }
        }
        Write-Host ''
    }
    foreach ($one in @($found | Where-Object { -not $_.Known })) {
        $where = if ($one.Port) { $one.Port } else { 'A board with no COM port' }
        $number = if ($one.Serial) { "its serial number is $($one.Serial)" } else { 'it has no serial number' }
        Say "$($where): I don't know this board, don't upload to it ($number)." 'Red'
        Write-Host ''
    }
    if (-not @($found).Count) {
        Say "Windows can't see any board. Plug one in with a USB cable that carries data, not only power."
        Write-Host ''
    }
    if ($ready) {
        Say 'In the Arduino IDE, open the file named above. Then pick:' 'White'
        Say '  Tools > Board:  Arduino Nano ESP32'
        Say '  Tools > Port:   the COM number shown above for that board'
        Say 'Both boards have the same name there, so go by the COM number.'
        Say 'COM numbers change when a board is plugged in again, so look here before every upload.'
        Write-Host ''
    }
    Say "Turn the heater's 12 V off before uploading." 'Yellow'
}

do {
    Write-Host ''
    Write-Host '  WHICH BOARD IS WHICH' -ForegroundColor White
    if ($DeviceFile -or $IncludeUnplugged) { Say '(TEST: these are not boards plugged in now)' 'Magenta' }
    Write-Host ''
    Show-Boards @(Get-Boards @(Read-Devices))
    Write-Host ''
    if ($Once) { break }
    $null = Read-Host '  Press Enter to look again, or close this window'
} while ($true)
