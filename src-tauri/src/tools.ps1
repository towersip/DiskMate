$ErrorActionPreference = 'Stop'
$sys = Join-Path $env:SystemRoot 'System32'
$task = 'DiskMate_AutoClean'

switch -CaseSensitive ($action) {
    'emptyBin' { Clear-RecycleBin -Force }
    'clipboard' { Set-Clipboard -Value '' }
    'stopProcess' {
        $p = Get-Process -Id ([int]$request.id)
        if ($p.Name -ne $request.name -or $p.Name -in @('system','idle','csrss','wininit','winlogon','services','lsass','smss','dwm','explorer','diskmate')) {
            throw '禁止结束该进程'
        }
        Stop-Process -InputObject $p -Force
        'OK'
    }
    'wingetList' {
        winget.exe upgrade --include-unknown --accept-source-agreements --disable-interactivity
        exit $LASTEXITCODE
    }
    'wingetUpgrade' {
        if ($request.id -notmatch '^[A-Za-z0-9][A-Za-z0-9._+-]+$') { throw '软件 ID 无效' }
        winget.exe upgrade --id $request.id --exact --silent --accept-package-agreements --accept-source-agreements --disable-interactivity
        exit $LASTEXITCODE
    }
    'sfc' { Start-Process "$sys\cmd.exe" '/d /k sfc /scannow' }
    'dism' { Start-Process "$sys\cmd.exe" '/d /k Dism.exe /Online /Cleanup-Image /StartComponentCleanup' }
    'flushDns' { & "$sys\ipconfig.exe" /flushdns; exit $LASTEXITCODE }
    'winsock' { & "$sys\netsh.exe" winsock reset; exit $LASTEXITCODE }
    'rebuildIcons' {
        Stop-Process -Name explorer -Force
        try {
            Remove-Item -LiteralPath "$env:LOCALAPPDATA\IconCache.db" -Force -ErrorAction SilentlyContinue
            Get-ChildItem -LiteralPath "$env:LOCALAPPDATA\Microsoft\Windows\Explorer" -Filter 'iconcache_*.db' -File |
                Remove-Item -Force -ErrorAction SilentlyContinue
        } finally { Start-Process "$env:SystemRoot\explorer.exe" }
    }
    'restorePoint' {
        Enable-ComputerRestore -Drive ($env:SystemDrive + '\') -ErrorAction SilentlyContinue
        Checkpoint-Computer -Description 'DiskMate 手动还原点' -RestorePointType MODIFY_SETTINGS
        'OK'
    }
    'restore' { Start-Process "$sys\rstrui.exe" }
    'hosts' { Start-Process "$sys\notepad.exe" -ArgumentList ('"' + $sys + '\drivers\etc\hosts"') }
    'battery' {
        [IO.Directory]::CreateDirectory($data) | Out-Null
        & "$sys\powercfg.exe" /batteryreport /output (Join-Path $data 'battery-report.html')
        exit $LASTEXITCODE
    }
    { $_ -in @('dfrgui', 'cleanmgr', 'taskmgr', 'msconfig') } { Start-Process "$sys\$action.exe" }
    { $_ -in @('devmgmt', 'services', 'diskmgmt') } { Start-Process "$sys\$action.msc" }
    'driverBackup' {
        $target = $request.target
        if (Test-Path -LiteralPath $target) { throw '备份目录已存在，请选择其他目录' }
        [IO.Directory]::CreateDirectory($target) | Out-Null
        try { Export-WindowsDriver -Online -Destination $target | Out-Null }
        catch { & "$sys\pnputil.exe" /export-driver '*' $target; exit $LASTEXITCODE }
    }
    'ping' {
        if ($request.host -notmatch '^[a-zA-Z0-9:][a-zA-Z0-9.:\-]{0,253}$') { throw '域名或 IP 无效' }
        Test-Connection -ComputerName $request.host -Count 4 -ErrorAction Continue |
            Select-Object Address,IPV4Address,ResponseTime,StatusCode | Format-Table | Out-String
    }
    'shortcuts' {
        $sh = New-Object -ComObject WScript.Shell
        $roots = @('DesktopDirectory','CommonPrograms','Programs') | ForEach-Object { [Environment]::GetFolderPath($_) }
        $result = foreach ($root in $roots) {
            if (!$root) { continue }
            Get-ChildItem -LiteralPath $root -Filter *.lnk -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
                try {
                    $t = $sh.CreateShortcut($_.FullName).TargetPath
                    if ($t -and !(Test-Path -LiteralPath $t)) { [ordered]@{lnk=$_.FullName;target=$t} }
                } catch {}
            }
        }
        ConvertTo-Json -InputObject @($result) -Compress
    }
    'scheduleStatus' {
        if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { 'YES' } else { 'NO' }
    }
    'schedule' {
        if (!$request.on) {
            Unregister-ScheduledTask -TaskName $task -Confirm:$false
            break
        }
        $job = 'foreach ($root in @($env:TEMP, "$env:WINDIR\Temp")) {
            if (!$root -or !(Split-Path -Parent $root) -or ((Get-Item -LiteralPath $root).Attributes -band 1024)) { continue }
            Get-ChildItem -LiteralPath $root -File -Force -ErrorAction SilentlyContinue |
                Where-Object { !($_.Attributes -band 1024) } | Remove-Item -Force -ErrorAction SilentlyContinue
        }
        Clear-RecycleBin -Force -ErrorAction SilentlyContinue'
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($job))
        $a = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -EncodedCommand $encoded"
        $t = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At 3am
        $p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -RunLevel Highest
        Register-ScheduledTask -TaskName $task -Action $a -Trigger $t -Principal $p -Force | Out-Null
    }
    default { throw '未知系统工具' }
}
