#!/usr/bin/env bash
set -euo pipefail

probe() (
  cd apps/web
  node --input-type=module -e '
    import { chromium } from "@playwright/test";
    const browser = await chromium.launch({ timeout: 15000 });
    await browser.close();
  '
)

install=(npm exec --workspace apps/web -- playwright install --only-shell chromium)
case "$1" in
  mcp|smoke)
    if "${install[@]}" && probe; then
      exit 0
    fi
    echo "::warning::Chromium setup failed. Retrying with Playwright system dependencies." >&2
    ;;
  workspace|visual) ;; # Screenshot comparisons need the full font set.
  *) echo "Unknown browser job: $1" >&2; exit 2 ;;
esac

# Regional mirror downloads can stall before Chromium installation.
if [ -f /etc/apt/apt-mirrors.txt ]; then
  sudo sed -i -E \
    's#https?://(azure|[[:alnum:]-]+\.ec2)\.archive\.ubuntu\.com/ubuntu([/[:space:]]|$)#https://archive.ubuntu.com/ubuntu\2#g' \
    /etc/apt/apt-mirrors.txt
fi
"${install[@]}" --with-deps
probe
