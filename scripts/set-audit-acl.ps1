# ==============================================================================
#  set-audit-acl.ps1 -- 收紧审计日志目录的访问权限
# ==============================================================================
#
#  审计日志里有房间号、昵称、来源 IP，属于个人数据。本脚本把目录权限收到最小：
#    只保留 当前用户 / SYSTEM / Administrators 三个主体的完全控制，并阻断继承，
#    其他任何账户（含 Users、Everyone、来宾）都不再有任何访问权。
#
#  实现要点（顺序很重要）：
#    1) 先 /grant:r 显式授予三个主体 —— 保证任何时候当前用户都还有访问权
#    2) 再 /inheritance:r 阻断继承 —— 此时已有显式授权，即使这步失败也不会被锁在外面
#  不要反过来做：先阻断继承会让目录短暂处于「只剩继承 ACE 被删空」的状态，
#  实测 icacls /inheritance:r 在这一步报过拒绝访问，随后目录 DACL 被清空，
#  连属主用户都写不进去，只能靠重新授权救回来。
#
#  用法:
#    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-audit-acl.ps1
#    powershell ... -File scripts\set-audit-acl.ps1 -Path D:\somewhere\chat-audit
#
#  不传 -Path 时与 server.js 保持一致：项目根目录的同级 chat-audit 目录。
#  脚本幂等，可反复执行；不会删除任何日志文件。
# ==============================================================================

[CmdletBinding()]
param(
    [string]$Path
)

$ErrorActionPreference = 'Stop'

if (-not $Path) {
    $Root = Split-Path -Parent $PSScriptRoot      # 项目根目录
    $Parent = Split-Path -Parent $Root            # 项目根的同级目录
    $Path = Join-Path $Parent 'chat-audit'
}
$Path = [IO.Path]::GetFullPath($Path)

if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
    Write-Host ">> 已创建目录: $Path"
}
if (-not (Test-Path -LiteralPath $Path)) {
    Write-Host "!! 无法创建目录: $Path"
    exit 1
}

$user = "$env:USERDOMAIN\$env:USERNAME"
$selfSid = (New-Object Security.Principal.NTAccount($user)).Translate([Security.Principal.SecurityIdentifier]).Value

Write-Host ">> 目标目录: $Path"
Write-Host ">> 保留主体: $user / SYSTEM / Administrators"

# 用 SID 而不是组名，避免中文系统上 Administrators / SYSTEM 写法不一致导致失败
# ${selfSid} 的写法避免 PowerShell 把 "$selfSid:" 当成带驱动器名的变量
$grants = @(
    "*${selfSid}:(OI)(CI)F",
    '*S-1-5-18:(OI)(CI)F',         # SYSTEM
    '*S-1-5-32-544:(OI)(CI)F'      # Administrators
)

# 1) 先显式授权（/grant:r 只替换指定 SID 的规则，不动其他规则）
& icacls.exe $Path /grant:r @grants /T | Out-Null
$grantCode = $LASTEXITCODE
if ($grantCode -ne 0) {
    Write-Host "!! 授权失败 (icacls code=$grantCode)，目录权限未改动"
    exit 1
}

# 2) 再阻断继承；失败只警告不退出（此时显式授权已经生效，不会被锁在外面）
& icacls.exe $Path /inheritance:r /T | Out-Null
$inheritCode = $LASTEXITCODE
if ($inheritCode -ne 0) {
    Write-Host "!! 阻断继承未成功 (icacls code=$inheritCode)，显式授权仍然生效，可稍后重试"
}

# 3) 回读确认（IdentityReference 显示的是账户名，比较时要统一翻译成 SID）
$final = Get-Acl -LiteralPath $Path
$allowed = @($selfSid, 'S-1-5-18', 'S-1-5-32-544')
$unexpected = @($final.Access | Where-Object {
    try {
        $sid = $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        $sid -notin $allowed
    } catch {
        $true   # 翻译不了的主体一律视为异常，交给人工确认
    }
})

Write-Host ''
Write-Host '>> 当前 ACL:'
$final.Access | ForEach-Object {
    '   {0} | {1} | {2} | 继承={3}' -f $_.IdentityReference.Value, $_.AccessControlType, $_.FileSystemRights, $_.IsInherited
}
Write-Host ">> 继承已阻断: $($final.AreAccessRulesProtected)"

if ($unexpected.Count -gt 0) {
    Write-Host ''
    Write-Host '!! 仍存在其他主体的权限，请手动检查:'
    $unexpected | ForEach-Object { '   ' + $_.IdentityReference.Value + ' ' + $_.FileSystemRights }
    exit 1
}

# 4) 写权限自检：能建文件才算真的没把自己锁在外面
$probe = Join-Path $Path ('.acl-probe-' + [guid]::NewGuid().ToString('N'))
try {
    Set-Content -LiteralPath $probe -Value 'ok' -ErrorAction Stop
    Remove-Item -LiteralPath $probe -Force
    Write-Host ''
    Write-Host '✅ 权限已收紧：仅当前用户 / SYSTEM / Administrators 可访问，且当前用户可写'
} catch {
    Write-Host ''
    Write-Host "!! ACL 已设置，但当前用户写入失败: $($_.Exception.Message)"
    exit 1
}
