#!/usr/bin/env bash
# Frameworks that run Bash checks; newer ones run doctor.cjs directly.
set -euo pipefail
exec node extensions/biz/doctor.cjs
