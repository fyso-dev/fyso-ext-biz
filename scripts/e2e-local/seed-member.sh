#!/usr/bin/env bash
# seed-member.sh <project-dir>: a locally edited file the setup would replace, so the connect preview must warn, and a wiki
# page of the member's own that stays local until they share its one fact with their department (shared-context.spec.ts).
set -euo pipefail
cd "$1"
mkdir -p project/wiki
printf '# Welcome (local edit)\n\nmy own notes\n' > project/wiki/welcome.md
printf '# Los clientes nuevos prefieren WhatsApp\n\nLos clientes nuevos de Ventas responden más rápido por WhatsApp que por correo electrónico.\n' > project/wiki/ventas-notes.md
git add -A && git commit -q -m "member: local edit"
