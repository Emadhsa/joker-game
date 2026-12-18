#!/usr/bin/env bash
# Sets up (or updates) the game "مين الجوكر؟" on this server at https://game.oliplanner.com
# Safe to run again: it only touches its own files.
set -uo pipefail
DOMAIN="game.oliplanner.com"
REPO="https://github.com/Emadhsa/joker-game"
APP_DIR="/opt/joker-game"
SERVICE="joker-game"

say()  { echo -e "\n\033[1;33m>> $*\033[0m"; }
ok()   { echo -e "\033[1;32m   ✓ $*\033[0m"; }
fail() { echo -e "\n\033[1;31mSTOPPED: $*\033[0m"; echo "Your other websites were not changed. Take a screenshot of this screen and send it to Claude."; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "This needs to run as root. Type: sudo -i   then paste the line again."
export DEBIAN_FRONTEND=noninteractive

say "Step 1 of 5: checking Node.js"
NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NV=$(node -v | sed 's/^v//; s/\..*//'); [ "${NV:-0}" -ge 18 ] && NODE_OK=1
fi
if [ "$NODE_OK" = 0 ]; then
  apt-get update -y >/dev/null && apt-get install -y nodejs npm >/dev/null || fail "Could not install Node.js."
fi
command -v git >/dev/null 2>&1 || apt-get install -y git >/dev/null || fail "Could not install git."
ok "Node.js $(node -v)"

say "Step 2 of 5: downloading the game"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch --depth 1 origin main && git -C "$APP_DIR" reset --hard origin/main >/dev/null || fail "Could not download the latest game files."
else
  git clone --depth 1 "$REPO" "$APP_DIR" || fail "Could not download the game. Is the joker-game project on GitHub set to Public?"
fi
cd "$APP_DIR" && npm install --omit=dev --no-audit --no-fund >/dev/null || fail "Could not install the game's parts (npm)."
ok "Game files are in $APP_DIR"

say "Step 3 of 5: starting the game"
PORT=""
[ -f "/etc/systemd/system/$SERVICE.service" ] && PORT=$(grep -o 'PORT=[0-9]*' "/etc/systemd/system/$SERVICE.service" | head -1 | cut -d= -f2)
if [ -z "$PORT" ]; then
  PORT=3077
  while ss -ltnH "( sport = :$PORT )" | grep -q .; do PORT=$((PORT+1)); done
fi
id joker >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin joker
cat > "/etc/systemd/system/$SERVICE.service" <<UNIT
[Unit]
Description=Joker party game (مين الجوكر؟)
After=network.target

[Service]
Environment=PORT=$PORT
Environment=PUBLIC_URL=https://$DOMAIN
WorkingDirectory=$APP_DIR
ExecStart=$(command -v node) server.js
Restart=always
User=joker

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
systemctl restart "$SERVICE"
sleep 2
curl -fsS "http://127.0.0.1:$PORT/" >/dev/null || fail "The game did not start. Details: $(journalctl -u $SERVICE -n 5 --no-pager 2>/dev/null)"
ok "Game is running inside the server (port $PORT)"

say "Step 4 of 5: connecting $DOMAIN"
WEB=$(ss -ltnpH '( sport = :80 or sport = :443 )' 2>/dev/null | grep -o 'users:(("[^"]*' | sed 's/users:(("//' | sort -u | head -1)
[ -z "$WEB" ] && WEB="none"
echo "   Websites on this server are served by: $WEB"

wait_dns() {
  MYIPS=" $(hostname -I) "
  for i in $(seq 1 30); do
    IP=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}')
    if [ -n "$IP" ] && [[ "$MYIPS" == *" $IP "* ]]; then ok "$DOMAIN points to this server"; return 0; fi
    echo "   Waiting for $DOMAIN to point here ($i/30)…"; sleep 10
  done
  return 1
}

nginx_https() {
  command -v certbot >/dev/null 2>&1 || apt-get install -y certbot python3-certbot-nginx >/dev/null || return 1
  dpkg -s python3-certbot-nginx >/dev/null 2>&1 || apt-get install -y python3-certbot-nginx >/dev/null || return 1
  wait_dns || return 1
  if [ -n "$(ls -A /etc/letsencrypt/accounts 2>/dev/null)" ]; then
    certbot --nginx -d "$DOMAIN" --redirect --non-interactive --keep-until-expiring
  else
    echo
    echo "   Let's Encrypt is the free service that gives your site the padlock (https)."
    echo "   It will now ask you for an email address and ask you to agree to its terms."
    echo "   Those answers are yours to give; type them and press Enter."
    certbot --nginx -d "$DOMAIN" --redirect
  fi
}

case "$WEB" in
  nginx|none)
    if [ "$WEB" = none ]; then apt-get install -y nginx >/dev/null || fail "Could not install nginx."; fi
    if [ -d /etc/nginx/sites-enabled ]; then CONF=/etc/nginx/sites-available/$SERVICE.conf; LINK=/etc/nginx/sites-enabled/$SERVICE.conf; else CONF=/etc/nginx/conf.d/$SERVICE.conf; LINK=""; fi
    if ! grep -qs "ssl_certificate" "$CONF"; then
      cat > "$CONF" <<NGX
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
    }
}
NGX
      [ -n "$LINK" ] && ln -sf "$CONF" "$LINK"
    fi
    if ! nginx -t >/dev/null 2>&1; then rm -f "$CONF" ${LINK:+"$LINK"}; fail "nginx did not accept the new settings, so I removed them again."; fi
    systemctl reload nginx || systemctl start nginx
    ok "Address connected"
    say "Step 5 of 5: adding the padlock (https)"
    if nginx_https; then ok "https is on"; else echo -e "\033[1;31m   The padlock could not be added yet. The game still works at http://$DOMAIN — send Claude a screenshot.\033[0m"; fi
    ;;
  caddy)
    CF=/etc/caddy/Caddyfile
    [ -f "$CF" ] || fail "Caddy is running but I could not find its settings file."
    if ! grep -q "$DOMAIN" "$CF"; then
      cp "$CF" "$CF.before-joker-game"
      printf '\n%s {\n\treverse_proxy 127.0.0.1:%s {\n\t\tflush_interval -1\n\t}\n}\n' "$DOMAIN" "$PORT" >> "$CF"
      if ! caddy validate --config "$CF" --adapter caddyfile >/dev/null 2>&1; then cp "$CF.before-joker-game" "$CF"; fail "Caddy did not accept the new settings, so I put the old ones back."; fi
    fi
    systemctl reload caddy || fail "Could not reload Caddy."
    ok "Address connected"
    say "Step 5 of 5: the padlock (https)"
    wait_dns && ok "Caddy adds https by itself within a minute"
    ;;
  docker-proxy)
    echo "   Websites here go through Docker, so the game joins that instead."
    exec bash "$APP_DIR/connect.sh"
    ;;
  *)
    fail "Websites on this server are run by '$WEB', which this setup doesn't handle yet. The game itself is running; Claude needs to connect it differently."
    ;;
esac

echo
echo -e "\033[1;32m=====================================================\033[0m"
echo -e "\033[1;32m  Done! Open https://$DOMAIN on your phone 🃏\033[0m"
echo -e "\033[1;32m=====================================================\033[0m"
