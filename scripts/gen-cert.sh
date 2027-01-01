#!/usr/bin/env bash
# 生成自签名 HTTPS 证书（OpenSSL）
#
# 默认 SAN: localhost / 127.0.0.1 / ::1
# 可选追加 IP 或域名:
#   ./gen-cert.sh 192.168.1.100
#
# 证书输出到项目根目录 cert/ 下（key.pem、cert.pem），有效期 10 年。
# 自签名证书首次访问时浏览器会提示不安全，选择「继续访问」即可。
#
# ⚠️ 覆盖保护：cert/key.pem 或 cert/cert.pem 已存在时默认【拒绝】生成，
#    避免误把外部签发（如 Let's Encrypt / ACME 部署过来的）正式证书冲掉——
#    那会让 https://<你的域名> 的 TLS 一直失效到下一次续期重新部署为止。
#    确认要用自签名证书覆盖时加 --force，旧文件会先备份到 cert/backup/<时间戳>/：
#      ./gen-cert.sh --force
set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CERT_DIR="$SCRIPT_DIR/../cert"
mkdir -p "$CERT_DIR"

# Git Bash（MSYS2）默认会把以 / 开头的参数当路径转换：
#   - 对 -keyout / -out 是好事（/tmp/... 会转成 Windows 路径，openssl.exe 才认）
#   - 但对 -subj "/CN=chat.local" 是灾难（会变成 C:/Program Files/Git/CN=chat.local）
# 所以只把 /CN= 前缀排除在转换之外，其余照常转换。
# 真正的 Linux / macOS 上没有 MSYS，这个变量无副作用。
export MSYS2_ARG_CONV_EXCL='/CN='

# 解析 --force / -f，其余参数仍按 SAN 追加项处理
FORCE=0
ARGS=()
for a in "$@"; do
  case "$a" in
    --force|-f) FORCE=1 ;;
    *)          ARGS+=("$a") ;;
  esac
done

SAN="DNS:localhost,IP:127.0.0.1,IP:::1"

add_san() {
  ip="$1"
  [ -z "$ip" ] && return 0
  # 去重
  case ",$SAN," in
    *",$ip,"*) return 0 ;;
  esac
  case "$ip" in
    *:*)        SAN="$SAN,IP:$ip" ;;   # IPv6
    *.*.*.*)    SAN="$SAN,IP:$ip" ;;   # IPv4
    *)          SAN="$SAN,DNS:$ip" ;;  # 域名
  esac
}

# 可选：命令行追加（${ARGS[@]+...} 写法兼容空数组 + set -u）
for arg in ${ARGS[@]+"${ARGS[@]}"}; do
  add_san "$arg"
done

echo ">> SAN: $SAN"

# ---- 覆盖保护：cert/ 下已有证书时默认拒绝生成 ----
KEY="$CERT_DIR/key.pem"
CRT="$CERT_DIR/cert.pem"
EXISTING=()
if [ -f "$KEY" ]; then EXISTING+=("$KEY"); fi
if [ -f "$CRT" ]; then EXISTING+=("$CRT"); fi

if [ ${#EXISTING[@]} -gt 0 ] && [ "$FORCE" -eq 0 ]; then
  echo ""
  echo "❌ cert/ 下已存在证书文件，默认不覆盖："
  for f in "${EXISTING[@]}"; do echo "   $f"; done
  # 尽力读出现有证书信息，帮助判断它是自签名还是外部签发的正式证书
  if [ -f "$CRT" ]; then
    openssl x509 -in "$CRT" -noout -subject -issuer -enddate 2>/dev/null || true
  fi
  echo ""
  echo "   如果这张证书是 Let's Encrypt / ACME 等外部渠道签发的，覆盖后"
  echo "   https://<你的域名> 的 TLS 会失效，直到下一次续期重新部署为止。"
  echo "   确认要用自签名证书覆盖，请显式加 --force（旧证书会先备份）："
  echo "     ./gen-cert.sh --force"
  exit 1
fi

if [ ${#EXISTING[@]} -gt 0 ]; then
  # --force：先备份再覆盖，保证误操作可回滚（cert/ 整个目录已被 git 忽略）
  BACKUP="$CERT_DIR/backup/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$BACKUP"
  for f in "${EXISTING[@]}"; do cp -p "$f" "$BACKUP/"; done
  echo ">> 已备份原有证书到: $BACKUP"
fi

openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 3650 \
  -keyout "$CERT_DIR/key.pem" \
  -out "$CERT_DIR/cert.pem" \
  -subj "/CN=chat.local" \
  -addext "subjectAltName=$SAN" \
  -addext "extendedKeyUsage=serverAuth"

echo ""
echo "✅ 证书已生成:"
echo "   $CERT_DIR/key.pem"
echo "   $CERT_DIR/cert.pem"
echo "   重启服务后即可通过 https://<主机>:8887 访问。"
