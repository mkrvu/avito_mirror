#!/usr/bin/env bash
# Установка (и повторная установка) Avito Hub на Ubuntu/Debian.
# Запуск из папки проекта на сервере:  sudo bash deploy/install.sh avito.1-2-3-4.sslip.io
# Аргумент — адрес, по которому будет открываться сервис (свой домен или имя на sslip.io).
# Другие сайты на сервере не трогаются: для nginx/Caddy добавляется отдельный сайт только для этого адреса.
set -euo pipefail

DOMAIN="${1:-}"
APP_DIR="/opt/avito-hub"
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"

[ "$(id -u)" -eq 0 ] || { echo "Запустите через sudo"; exit 1; }

port_busy() { ss -ltnH "sport = :$1" | grep -q .; }
set_env() { # set_env KEY VALUE — заменить или добавить строку в .env
  if grep -qE "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}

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
  tar -C "$SRC_DIR" --exclude=node_modules --exclude=data --exclude=.env --exclude=.git -cf - . | tar -C "$APP_DIR" -xf -
fi
cd "$APP_DIR"
npm ci --omit=dev 2>/dev/null || npm install --omit=dev
mkdir -p data

# 3. .env — создаётся один раз; при повторном запуске обновляются только адрес и порт
systemctl stop avito-hub 2>/dev/null || true
if [ ! -f .env ]; then
  PASS="$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 16)"
  cat > .env <<EOF
PORT=3000
APP_PASSWORD=$PASS
SESSION_SECRET=$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')
DATA_DIR=data
EOF
  echo ">>> Пароль для входа: $PASS  (хранится в $APP_DIR/.env)"
fi
# Порт: если занят другим сервисом — берём следующий свободный
PORT="$(grep -E '^PORT=' .env | cut -d= -f2)"; PORT="${PORT:-3000}"
while port_busy "$PORT"; do PORT=$((PORT+1)); done
set_env PORT "$PORT"
[ -n "$DOMAIN" ] && set_env PUBLIC_URL "https://$DOMAIN"
chown -R avitohub:avitohub "$APP_DIR"
chmod 600 .env
echo ">>> Avito Hub слушает порт $PORT"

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
systemctl enable avito-hub >/dev/null
systemctl restart avito-hub

# 5. Публичный адрес с https
NGINX_SITE='server {
  listen 80;
  server_name __DOMAIN__;
  client_max_body_size 20m;
  location / {
    proxy_pass http://127.0.0.1:__PORT__;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 1h;
  }
}'

if [ -n "$DOMAIN" ]; then
  if systemctl is-active --quiet nginx; then
    echo ">>> Найден nginx — добавляю отдельный сайт $DOMAIN"
    echo "$NGINX_SITE" | sed "s|__DOMAIN__|$DOMAIN|; s|__PORT__|$PORT|" > /etc/nginx/sites-available/avito-hub
    ln -sf /etc/nginx/sites-available/avito-hub /etc/nginx/sites-enabled/avito-hub
    nginx -t && systemctl reload nginx
    command -v certbot >/dev/null || apt-get install -y certbot python3-certbot-nginx
    certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect \
      || echo ">>> Сертификат получить не удалось — пока доступно по http://$DOMAIN"
  elif systemctl is-active --quiet caddy || ! { port_busy 80 || port_busy 443; }; then
    echo ">>> Использую Caddy — добавляю сайт $DOMAIN"
    if ! command -v caddy >/dev/null; then
      apt-get install -y debian-keyring debian-archive-keyring apt-transport-https gnupg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
      apt-get update -y && apt-get install -y caddy
    fi
    # убираем наш прежний блок (если адрес или порт менялись) и пишем заново
    if [ -f /etc/caddy/Caddyfile ]; then
      sed -i '/^# avito-hub begin$/,/^# avito-hub end$/d' /etc/caddy/Caddyfile
    fi
    printf '\n# avito-hub begin\n%s {\n  reverse_proxy 127.0.0.1:%s\n}\n# avito-hub end\n' "$DOMAIN" "$PORT" >> /etc/caddy/Caddyfile
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null && (systemctl reload caddy || systemctl restart caddy)
  else
    echo ">>> Порты 80/443 заняты, но это не nginx и не Caddy:"
    ss -ltnpH 'sport = :80' 'sport = :443' || true
    echo ">>> Сам сервис работает на порту $PORT. Пришлите вывод выше — подскажу, как подключить адрес."
  fi
fi

sleep 2
systemctl --no-pager --lines=5 status avito-hub || true
echo ">>> Готово: ${DOMAIN:+https://$DOMAIN}${DOMAIN:-http://$(hostname -I | awk '{print $1}'):$PORT}"
