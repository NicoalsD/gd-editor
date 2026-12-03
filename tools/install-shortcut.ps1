# Creates "SimpleCut" shortcuts on the Desktop and in the Start menu.
#
# The shortcut runs `pyw -3 -m simplecut.app` from this repo: pyw is Python
# without a console window, so double-clicking it just opens the editor in
# the browser. The server quits by itself a few seconds after the last
# editor tab is closed. Run again after moving the repo.
#
#   powershell -ExecutionPolicy Bypass -File tools\install-shortcut.ps1
#   powershell -ExecutionPolicy Bypass -File tools\install-shortcut.ps1 -Remove

param([switch]$Remove)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$targets = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'SimpleCut.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'SimpleCut.lnk')
)

if ($Remove) {
    foreach ($t in $targets) { if (Test-Path $t) { Remove-Item $t; "Eliminado: $t" } }
    return
}

# Prefer the py launcher's windowless pyw.exe; fall back to pythonw.exe.
$pyw = (Get-Command pyw.exe -ErrorAction SilentlyContinue).Source
$launcherArgs = '-3 -m simplecut.app'
if (-not $pyw) {
    $py = (Get-Command python.exe -ErrorAction SilentlyContinue).Source
    if ($py -and $py -notmatch 'WindowsApps') { $pyw = Join-Path (Split-Path $py) 'pythonw.exe' }
    $launcherArgs = '-m simplecut.app'
}
if (-not $pyw -or -not (Test-Path $pyw)) {
    throw 'No se encontró Python (pyw.exe / pythonw.exe). Instálalo con: winget install Python.Python.3.13'
}

$icon = Join-Path $repo 'assets\simplecut.ico'
$shell = New-Object -ComObject WScript.Shell
foreach ($t in $targets) {
    $lnk = $shell.CreateShortcut($t)
    $lnk.TargetPath = $pyw
    $lnk.Arguments = $launcherArgs
    $lnk.WorkingDirectory = $repo
    $lnk.IconLocation = "$icon,0"
    $lnk.Description = 'Editor de clips de Geometry Dash'
    $lnk.WindowStyle = 7  # minimized; pyw has no window anyway
    $lnk.Save()
    "Creado: $t"
}
