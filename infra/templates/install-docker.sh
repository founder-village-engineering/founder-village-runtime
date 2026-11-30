#!/bin/bash
set -euo pipefail
. /etc/os-release
[[ $ID == ubuntu && $(id -u) == 0 ]]
FV_ARCH=$(dpkg --print-architecture)
export DEBIAN_FRONTEND=noninteractive
install -m 0755 -d /etc/apt/keyrings
key=$(mktemp)
trap 'rm -f -- "$key"' EXIT
curl --fail --silent --show-error --proto '=https' https://download.docker.com/linux/ubuntu/gpg -o "$key"
# Require the exact primary key before adding it to a scoped apt keyring.
fingerprint=$(gpg --show-keys --with-colons "$key" | awk -F: '$1=="pub"{primary=1;next} primary&&$1=="fpr"{print $10;primary=0}')
[[ $fingerprint == 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 ]]
install -m 0644 "$key" /etc/apt/keyrings/docker.asc
printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' "$FV_ARCH" "$VERSION_CODENAME" >/etc/apt/sources.list.d/docker.list
chmod 0644 /etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
