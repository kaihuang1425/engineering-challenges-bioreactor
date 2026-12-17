# Used by "Which board is which.cmd". Says which COM port is the controller and which is the gateway.
# READ ONLY: it reads Windows' device list and nothing else. It must never open a COM port, because that can
# drop these boards into upload mode, where nothing controls the heater. It never uploads.
# Keep this file plain ASCII: Windows PowerShell 5.1 garbles anything else.
# The options are for testing without boards; the double-click uses none of them.
param(
    [string]$DeviceFile = '',       # sample devices as JSON, instead of this laptop's
    [switch]$IncludeUnplugged,      # also list boards Windows remembers from before
    [switch]$Once
)
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'boards.ps1')   # the two boards, and how to tell them apart
$boards = @(Get-KnownBoards)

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
    Show-Boards @(Get-Boards @(Read-Devices $DeviceFile $IncludeUnplugged))
    Write-Host ''
    if ($Once) { break }
    $null = Read-Host '  Press Enter to look again, or close this window'
} while ($true)
