# 守护脚本（PowerShell）：启动服务，崩溃时自动重启
#
# 用法: .\scripts\daemon.ps1    （或 npm run daemon）
# 停止: Ctrl+C
$ErrorActionPreference = 'Continue'

# 将 Ctrl+C 作为普通键盘输入读取，由守护循环自行处理（而不是直接终止脚本）
# 无控制台环境（任务计划隐藏窗口/后台运行）下该设置会抛错，忽略即可
try { [Console]::TreatControlCAsInput = $true } catch { }

$Root = Split-Path -Parent $PSScriptRoot
$Server = Join-Path $Root 'server.js'
$RestartDelaySeconds = 2
$MaxFastCrashes = 5
$FastWindowSeconds = 10

$fastCrashes = 0

if (-not (Test-Path $Server)) {
    Write-Host "[daemon] ❌ 未找到 server.js: $Server"
    exit 1
}

Write-Host '[daemon] P2P WebRTC 聊天室守护进程（Ctrl+C 停止）'

while ($true) {
    Write-Host '[daemon] 启动服务: node server.js'
    $startedAt = Get-Date
    try {
        $p = Start-Process -FilePath 'node' -ArgumentList ('"{0}"' -f $Server) -NoNewWindow -PassThru
    } catch {
        Write-Host "[daemon] ❌ 无法启动 node: $($_.Exception.Message)"
        exit 1
    }
    Write-Host "[daemon] 服务已启动 (pid=$($p.Id))"

    # 等待服务退出；期间轮询 Ctrl+C
    while (-not $p.HasExited) {
        try {
            if ([Console]::KeyAvailable) {
                $key = [Console]::ReadKey($true)
                if (($key.Modifiers -band [ConsoleModifiers]::Control) -and ($key.Key -eq 'C')) {
                    Write-Host '[daemon] 收到 Ctrl+C，正在停止服务…'
                    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { }
                    Write-Host '[daemon] 已停止'
                    exit 0
                }
            }
        } catch { }  # 无控制台输入缓冲时（如后台运行）忽略
        Start-Sleep -Milliseconds 200
    }

    $code = $p.ExitCode
    $uptime = ((Get-Date) - $startedAt).TotalSeconds

    # 防疯狂重启：短时间内连续崩溃则停止
    if ($uptime -lt $FastWindowSeconds) {
        $fastCrashes++
        if ($fastCrashes -ge $MaxFastCrashes) {
            Write-Host "[daemon] ❌ 服务在 ${FastWindowSeconds}s 内连续崩溃 $fastCrashes 次，疑似配置错误，停止重启。请手动运行: npm start"
            exit 1
        }
    } else {
        $fastCrashes = 0
    }

    Write-Host "[daemon] 服务退出 (code=$code)，${RestartDelaySeconds}s 后自动重启…"
    Start-Sleep -Seconds $RestartDelaySeconds
}
