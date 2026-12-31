$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
Add-Type -AssemblyName System.Windows.Forms
$source = Get-Process -Id ([int]$env:PANETIDE_REMOVE_PID)
$paths = ConvertFrom-Json -InputObject $env:PANETIDE_REMOVE_PATHS
foreach ($path in $paths) {
    $dir = Get-Item -Force -LiteralPath $path
    if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }
}
[Console]::WriteLine('ready')
if ([Console]::ReadLine() -ne 'commit' -or !$source.WaitForExit(30000)) { exit 1 }
foreach ($path in $paths) {
    for ($attempt = 0; $attempt -lt 16; $attempt++) {
        try {
            [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(
                $path, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')
            break
        } catch [System.IO.IOException] {
            Start-Sleep -Milliseconds 300
        }
    }
    if (Test-Path -LiteralPath $path) {
        [void][Windows.Forms.MessageBox]::Show("文件仍在使用，无法移到回收站。请关闭占用程序后重试。", "PaneTide")
        exit 1
    }
}
