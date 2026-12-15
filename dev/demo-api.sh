#!/usr/bin/env bash
# DEMO ONLY — starts the API for the recorded demo tour on the phone. Never reads solvexo-api/.env.
#
#   DEMO_DB_NAME=<expected database name> dev/demo-api.sh start      (also: stop | status)
#
# * Settings come from an env file you create OUTSIDE the chat: solvexo-api/.env.demo (git-ignored) or DEMO_ENV_FILE=/path/to/file.
#   Node loads it with --env-file, and the API runs from an EMPTY working directory, so Nest's ConfigModule cannot find any `.env`.
# * GUARD: the database name is read from MONGO_URI (only the name is ever printed — never the URI, host or credentials) and must equal
#   DEMO_DB_NAME, otherwise nothing starts. A database called "edudeen" is always refused.
# * Background side effects are switched off with the flags below. They are exported BEFORE node starts, and node's --env-file never
#   overrides an already-set variable, so .env.demo cannot turn them back on.
# * Nothing is echoed with `set -x`; secrets never reach this script's output.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(dirname "$DIR")"
RUN="$DIR/.run"; LOGS="$DIR/.logs"; mkdir -p "$RUN/cwd" "$LOGS"
ENV_FILE="${DEMO_ENV_FILE:-$ROOT/.env.demo}"
PORT_DEMO="${DEMO_API_PORT:-3002}"
PIDF="$RUN/demo-api.pid"; MARK="$RUN/demo-api.json"

alive() { [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null; }

case "${1:-start}" in
  stop)
    if alive; then pid="$(cat "$PIDF")"; ps -p "$pid" -o command= | grep -q "dist/main" && kill "$pid" && echo "demo API stopped (pid $pid)" || echo "pid $pid is not the demo API; left alone"; fi
    rm -f "$PIDF" "$MARK"; exit 0 ;;
  status)
    if alive; then echo "demo API running, pid $(cat "$PIDF"), $(cat "$MARK" 2>/dev/null)"; else echo "demo API not running"; fi; exit 0 ;;
  start) ;;
  *) echo "usage: $0 start|stop|status"; exit 1 ;;
esac

: "${DEMO_DB_NAME:?set DEMO_DB_NAME to the database name the demo API must use}"
[ -f "$ENV_FILE" ] || { echo "No env file at $ENV_FILE. Create it yourself (see docs/DEMO_TOUR.md → .env.demo); I never read solvexo-api/.env."; exit 2; }
[ -f "$ROOT/dist/main.js" ] || { echo "dist/main.js missing — run: npm run build"; exit 2; }
alive && { echo "demo API already running (pid $(cat "$PIDF"))"; exit 0; }

# ── database-name guard (prints the NAME only) ───────────────────────────────────────────────────────────────────────────
DB_NAME="$(node --env-file="$ENV_FILE" -e 'const m=/^mongodb(\+srv)?:\/\/[^/]+\/([^?]*)/.exec(process.env.MONGO_URI||"");process.stdout.write(m?decodeURIComponent(m[2]):"")' 2>/dev/null || true)"
[ -n "$DB_NAME" ] || { echo "REFUSING: the env file has no MONGO_URI with a database name."; exit 3; }
if [ "$(printf %s "$DB_NAME" | tr '[:upper:]' '[:lower:]')" = "edudeen" ]; then echo "REFUSING: database 'edudeen' belongs to another product."; exit 3; fi
[ "$DB_NAME" = "$DEMO_DB_NAME" ] || { echo "REFUSING: the API is configured for database '$DB_NAME' but DEMO_DB_NAME is '$DEMO_DB_NAME'."; exit 3; }
echo "database: $DB_NAME (matches DEMO_DB_NAME)"

# ── side effects OFF (exported first, so the env file cannot override them) ───────────────────────────────────────────────
export NODE_ENV=development                 # required for the dev-only hooks below; never production
export PORT="$PORT_DEMO"
export DEV_OTP_LOG=true                     # transactional mail → JSON file, no SMTP (EmailService)
export DEV_MAIL_LOG_FILE="$LOGS/demo-mail.log"
export PAYMENTS_POLLER_ENABLED=false        # the 3-second payments poller
export CATALOG_MIGRATION=off                # boot-time catalog backfill / SKU rename
export MEMORY_MONITOR=off
export MESSAGING_CAMPAIGNS_ENABLED=false    # WhatsApp / messaging campaigns
export KYB_RETENTION_JOB_ENABLED=false      # KYB document purge
export PLATFORM_LEDGER_ENABLED=false        # platform tax ledger shadow copy
export PAYMENT_PROVIDER=manual              # subscription billing = no-op stub (never real Stripe)
export PAYMENTS_PROVIDER_POS=mock           # Raast on the mock provider
export STRIPE_SECRET_KEY= STRIPE_WEBHOOK_SECRET= STRIPE_WEBHOOK_SECRET_TEST=
export SLACK_ALERTS_WEBHOOK_URL= PLATFORM_ALERTS_EMAIL=
export POS_FISCAL_SWEEP_CRON='0 0 30 2 *'   # a date that never exists = never fires (cron-expression "flags")
export POS_AUDIT_SEAL_CRON='0 0 30 2 *'
export KYB_RETENTION_CRON='0 0 30 2 *'
export DEV_DISABLE_THROTTLE=true

(cd "$RUN/cwd" && nohup node --env-file="$ENV_FILE" "$ROOT/dist/main.js" </dev/null >"$LOGS/demo-api.log" 2>&1 & echo $! >"$PIDF")
printf '{"db":"%s","port":%s}\n' "$DB_NAME" "$PORT_DEMO" >"$MARK"   # the tour script reads this marker (the name only)
for i in $(seq 1 120); do curl -fs "http://127.0.0.1:$PORT_DEMO/health/live" >/dev/null 2>&1 && break; sleep 1; done
curl -fs "http://127.0.0.1:$PORT_DEMO/health/live" >/dev/null || { echo "API did not become healthy — see $LOGS/demo-api.log"; "$0" stop; exit 1; }
echo "demo API up on 0.0.0.0:$PORT_DEMO (pid $(cat "$PIDF")), log: $LOGS/demo-api.log"
