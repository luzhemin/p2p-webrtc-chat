# 用 OpenSSL 生成自签名 HTTPS 证书（含 localhost 与本机局域网 IP）
#
# 用法:
#   .\scripts\gen-cert.ps1                  # 自动探测本机局域网 IP
#   .\scripts\gen-cert.ps1 192.168.1.100    # 追加指定 IP
#   .\scripts\gen-cert.ps1 chat.example.com # 追加指定域名
#
# 证书输出到项目根目录 cert/（key.pem、cert.pem），有效期 10 年。
# 自签名证书首次访问时浏览器会提示不安全，选择「继续访问」即可。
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

# ---- 组装 SAN（subjectAltName） ----
$San = 'DNS:localhost,IP:127.0.0.1'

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

# 命令行追加
foreach ($arg in $args) { Add-San $arg }

# 自动探测本机局域网 IPv4（私有网段，尽力而为）
try {
    $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)' } |
        Select-Object -ExpandProperty IPAddress -Unique
    foreach ($ip in $ips) { Add-San $ip }
} catch { }

Write-Host ">> OpenSSL: $OpenSSL"
Write-Host ">> SAN: $San"

$KeyPath = "$CertDir/key.pem"
$CrtPath = "$CertDir/cert.pem"

# 防止 Git 自带的 MSYS openssl 把 "/CN=..." 参数误转换为 Windows 路径
$env:MSYS_NO_PATHCONV = '1'
$env:MSYS2_ARG_CONV_EXCL = '*'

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
