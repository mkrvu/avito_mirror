#!/usr/bin/env bash
# Установка Avito Hub на Ubuntu/Debian-сервер.
# Запуск из папки проекта на сервере:  sudo bash deploy/install.sh hub.example.ru
# Аргумент — домен (A-запись уже должна смотреть на сервер). Без домена сервис будет на http://IP:3000.
set -euo pipefail

DOMAIN="${1:-}"
APP_DIR="/opt/avito-hub"
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"

[ "$(id -u)" -eq 0 ] || { echo "Запустите через sudo"; exit 1; }

# 1. Node.js 22
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  apt-get update -y && apt-get install -y curl ca-certificates
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
apt-get install -y build-essential python3 >/dev/null 2>&1 || true   # на случай сборки better-sqlite3

# 2. Код и зависимости
id avitohub >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin avitohub
mkdir -p "$APP_DIR"
if [ "$SRC_DIR" != "$APP_DIR" ]; then
  tar -C "$SRC_DIR" --exclude=node_modules --exclude=data --exclude=.env -cf - . | tar -C "$APP_DIR" -xf -
fi
cd "$APP_DIR"
npm ci --omit=dev 2>/dev/null || npm install --omit=dev
mkdir -p data

# 3. .env (создаётся один раз, пароль генерируется)
if [ ! -f .env ]; then
  PASS="$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 16)"
  cat > .env <<EOF
PORT=3000
APP_PASSWORD=$PASS
SESSION_SECRET=$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')
PUBLIC_URL=${DOMAIN:+https://$DOMAIN}
DATA_DIR=data
EOF
  echo ">>> Пароль для входа: $PASS  (хранится в $APP_DIR/.env)"
fi
chown -R avitohub:avitohub "$APP_DIR"
chmod 600 .env

# 4. systemd
cat > /etc/systemd/system/avito-hub.service <<EOF
[Unit]
Description=Avito Hub
After=network.target

[Service]
User=avitohub
WorkingDirectory=$APP_DIR
ExecStart=$(command -v node) src/server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now avito-hub
systemctl restart avito-hub

# 5. HTTPS через Caddy (если указан домен и порт 80/443 не занят другим веб-сервером)
if [ -n "$DOMAIN" ]; then
  if ss -ltn | grep -qE ':(80|443) ' && ! systemctl is-active --quiet caddy; then
    echo ">>> Порты 80/443 заняты (nginx?). Добавьте проксирование $DOMAIN -> 127.0.0.1:3000 в существующий веб-сервер."
  else
    if ! command -v caddy >/dev/null; then
      apt-get install -y debian-keyring debian-archive-keyring apt-transport-https gnupg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
      apt-get update -y && apt-get install -y caddy
    fi
    grep -q "^$DOMAIN " /etc/caddy/Caddyfile 2>/dev/null || printf '\n%s {\n  reverse_proxy 127.0.0.1:3000\n}\n' "$DOMAIN" >> /etc/caddy/Caddyfile
    systemctl reload caddy || systemctl restart caddy
  fi
fi

sleep 2
systemctl --no-pager --lines=5 status avito-hub || true
echo ">>> Готово: ${DOMAIN:+https://$DOMAIN}${DOMAIN:-http://$(hostname -I | awk '{print $1}'):3000}"
