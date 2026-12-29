#!/bin/sh
set -eu
cd "$(dirname "$0")"
ip=${1:-}
port=${2:-8443}
if [ "$(id -u)" != 0 ] || ! printf '%s\n' "$ip" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'; then
    echo '用法：sudo sh install.sh 公网IPv4 [端口]' >&2
    exit 1
fi
case "$ip" in *[!0-9.]*) exit 1;; esac
case "$port" in ''|0*|*[!0-9]*) exit 1;; esac
[ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || exit 1
for cmd in ss openssl systemctl curl; do command -v "$cmd" >/dev/null; done
test -f link-relay && test -f magpie-link-relay.service || exit 1
service=/etc/systemd/system/magpie-link-relay.service
for f in /opt/magpie-link /etc/magpie-link /etc/magpie-link.env "$service" "$service.d"; do
    if [ -e "$f" ] || [ -L "$f" ]; then echo "已有配置，停止安装 $f" >&2; exit 1; fi
done
if systemctl cat magpie-link-relay >/dev/null 2>&1; then exit 1; fi
listeners=$(ss -Hlt "sport = :$port")
if [ -n "$listeners" ]; then echo '端口已占用' >&2; exit 1; fi
umask 077
tmp=$(mktemp -d)
trap 'rm -f "$tmp/relay.key" "$tmp/relay.pem"; rmdir "$tmp"' EXIT
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 730 -subj /CN=Magpie-Link -addext "subjectAltName=IP:$ip" -addext basicConstraints=critical,CA:FALSE -addext keyUsage=digitalSignature -addext extendedKeyUsage=serverAuth -keyout "$tmp/relay.key" -out "$tmp/relay.pem"
token=$(openssl rand -hex 32)
mkdir /etc/magpie-link
install -m 0600 "$tmp/relay.pem" "$tmp/relay.key" /etc/magpie-link/
printf 'LINK_RELAY_TOKEN=%s\nLINK_LISTEN=0.0.0.0:%s\nLINK_TLS=1\n' "$token" "$port" > /etc/magpie-link.env
install -d -m 0755 /opt/magpie-link
install -m 0755 link-relay /opt/magpie-link/link-relay
install -m 0644 magpie-link-relay.service "$service"
printf '\n[Service]\nLoadCredential=relay.pem:/etc/magpie-link/relay.pem\nLoadCredential=relay.key:/etc/magpie-link/relay.key\n' >> "$service"
systemctl daemon-reload
systemctl enable --now magpie-link-relay
curl -fsS --retry 3 --retry-connrefused --max-time 5 --noproxy '*' --connect-to "$ip:$port:127.0.0.1:$port" --cacert /etc/magpie-link/relay.pem "https://$ip:$port/healthz"
set -a
. /etc/magpie-link.env
echo '中继连接码（仅限共享端，请妥善保管）'
/opt/magpie-link/link-relay code
