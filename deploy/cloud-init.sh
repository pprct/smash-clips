#!/bin/bash
# First-boot script given to the droplet when it's created (DigitalOcean "user data").
set -euxo pipefail
# No password logins over SSH (use the DigitalOcean web console, or add an SSH key later).
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' > /etc/ssh/sshd_config.d/00-no-passwords.conf
systemctl reload ssh || true
git clone https://github.com/pprct/smash-clips /opt/smash-clips
bash /opt/smash-clips/deploy/install.sh
