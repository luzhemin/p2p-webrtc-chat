# 用 OpenSSL 生成自签名 HTTPS 证书
#
# 默认 SAN: localhost / 127.0.0.1 / ::1
# 可选：为局域网 IP 减少浏览器警告时追加参数，例如:
#   .\scripts\gen-cert.ps1 192.168.1.100
#   （或 npm run gen-cert -- 192.168.1.100）
#
# 证书输出到项目根目录 cert/（key.pem、cert.pem），有效期 10 年。
# 自签名证书首次访问时浏览器会提示不安全，选择「继续访问」即可。
#
# ⚠️ 覆盖保护：cert/key.pem 或 cert/cert.pem 已存在时默认【拒绝】生成，
#    避免误把外部签发（如 Let's Encrypt / ACME 部署过来的）正式证书冲掉——
#    那会让 https://<你的域名> 的 TLS 一直失效到下一次续期重新部署为止。
#    确认要用自签名证书覆盖时加 -Force，覆盖前旧文件会先备份到 cert/backup/<时间戳>/：
#      .\scripts\gen-cert.ps1 -Force
#      npm run gen-cert -- -Force
param([switch]$Force)

$ErrorActionPreference = 'Stop'

$Root = (Split-Path -Parent $PSScriptRoot) -replace '\\', '/'
$CertDir = "$Root/cert"
New-Item -ItemType Directory -Path $CertDir -Force | Out-Null

# ---- 查找 openssl：优先 PATH，其次常见安装位置（Git for Windows / OpenSSL-Win） ----
function Find-OpenSSL {
    $cmd = Get-Command openssl -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @(
        'C:\Program Files\Git\usr\bin\openssl.exe',
        'C:\Program Files\Git\mingw64\bin\openssl.exe',
        'C:\Program Files (x86)\Git\usr\bin\openssl.exe',
        'C:\Program Files\OpenSSL-Win64\bin\openssl.exe',
        'C:\Program Files (x86)\OpenSSL-Win32\bin\openssl.exe'
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { return $c }
    }
    return $null
}

$OpenSSL = Find-OpenSSL
if (-not $OpenSSL) {
    Write-Host '❌ 未找到 openssl。请安装 Git for Windows 或 OpenSSL-Win64，或将其加入 PATH。'
    exit 1
}

# 防止 Git 自带的 MSYS openssl 把 "/CN=..."、Windows 路径误转换为 MSYS 路径
# （在覆盖保护里也要用 openssl 读现有证书信息，所以提前设置）
$env:MSYS_NO_PATHCONV = '1'
$env:MSYS2_ARG_CONV_EXCL = '*'

# ---- 组装 SAN（subjectAltName） ----
$San = 'DNS:localhost,IP:127.0.0.1,IP:::1'

function Add-San([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) { return }
    $parts = $script:San -split ','
    if ($parts -contains $Value) { return }   # 去重
    if ($Value -match '^\d+\.\d+\.\d+\.\d+$' -or $Value -match ':') {
        $script:San = "$script:San,IP:$Value"   # IPv4 / IPv6
    } else {
        $script:San = "$script:San,DNS:$Value"  # 域名
    }
}

# 可选：命令行追加 IP / 域名
foreach ($arg in $args) { Add-San $arg }

Write-Host ">> OpenSSL: $OpenSSL"
Write-Host ">> SAN: $San"

$KeyPath = "$CertDir/key.pem"
$CrtPath = "$CertDir/cert.pem"

# ---- 覆盖保护：cert/ 下已有证书时默认拒绝生成 ----
# 目的：这台机器上的 cert/key.pem、cert/cert.pem 可能是 ACME（Let's Encrypt）
# 部署过来的正式证书，被自签名证书覆盖后 https://<域名> 的 TLS 会一直失效到
# 下一次续期重新部署为止。因此「已存在」就不动，除非显式 -Force。
$existing = @($KeyPath, $CrtPath) | Where-Object { Test-Path -LiteralPath $_ }

if ($existing.Count -gt 0 -and -not $Force) {
    Write-Host ''
    Write-Host '❌ cert/ 下已存在证书文件，默认不覆盖：'
    $existing | ForEach-Object { Write-Host "   $_" }
    # 尽力读出现有证书信息，帮助判断它是自签名还是外部签发的正式证书
    if (Test-Path -LiteralPath $CrtPath) {
        $info = & $OpenSSL x509 -in $CrtPath -noout -subject -issuer -enddate 2>$null
        if ($info) { $info | ForEach-Object { Write-Host "   $_" } }
    }
    Write-Host ''
    Write-Host '   如果这张证书是 Let''s Encrypt / ACME 等外部渠道签发的，覆盖后'
    Write-Host '   https://<你的域名> 的 TLS 会失效，直到下一次续期重新部署为止。'
    Write-Host '   确认要用自签名证书覆盖，请显式加 -Force（旧证书会先备份）：'
    Write-Host '     npm run gen-cert -- -Force'
    Write-Host '     .\scripts\gen-cert.ps1 -Force'
    exit 1
}

if ($existing.Count -gt 0) {
    # -Force：先备份再覆盖，保证误操作可回滚（cert/ 整个目录已被 git 忽略）
    $BackupDir = Join-Path $CertDir ('backup/' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    foreach ($f in $existing) {
        Copy-Item -LiteralPath $f -Destination (Join-Path $BackupDir (Split-Path -Leaf $f)) -Force
    }
    Write-Host ">> 已备份原有证书到: $BackupDir"
}

& $OpenSSL req -x509 -newkey rsa:2048 -sha256 -nodes -days 3650 `
    -keyout $KeyPath -out $CrtPath `
    -subj '/CN=chat.local' `
    -addext "subjectAltName=$San" `
    -addext 'extendedKeyUsage=serverAuth'

Remove-Item Env:MSYS_NO_PATHCONV -ErrorAction SilentlyContinue
Remove-Item Env:MSYS2_ARG_CONV_EXCL -ErrorAction SilentlyContinue

if ($LASTEXITCODE -ne 0) {
    Write-Host "❌ openssl 执行失败 (code=$LASTEXITCODE)"
    exit 1
}

Write-Host ''
Write-Host '✅ 证书已生成:'
Write-Host "   $KeyPath"
Write-Host "   $CrtPath"
Write-Host '   重启服务后通过 https://<主机>:8887 访问；自签名证书首次访问需在浏览器选择「继续访问」。'
