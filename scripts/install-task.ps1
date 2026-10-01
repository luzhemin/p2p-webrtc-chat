# 注册任务计划：开机登录后延迟 15 秒自动启动聊天室守护服务
#
# 用法:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-task.ps1           # 注册
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-task.ps1 -Remove  # 移除
#
# 注册后:
#   开机 → 用户登录 → 延迟 15 秒 → 隐藏窗口运行 scripts/daemon.ps1（含崩溃自动重启）
#   立即启动: Start-ScheduledTask -TaskName chat-daemon
#   立即停止: Stop-ScheduledTask  -TaskName chat-daemon
param(
    [switch]$Remove
)

$TaskName = 'chat-daemon'
$ScriptDir = Split-Path -Parent $PSScriptRoot
$DaemonScript = Join-Path $ScriptDir 'scripts\daemon.ps1'
$DelaySeconds = 15

if ($Remove) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "已移除任务计划 $TaskName"
    exit 0
}

if (-not (Test-Path $DaemonScript)) {
    Write-Host "未找到守护脚本: $DaemonScript"
    exit 1
}

# 动作：隐藏窗口运行 PowerShell 守护脚本
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$DaemonScript`""

# 触发：当前用户登录后延迟 15 秒
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = "PT${DelaySeconds}S"

# 策略：不限运行时长（常驻）；电池供电也可运行/不中断；
#       错过触发（如休眠）后尽快补启动；已有实例运行时不重复启动
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName `
    -Action $action -Trigger $trigger -Settings $settings `
    -Description 'P2P WebRTC 聊天室守护服务（开机登录后延迟 15 秒自动启动，崩溃自动重启）' `
    -Force | Out-Null

Write-Host ''
Write-Host "任务计划已注册: $TaskName"
Write-Host "  触发: 用户登录后延迟 $DelaySeconds 秒（隐藏窗口运行 scripts/daemon.ps1）"
Write-Host "  立即启动: Start-ScheduledTask -TaskName $TaskName"
Write-Host "  立即停止: Stop-ScheduledTask -TaskName $TaskName"
Write-Host "  移除任务: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-task.ps1 -Remove"
