switch -CaseSensitive ($action) {
    'drives' {
        Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID,Size,FreeSpace,VolumeName | ConvertTo-Json -Compress
    }
    'windows' {
        (Get-CimInstance Win32_OperatingSystem).Caption
    }
    'binSize' {
        $sh=New-Object -ComObject Shell.Application;$s=0;foreach($i in $sh.NameSpace(10).Items()){$s+=$i.Size};Write-Output $s
    }
    'startupCount' {
        $n=0;
        foreach($p in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run','HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'){
         $k=Get-Item -Path $p -ErrorAction SilentlyContinue; if($k){$n+=$k.GetValueNames().Count}};
        Write-Output $n
    }
    'tasks' {
        Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {$_.TaskPath -notlike '\Microsoft\*'} | Select-Object TaskName,TaskPath,State | ConvertTo-Json -Compress
    }
    'processes' {
        Get-Process | Sort-Object WS -Descending | Select-Object -First 80 Name,Id,WS,MainWindowTitle | ConvertTo-Json -Compress
    }
    'trimMemory' {
        Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class MemTrim{[DllImport("psapi.dll")]public static extern int EmptyWorkingSet(IntPtr h);}';
        $before=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory;
        $n=0;
        foreach($p in Get-Process){ try{ if([MemTrim]::EmptyWorkingSet($p.Handle) -ne 0){$n++} }catch{} };
        Start-Sleep -Milliseconds 600;
        $after=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory;
        Write-Output "$n $before $after"
    }
    'drivers' {
        $bad=@{};
        Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue | Where-Object {$_.ConfigManagerErrorCode -ne 0} | ForEach-Object { if($_.PNPDeviceID){$bad[$_.PNPDeviceID]=$_.ConfigManagerErrorCode} };
        $d=Get-CimInstance Win32_PnPSignedDriver -ErrorAction SilentlyContinue | Where-Object {$_.DeviceName} | Select-Object DeviceName,DriverVersion,DriverDate,Manufacturer,DeviceClass,DeviceID;
        $d | ForEach-Object { $_ | Add-Member -NotePropertyName Err -NotePropertyValue ([int]($bad[$_.DeviceID])) -PassThru } | ConvertTo-Json -Compress -Depth 2
    }
    'hardware' {
        $o=[ordered]@{};
        $cs=Get-CimInstance Win32_ComputerSystem; $bios=Get-CimInstance Win32_BIOS; $bb=Get-CimInstance Win32_BaseBoard; $os=Get-CimInstance Win32_OperatingSystem;
        $o.cpu=@(Get-CimInstance Win32_Processor | ForEach-Object { [ordered]@{name=$_.Name.Trim();cores=$_.NumberOfCores;threads=$_.NumberOfLogicalProcessors;mhz=$_.MaxClockSpeed} });
        $o.gpu=@(Get-CimInstance Win32_VideoController | Where-Object {$_.Name} | ForEach-Object { [ordered]@{name=$_.Name;ram=[int64]$_.AdapterRAM;drv=$_.DriverVersion} });
        $o.mem=@(Get-CimInstance Win32_PhysicalMemory | ForEach-Object { [ordered]@{cap=[int64]$_.Capacity;speed=$_.Speed;mfr=$_.Manufacturer;slot=$_.DeviceLocator} });
        $o.disk=@(Get-CimInstance Win32_DiskDrive | ForEach-Object { [ordered]@{model=$_.Model;size=[int64]$_.Size;type=$_.MediaType} });
        $o.mon=@(Get-CimInstance Win32_DesktopMonitor -ErrorAction SilentlyContinue | Where-Object {$_.ScreenWidth} | ForEach-Object { [ordered]@{w=$_.ScreenWidth;h=$_.ScreenHeight} });
        $o.sys=[ordered]@{maker=$cs.Manufacturer;model=$cs.Model;board=($bb.Manufacturer+' '+$bb.Product);bios=($bios.Manufacturer+' '+$bios.SMBIOSBIOSVersion);os=$os.Caption;osver=$os.Version;host=$cs.Name};
        $o | ConvertTo-Json -Compress -Depth 4
    }
    'diskHealth' {
        $res=@();
        Get-PhysicalDisk -ErrorAction SilentlyContinue | ForEach-Object {
          $d=$_; $rc=$d | Get-StorageReliabilityCounter -ErrorAction SilentlyContinue;
          $res += [ordered]@{
            name=$d.FriendlyName; media=$d.MediaType; bus=$d.BusType;
            size=[int64]$d.Size; health=$d.HealthStatus; usage=$d.Usage;
            temp=[int]$rc.Temperature; poh=[int]$rc.PowerOnHours; wear=[int]$rc.Wear;
            readErr=[int64]$rc.ReadErrorsTotal; writeErr=[int64]$rc.WriteErrorsTotal }
        };
        ConvertTo-Json -InputObject @($res) -Compress -Depth 3
    }
    'network' {
        $ip=Get-NetIPConfiguration -ErrorAction SilentlyContinue | Where-Object {$_.IPv4Address -and $_.NetAdapter.Status -eq 'Up'} | Select-Object -First 1;
        $o=[ordered]@{
          ipv4=($ip.IPv4Address.IPAddress -join ', ');
          gw=($ip.IPv4DefaultGateway.NextHop -join ', ');
          dns=($ip.DNSServer | Where-Object {$_.AddressFamily -eq 2} | ForEach-Object {$_.ServerAddresses} ) -join ', ';
          adapter=$ip.InterfaceAlias;
        };
        try{ $pub=(Invoke-RestMethod -Uri 'https://api.ipify.org?format=json' -TimeoutSec 4).ip; $o.pub=$pub }catch{ $o.pub='(获取失败)' }
        $o | ConvertTo-Json -Compress
    }
    'traffic' {
        $s=Get-NetAdapterStatistics -ErrorAction SilentlyContinue | Measure-Object -Property ReceivedBytes,SentBytes -Sum; $rx=(Get-NetAdapterStatistics | Measure-Object ReceivedBytes -Sum).Sum; $tx=(Get-NetAdapterStatistics | Measure-Object SentBytes -Sum).Sum; Write-Output "$rx $tx"
    }
    'ports' {
        Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Sort-Object LocalPort -Unique | ForEach-Object {
          $p=Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue;
          '{0,-7} {1}' -f $_.LocalPort, ($p.ProcessName + ' (PID ' + $_.OwningProcess + ')')
        } | Select-Object -First 60 | Out-String
    }
    'registry' {
        $res=@();
        foreach($base in 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall','HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'){
          Get-ChildItem $base -ErrorAction SilentlyContinue | ForEach-Object {
            $p=Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue;
            if($p.DisplayName -and $p.InstallLocation){
              $loc=$p.InstallLocation.Trim('"').TrimEnd('\');
              if($loc.Length -gt 3 -and $loc -match '^[A-Za-z]:\\' -and -not (Test-Path -LiteralPath $loc)){
                $res += [ordered]@{type='残留卸载项';name=[string]$p.DisplayName;reason='安装目录不存在: '+$loc;path=($_.PSPath -replace '.*Registry::','');valname=''}
              }
            }
          }
        };
        foreach($base in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run','HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run'){
          $k=Get-Item $base -ErrorAction SilentlyContinue;
          if($k){ foreach($n in $k.GetValueNames()){ if(-not $n){continue}
            $v=[string]$k.GetValue($n); $m=[regex]::Match($v,'^"?([A-Za-z]:\\[^"]+?\.exe)');
            if($m.Success -and -not (Test-Path -LiteralPath $m.Groups[1].Value)){
              $res += [ordered]@{type='失效启动项';name=$n;reason='程序不存在: '+$m.Groups[1].Value;path=$base;valname=$n}
            }
          }}
        };
        foreach($base in 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths'){
          Get-ChildItem $base -ErrorAction SilentlyContinue | ForEach-Object {
            $d=(Get-ItemProperty $_.PSPath -Name '(default)' -ErrorAction SilentlyContinue).'(default)';
            if($d){ $ex=$d.Trim('"'); if($ex -match '^[A-Za-z]:\\' -and -not (Test-Path -LiteralPath $ex)){
              $res += [ordered]@{type='失效程序路径';name=$_.PSChildName;reason='程序不存在: '+$ex;path=($_.PSPath -replace '.*Registry::','');valname=''}
            }}
          }
        };
        ConvertTo-Json -InputObject @($res) -Compress -Depth 3
    }
    default { throw '未知查询' }
}
