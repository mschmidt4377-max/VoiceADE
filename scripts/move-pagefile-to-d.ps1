# Moves the Windows pagefile from C: to D:. Run once. Needs admin and a reboot.
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\move-pagefile-to-d.ps1`""
  return
}
$ErrorActionPreference = "Stop"
# 1. Stop Windows from managing the pagefile by itself.
Get-CimInstance Win32_ComputerSystem | Set-CimInstance -Property @{ AutomaticManagedPagefile = $false }
# 2. Create a fixed 16-32 GB pagefile on D:.
New-CimInstance -ClassName Win32_PageFileSetting -Property @{ Name = "D:\pagefile.sys"; InitialSize = [uint32]16384; MaximumSize = [uint32]32768 } | Out-Null
# 3. Remove the pagefile on C:.
Get-CimInstance Win32_PageFileSetting | Where-Object { $_.Name -like "C:*" } | Remove-CimInstance
Get-CimInstance Win32_PageFileSetting | Select-Object Name, InitialSize, MaximumSize | Format-Table | Out-String | Write-Host
Write-Host "Done. Reboot now for it to take effect."
Read-Host "Press Enter to close"
