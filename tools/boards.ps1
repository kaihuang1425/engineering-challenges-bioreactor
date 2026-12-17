# Shared by find_boards.ps1 and upload_board.ps1: which board is on which COM port.
# READ ONLY: it reads Windows' device list and nothing else. It must never open a COM port, because that can
# drop these boards into upload mode, where nothing controls the heater.
# A board is known only by its USB serial number, because COM numbers change each time it is plugged in.
# Keep this file plain ASCII: Windows PowerShell 5.1 garbles anything else.

function Say($text, $colour = 'Gray') { Write-Host "  $text" -ForegroundColor $colour }

# Our two boards. The serial number is the board's MAC.
function Get-KnownBoards {
    [pscustomobject]@{ Serial = '48CA432F6524'; Name = 'CONTROLLER'; Job = 'runs the heating, stirring and pH'; Sketch = 'firmware/bioreactor_main/bioreactor_main.ino' }
    [pscustomobject]@{ Serial = 'E4B063AF4224'; Name = 'GATEWAY'; Job = 'sends the readings on over Wi-Fi'; Sketch = 'firmware/gateway/gateway.ino' }
}

# Windows' list of USB devices: every COM port, and every Arduino or ESP32 board even if it has no COM port.
# $sampleFile is a JSON list of devices, for testing without boards.
function Read-Devices($sampleFile = '', $includeUnplugged = $false) {
    if ($sampleFile) { return @(Get-Content -Raw $sampleFile | ConvertFrom-Json | ForEach-Object { $_ }) }
    $list = if ($includeUnplugged) { Get-PnpDevice } else { Get-PnpDevice -PresentOnly }
    $list | Where-Object { $_.InstanceId -match '^(USB|FTDIBUS)\\' -and ($_.Class -eq 'Ports' -or $_.InstanceId -match 'VID_(2341|303A)&') } | ForEach-Object {
        $parent = (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_Parent' -ErrorAction SilentlyContinue).Data
        [pscustomobject]@{ InstanceId = $_.InstanceId; Class = $_.Class; FriendlyName = $_.FriendlyName; Parent = $parent }
    }
}

# Turns that list into one entry per board: its serial number, its COM port, and whether it is in upload mode.
function Get-Boards($devices) {
    $known = @(Get-KnownBoards)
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
                Known = $known | Where-Object { $_.Serial -eq $serial }
            }
        }
        if ($device.Class -eq 'Ports' -and $device.FriendlyName -match '\((COM\d+)\)') { $found[$board].Port = $Matches[1] }
    }
    $found.Values
}
