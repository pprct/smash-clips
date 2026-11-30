#!/usr/bin/env bash
# One-time droplet setup (Ubuntu 24.04). The droplet's first-boot script runs this as root
# after cloning the repo to /opt/smash-clips. Safe to run again.
set -euo pipefail
cd /opt/smash-clips

# 2 GB swap: a safety net so a 1 GB droplet doesn't run out of memory while ffmpeg runs.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# Docker
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh

# .env: fill in what can be filled automatically. You add the password and storage keys.
if [ ! -f .env ]; then
  ip=$(curl -fs http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address)
  sed -e "s|^DOMAIN=.*|DOMAIN=${ip//./-}.sslip.io|" \
      -e "s|^SECRET_KEY=.*|SECRET_KEY=$(openssl rand -hex 32)|" \
      -e "s|^SITE_PASSWORD=.*|SITE_PASSWORD=|" \
      .env.example > .env
  chmod 600 .env
fi

# Auto-update: every 2 minutes, pull new commits from GitHub and rebuild if anything changed.
install -m 644 deploy/smash-clips-update.service deploy/smash-clips-update.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now smash-clips-update.timer

echo "Setup done. Fill in /opt/smash-clips/.env; the site starts within 2 minutes after that."
