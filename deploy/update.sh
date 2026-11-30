#!/usr/bin/env bash
# Runs every 2 minutes on the droplet (systemd timer smash-clips-update).
# Deploys when: there's a new commit on main, .env was edited, or the site isn't running.
# Does nothing until .env has its required values.
# See what it did:  journalctl -u smash-clips-update -n 50
set -euo pipefail

main() {
  cd /opt/smash-clips

  local missing
  missing=$(grep -oE '^(DOMAIN|SITE_PASSWORD|SECRET_KEY|S3_ENDPOINT|S3_BUCKET|S3_ACCESS_KEY|S3_SECRET_KEY)=\s*$' .env | cut -d= -f1 | tr '\n' ' ' || true)
  if [ -n "$missing" ]; then
    echo "Waiting for these to be filled in /opt/smash-clips/.env: $missing"
    return 0
  fi

  git fetch --quiet origin main
  local running
  running=$(docker compose ps --status running -q app 2>/dev/null || true)
  if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ] || [ -z "$running" ] || [ .env -nt .deployed ]; then
    git reset --hard --quiet origin/main
    docker compose up -d --build --remove-orphans
    docker image prune -f >/dev/null
    touch .deployed
    echo "Deployed $(git rev-parse --short HEAD)"
  fi
}

# Calling main on the last line makes bash read the whole script first, so the
# git reset above can safely replace this file while it runs.
main "$@"; exit
