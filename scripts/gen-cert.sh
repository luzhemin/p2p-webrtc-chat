#!/usr/bin/env bash
# 生成自签名 HTTPS 证书（OpenSSL）
#
# 默认 SAN: localhost / 127.0.0.1 / ::1
# 可选追加 IP 或域名:
#   ./gen-cert.sh 192.168.1.100
#
# 证书输出到项目根目录 cert/ 下（key.pem、cert.pem），有效期 10 年。
# 自签名证书首次访问时浏览器会提示不安全，选择「继续访问」即可。
set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CERT_DIR="$SCRIPT_DIR/../cert"
mkdir -p "$CERT_DIR"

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

# 可选：命令行追加
for arg in "$@"; do
  add_san "$arg"
done

echo ">> SAN: $SAN"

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
