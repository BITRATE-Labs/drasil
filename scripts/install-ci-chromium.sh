#!/usr/bin/env bash
set -euo pipefail

# MCP and smoke use Desktop Chrome without a channel. A headed or channel
# project would need a different binary and a matching launch check.
# Keep pixel comparisons in the workspace and visual suites for their fonts.
probe() (
  cd apps/web
  # Bound shutdown as well as launch so a stuck probe can reach the fallback.
  timeout -k 5s 60s node --input-type=module -e '
    import { chromium } from "@playwright/test";
    const browser = await chromium.launch();
    await browser.close();
  '
)

install=(npm exec --workspace apps/web -- playwright install --only-shell)
case "$1" in
  mcp|smoke)
    if "${install[@]}" chromium && probe; then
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
"${install[@]}" --with-deps chromium
if [[ "$1" == mcp || "$1" == smoke ]]; then
  probe
fi
