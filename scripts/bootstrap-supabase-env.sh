#!/usr/bin/env bash
#
# Creates the Supabase project for PaalStack Finance and wires its keys into
# the Vercel project's Production and Preview environments.
#
# Needs one thing from you: a Supabase personal access token.
#   https://supabase.com/dashboard/account/tokens
#
# Usage:
#   SUPABASE_ACCESS_TOKEN=sbp_xxx ./scripts/bootstrap-supabase-env.sh
#
# Optional overrides:
#   SUPABASE_ORG_ID      default: the only org on the account
#   SUPABASE_REGION      default: ap-south-1 (Mumbai, matches the India-first UX)
#   SUPABASE_DB_PASSWORD default: generated
#   SUPABASE_PROJECT_ID  default: paalstack-finance
#
# Safe to re-run: it reuses an existing project with the same name and only
# adds Vercel vars that are not already set.

set -euo pipefail

PROJECT_NAME="${SUPABASE_PROJECT_ID:-paalstack-finance}"
REGION="${SUPABASE_REGION:-ap-south-1}"
VERCEL_PROJECT="paalstack-finance"
VERCEL_PROJECT_ID="prj_6xMtXmOKXxcpbe4VJTm6mLtow0De"
VERCEL_SCOPE="paalstack"

: "${SUPABASE_ACCESS_TOKEN:?Set SUPABASE_ACCESS_TOKEN (create one at https://supabase.com/dashboard/account/tokens)}"

API="https://api.supabase.com/v1"
auth=(-H "Authorization: Bearer ${SUPABASE_ACCESS_TOKEN}" -H "Content-Type: application/json")

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

command -v jq >/dev/null || die "jq is required (sudo apt install jq)"
command -v npx >/dev/null || die "npx is required"

# ── Verify the token before doing anything ───────────────────────────────────
say "Checking the access token"
if ! curl -sS -o /dev/null -w '%{http_code}' "${auth[@]}" "$API/projects" | grep -qx '200'; then
  die "Supabase rejected the token (not a 200 from /v1/projects). Create a fresh one at https://supabase.com/dashboard/account/tokens"
fi
echo "  token OK"

# ── Resolve the org ──────────────────────────────────────────────────────────
ORG_ID="${SUPABASE_ORG_ID:-}"
if [ -z "$ORG_ID" ]; then
  ORG_ID=$(curl -sS "${auth[@]}" "$API/organizations" | jq -r 'if length == 1 then .[0].id else empty end')
  [ -n "$ORG_ID" ] || die "More than one organization on this account. Re-run with SUPABASE_ORG_ID=<id>. Options: $(curl -sS "${auth[@]}" "$API/organizations" | jq -r '.[] | "\(.id) \(.name)"' | paste -sd', ' -)"
fi
echo "  org: $ORG_ID"

# ── Reuse an existing project, or create one ─────────────────────────────────
say "Looking for an existing '$PROJECT_NAME' project"
REF=$(curl -sS "${auth[@]}" "$API/projects" \
  | jq -r --arg n "$PROJECT_NAME" '.[] | select(.name == $n) | .id' | head -1)

if [ -n "$REF" ]; then
  echo "  reusing project ref $REF"
else
  DB_PASSWORD="${SUPABASE_DB_PASSWORD:-$(openssl rand -base64 24 | tr -d '/+=' | head -c 28)}"
  say "Creating project '$PROJECT_NAME' in $REGION (this takes 1-3 minutes)"
  REF=$(curl -sS -X POST "${auth[@]}" "$API/projects" -d "$(jq -nc \
      --arg name "$PROJECT_NAME" \
      --arg org "$ORG_ID" \
      --arg region "$REGION" \
      --arg pass "$DB_PASSWORD" \
      '{name:$name, organization_id:$org, region:$region, db_pass:$pass, plan:"free"}')" \
    | jq -r '.id // empty')

  [ -n "$REF" ] || die "Project creation failed. Response: $(curl -sS -X POST "${auth[@]}" "$API/projects" -d '{}' | head -c 400)"
  echo "  created project ref $REF"
fi

# ── Wait for the project to become healthy ───────────────────────────────────
say "Waiting for the project to come up"
for i in $(seq 1 60); do
  STATUS=$(curl -sS "${auth[@]}" "$API/projects/$REF" | jq -r '.status // "UNKNOWN"')
  if [ "$STATUS" = "ACTIVE_HEALTHY" ]; then
    echo "  status: $STATUS"
    break
  fi
  [ "$i" -eq 60 ] && die "Project $REF did not reach ACTIVE_HEALTHY (last status: $STATUS)"
  printf '  %s, retrying (%ss)\n' "$STATUS" "$((i * 5))"
  sleep 5
done

# ── Read the API keys ────────────────────────────────────────────────────────
say "Reading API keys"
KEYS=$(curl -sS "${auth[@]}" "$API/projects/$REF/api-keys?reveal=true")
PUBLISHABLE=$(echo "$KEYS" | jq -r '[.[] | select(.type == "publishable" or .name == "anon")] | .[0].api_key // empty')
SECRET=$(echo "$KEYS" | jq -r '[.[] | select(.type == "secret" or .name == "service_role")] | .[0].api_key // empty')

[ -n "$PUBLISHABLE" ] || die "No publishable/anon key returned. Open the project dashboard and copy the keys manually."
[ -n "$SECRET" ] || die "No secret/service_role key returned. Open the project dashboard and copy the keys manually."
echo "  publishable: ${PUBLISHABLE:0:14}…"
echo "  secret:      ${SECRET:0:14}…"

SUPABASE_URL="https://${REF}.supabase.co"
# Transaction pooler (port 6543) is what the deployed app needs; the session
# pooler (5432) is only for drizzle-kit migrations.
POOLER_HOST="aws-0-${REGION}.pooler.supabase.com"
DATABASE_URL="postgresql://postgres.${REF}:${DB_PASSWORD:-REDACTED}@${POOLER_HOST}:6543/postgres"

# ── Push into Vercel ─────────────────────────────────────────────────────────
say "Wiring the Vercel project ($VERCEL_PROJECT)"
cd "$(dirname "$0")/.."

EXISTING=$(npx --yes vercel@latest env ls --environment production \
  --project "$VERCEL_PROJECT_ID" --scope "$VERCEL_SCOPE" 2>/dev/null || true)

add_var() {
  local name="$1" value="$2"
  if printf '%s' "$EXISTING" | grep -qE "^[[:space:]]*${name}[[:space:]]"; then
    echo "  $name already set, leaving it"
    return 0
  fi
  printf '%s' "$value" | npx --yes vercel@latest env add "$name" production --yes \
    --project "$VERCEL_PROJECT_ID" --scope "$VERCEL_SCOPE" >/dev/null 2>&1 \
    || die "Failed to add $name to Production"
  printf '%s' "$value" | npx --yes vercel@latest env add "$name" preview --yes \
    --project "$VERCEL_PROJECT_ID" --scope "$VERCEL_SCOPE" >/dev/null 2>&1 \
    || die "Failed to add $name to Preview"
  echo "  added $name (production + preview)"
}

add_var NEXT_PUBLIC_SUPABASE_URL "$SUPABASE_URL"
add_var NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY "$PUBLISHABLE"
add_var SUPABASE_SECRET_KEY "$SECRET"

if printf '%s' "$EXISTING" | grep -qE '^[[:space:]]*DATABASE_URL[[:space:]]'; then
  echo "  DATABASE_URL already set, leaving it"
else
  if [ -n "${DB_PASSWORD:-}" ]; then
    add_var DATABASE_URL "$DATABASE_URL"
  else
    cat <<EOF

  DATABASE_URL not added: this run reused an existing project, so the database
  password is not on this machine. Copy it from
  https://supabase.com/dashboard/project/${REF}/settings/database and run:

    printf '%s' 'postgresql://postgres.${REF}:<password>@${POOLER_HOST}:6543/postgres' \\
      | npx vercel env add DATABASE_URL production --yes
    printf '%s' 'postgresql://postgres.${REF}:<password>@${POOLER_HOST}:6543/postgres' \\
      | npx vercel env add DATABASE_URL preview --yes

EOF
  fi
fi

# ── Summary ──────────────────────────────────────────────────────────────────
cat <<EOF

────────────────────────────────────────────────────────────────
Supabase project:  $REF
API URL:           $SUPABASE_URL
Dashboard:         https://supabase.com/dashboard/project/$REF

Next, apply the migrations (CI does not run them):

  DATABASE_URL='postgresql://postgres.${REF}:<password>@${POOLER_HOST}:5432/postgres' \\
    pnpm db:migrate

Port 5432 (session pooler) for drizzle-kit, 6543 (transaction pooler) for the
deployed app. Then redeploy:

  npx vercel --prod

────────────────────────────────────────────────────────────────
EOF
