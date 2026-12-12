$ErrorActionPreference = 'Stop'
$run = @{
    RunHKCU = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    RunHKLM = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run'
    RunHKLM32 = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
    BK = 'HKCU:\Software\DiskMate\DisabledStartup'
}
$roots = @{
    'HKCR:\*\shell' = '所有文件'
    'HKCR:\Directory\shell' = '文件夹'
    'HKCR:\Directory\Background\shell' = '桌面空白处'
    'HKCR:\Drive\shell' = '磁盘'
}
$menuBackup = 'HKCU:\Software\DiskMate\DisabledContextMenu'
$settings = @{
    visual = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\VisualEffects','VisualFXSetting',2)
    menushow = @('HKCU:\Control Panel\Desktop','MenuShowDelay','0')
    bgapps = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\BackgroundAccessApplications','GlobalUserDisabled',1)
    n = @('HKCU:\Software\Microsoft\GameBar','UseNexusForGameBarEnabled',0)
    d = @('HKCU:\System\GameConfigStore','GameDVR_Enabled',0)
}

function Ensure-RegistryKey($Path) {
    if (!(Test-Path -LiteralPath $Path)) { New-Item -Path $Path -Force | Out-Null }
}
function Set-OptionValue($Id, $Value) {
    $path,$name,$on = $settings[$Id]
    if ($request.want) { $Value = $on }
    if ($null -eq $Value) {
        Remove-ItemProperty -LiteralPath $path -Name $name -ErrorAction SilentlyContinue
    } else {
        Ensure-RegistryKey $path
        if ($Id -eq 'menushow') { $Value = [string]$Value } else { $Value = [int]$Value }
        Set-ItemProperty -LiteralPath $path -Name $name -Value $Value
    }
}
if ($action -in @('contextMenu','toggleContext')) {
    New-PSDrive -Name HKCR -PSProvider Registry -Root HKEY_CLASSES_ROOT | Out-Null
}

switch -CaseSensitive ($action) {
    'startup' {
        $items = foreach ($kind in $run.Keys) {
            $key = Get-Item -LiteralPath $run[$kind] -ErrorAction SilentlyContinue
            if (!$key) { continue }
            foreach ($name in $key.GetValueNames()) {
                if ($name) { [ordered]@{kind=$kind;name=$name;cmd=[string]$key.GetValue($name)} }
            }
        }
        ConvertTo-Json -InputObject @($items) -Compress
    }
    'toggleStartup' {
        $name,$kind = $request.name,$request.kind
        if ($kind -eq 'Task') {
            $task = Get-ScheduledTask -TaskPath ([WildcardPattern]::Escape($request.taskPath)) -TaskName ([WildcardPattern]::Escape($name)) |
                Where-Object { $_.TaskName -eq $name -and $_.TaskPath -eq $request.taskPath -and $_.TaskPath -notlike '\Microsoft\*' }
            if (!$task) { throw '找不到计划任务' }
            if ($request.disable) { $task | Disable-ScheduledTask } else { $task | Enable-ScheduledTask }
        } elseif ($kind -in @('RunHKCU','RunHKLM','RunHKLM32')) {
            $backup = $kind + '|' + $name
            if ($request.disable) {
                $value = (Get-Item -LiteralPath $run[$kind]).GetValue($name)
                if (!$value) { throw '启动项已改变' }
                Ensure-RegistryKey $run.BK
                Set-ItemProperty -LiteralPath $run.BK -Name $backup -Value $value
                Remove-ItemProperty -LiteralPath $run[$kind] -Name $name
            } else {
                $value = (Get-Item -LiteralPath $run.BK).GetValue($backup)
                if (!$value) { throw '备份不存在' }
                Ensure-RegistryKey $run[$kind]
                Set-ItemProperty -LiteralPath $run[$kind] -Name $name -Value $value
                Remove-ItemProperty -LiteralPath $run.BK -Name $backup
            }
        } elseif ($kind -in @('FolderUser','FolderCommon')) {
            $file = $request.file
            if ($file -notmatch '^[^\\/:*?"<>|]+\.(lnk|exe|bat|cmd|url)$') { throw '文件名无效' }
            $dir = if ($kind -eq 'FolderUser') { $env:APPDATA } else { $env:ProgramData }
            $dir = Join-Path $dir 'Microsoft\Windows\Start Menu\Programs\Startup'
            $backup = Join-Path $data "DisabledStartup\$kind"
            if ($request.disable) { $from,$to = $dir,$backup } else { $from,$to = $backup,$dir }
            [IO.Directory]::CreateDirectory($to) | Out-Null
            [IO.File]::Move((Join-Path $from $file), (Join-Path $to $file))
        } else { throw '未知启动项' }
    }
    'history' {
        if ($request.key -notin @('RunMRU','TypedPaths')) { throw '未知历史记录' }
        $path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\' + $request.key
        if ($request.remove) { Remove-Item -LiteralPath $path }
        elseif (Test-Path -LiteralPath $path) { (Get-Item -LiteralPath $path).GetValueNames().Count }
        else { 0 }
    }
    'contextMenu' {
        $items = foreach ($root in $roots.Keys) {
            Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | ForEach-Object {
                $key = $_
                $cmd = Get-Item -LiteralPath ($key.PSPath + '\command') -ErrorAction SilentlyContinue
                $text = if ($cmd) { $cmd.GetValue('') } else { '' }
                [ordered]@{name=$key.PSChildName;disp=[string]$key.GetValue('');loc=$roots[$root];root=$root;
                    cmd=[string]$text;enabled=('LegacyDisable' -notin $key.GetValueNames())}
            }
        }
        ConvertTo-Json -InputObject @($items) -Compress
    }
    'toggleContext' {
        $it = $request.item
        if (!$roots.ContainsKey($it.root) -or $it.name -match '[\\/]' -or $it.name -in @('', '.', '..')) { throw '无效菜单项' }
        $path = $it.root + '\' + $it.name
        $key = $roots[$it.root] + '|' + $it.name
        if ($request.disable) {
            Ensure-RegistryKey $menuBackup
            Set-ItemProperty -LiteralPath $menuBackup -Name $key -Value ($it | ConvertTo-Json -Compress)
            Set-ItemProperty -LiteralPath $path -Name LegacyDisable -Value ''
        } else {
            Remove-ItemProperty -LiteralPath $path -Name LegacyDisable
            Remove-ItemProperty -LiteralPath $menuBackup -Name $key -ErrorAction SilentlyContinue
        }
    }
    'cleanRegistry' {
        $path = $request.path -replace '^HKLM:', 'HKEY_LOCAL_MACHINE' -replace '^HKCU:', 'HKEY_CURRENT_USER'
        $base = '^HKEY_(LOCAL_MACHINE|CURRENT_USER)\\SOFTWARE\\(WOW6432Node\\)?Microsoft\\Windows\\CurrentVersion\\'
        if ($request.value) {
            if ($path -notmatch ($base+'Run$')) { throw '无效启动项' }
        } elseif ($path -notmatch ($base+'(Uninstall|App Paths)\\[^\\]+$')) { throw '无效注册表路径' }
        if ($request.stamp -notmatch '^\d{17}$') { throw '无效备份标识' }
        $dir = Join-Path $data ('reg-backup-' + $request.stamp)
        [IO.Directory]::CreateDirectory($dir) | Out-Null
        $backup = Join-Path $dir ('item-{0:D3}.reg' -f ([int]$request.index + 1))
        if (Test-Path -LiteralPath $backup) { throw '备份已存在' }
        & "$env:SystemRoot\System32\reg.exe" export $path $backup
        if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $backup)) { throw '备份失败' }
        if ($request.value) { Remove-ItemProperty -LiteralPath "Registry::$path" -Name $request.value }
        else { Remove-Item -LiteralPath "Registry::$path" -Recurse }
    }
    'readOptions' {
        $values = @{}
        foreach ($id in $settings.Keys) {
            $path,$name,$on = $settings[$id]
            $values[$id] = (Get-ItemProperty -LiteralPath $path -Name $name -ErrorAction SilentlyContinue).$name
        }
        $values.gamebar = @{n=$values.n;d=$values.d}
        $scheme = powercfg.exe /getactivescheme | Out-String
        if ($scheme -match '[a-f0-9-]{36}') { $values.power = $Matches[0] }
        $values | ConvertTo-Json -Compress
    }
    'writeOption' {
        $id = $request.id
        if ($id -eq 'power') {
            $uuid = if ($request.want) { '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c' } else { [guid]$request.backup }
            powercfg.exe -setactive $uuid
            exit $LASTEXITCODE
        } elseif ($id -eq 'gamebar') {
            Set-OptionValue n $request.backup.n
            Set-OptionValue d $request.backup.d
        } elseif ($id -in @('visual','menushow','bgapps')) {
            Set-OptionValue $id $request.backup
        } else { throw '未知优化选项' }
    }
    default { throw '未知注册表任务' }
}
