#!/usr/bin/env bash
# Frameworks that run Bash hooks; newer ones run connect.cjs directly.
set -euo pipefail
exec node extensions/biz/connect.cjs
