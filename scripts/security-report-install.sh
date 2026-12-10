#!/bin/bash
# Install the daily security report (systemd timer, 10:00 Asia/Riyadh).
#   bash scripts/security-report-install.sh you@example.com
# Read-only report; see scripts/security-report.ts. Re-running is safe.
set -euo pipefail
TO="${1:-}"
[ -n "$TO" ] || { echo "usage: $0 <email>"; exit 1; }
APP="$(cd "$(dirname "$0")/.." && pwd)"
NODE_DIR="$(dirname "$(command -v node)")"

printf '{"to":"%s"}\n' "$TO" > /root/thawab-security.json
chmod 600 /root/thawab-security.json
mkdir -p /var/lib/thawab-security && chmod 700 /var/lib/thawab-security

cat > /etc/systemd/system/thawab-security-report.service <<UNIT
[Unit]
Description=Thawab daily security report (read-only)
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$APP
Environment=PATH=$NODE_DIR:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=PM2_HOME=/root/.pm2
ExecStart=$APP/node_modules/.bin/tsx scripts/security-report.ts
Nice=10
UNIT

cat > /etc/systemd/system/thawab-security-report.timer <<UNIT
[Unit]
Description=Run the Thawab security report daily at 10:00 Riyadh time

[Timer]
OnCalendar=*-*-* 10:00:00 Asia/Riyadh
Persistent=true

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now thawab-security-report.timer >/dev/null
echo "SMTP configured for the report: $(cd "$APP" && node -e 'try{const a=require("./ecosystem.config.cjs").apps.find(x=>x.name==="thawab")||{};const e={...a.env,...process.env};console.log(e.SMTP_HOST&&e.SMTP_USER&&e.SMTP_PASS?"yes":"NO")}catch(x){console.log("NO (ecosystem not readable)")}')"
echo "next run: $(systemctl list-timers thawab-security-report.timer --no-pager | sed -n 2p)"
