#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Expõe o servidor Sarau (Acervo) na tailnet com `tailscale serve` (Modo Easy).
# Idempotente: reaplicar o mesmo mapeamento não muda nada. Imprime cada comando antes de rodar.
#
#   scripts/tailscale-serve.sh            # aplica hub 8560, worker 8561, admin 8562
#   scripts/tailscale-serve.sh --dry-run  # só mostra o que faria
#   scripts/tailscale-serve.sh --hub-only # expõe só o hub (8560)
#   scripts/tailscale-serve.sh --off      # remove os três mapeamentos
#
# Portas locais/públicas vêm do registro da suite (docs/ports-and-routes.md) e podem ser
# sobrescritas por env: SARAU_PORT_HUB/WORKER/ADMIN e SARAU_PUBLIC_PORT_HUB/WORKER/ADMIN.
# O nome HTTPS (MagicDNS) é lido de `tailscale status --json`; nada de `*.ts.net` fixo.
set -euo pipefail

DRY_RUN=0
OFF=0
HUB_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --off) OFF=1 ;;
    --hub-only) HUB_ONLY=1 ;;
    -h|--help) sed -n '3,15p' "$0"; exit 0 ;;
    *) echo "argumento desconhecido: $arg" >&2; exit 2 ;;
  esac
done

TAILSCALE_BIN="${TAILSCALE_BIN:-tailscale}"
LOCAL_HUB="${SARAU_PORT_HUB:-4560}"
LOCAL_WORKER="${SARAU_PORT_WORKER:-4561}"
LOCAL_ADMIN="${SARAU_PORT_ADMIN:-4562}"
PUBLIC_HUB="${SARAU_PUBLIC_PORT_HUB:-8560}"
PUBLIC_WORKER="${SARAU_PUBLIC_PORT_WORKER:-8561}"
PUBLIC_ADMIN="${SARAU_PUBLIC_PORT_ADMIN:-8562}"

run() {
  printf '+ %s\n' "$*"
  if [[ "$DRY_RUN" -eq 0 ]]; then
    "$@"
  fi
}

if ! command -v "$TAILSCALE_BIN" >/dev/null 2>&1; then
  echo "tailscale não encontrado (defina TAILSCALE_BIN). Modo Full Self-Hosted: use o Caddyfile de deploy/." >&2
  exit 1
fi

pairs=("$PUBLIC_HUB:$LOCAL_HUB")
if [[ "$HUB_ONLY" -eq 0 ]]; then
  pairs+=("$PUBLIC_WORKER:$LOCAL_WORKER" "$PUBLIC_ADMIN:$LOCAL_ADMIN")
fi

for pair in "${pairs[@]}"; do
  public="${pair%%:*}"
  local_port="${pair##*:}"
  if [[ "$OFF" -eq 1 ]]; then
    run "$TAILSCALE_BIN" serve --https="$public" off
  else
    run "$TAILSCALE_BIN" serve --bg --https="$public" "http://127.0.0.1:$local_port"
  fi
done

if [[ "$OFF" -eq 0 ]]; then
  dns="$("$TAILSCALE_BIN" status --json 2>/dev/null | sed -n 's/.*"DNSName": *"\([^"]*\)".*/\1/p' | head -n1)"
  dns="${dns%.}"
  if [[ -n "$dns" ]]; then
    echo "Sarau Hub:   https://$dns:$PUBLIC_HUB/.well-known/suite-service.json"
    echo "Pareamento:  defina SARAU_PUBLIC_URLS=https://$dns:$PUBLIC_HUB (ou deixe o servidor detectar)"
  fi
  echo "Estado atual: $TAILSCALE_BIN serve status"
fi
