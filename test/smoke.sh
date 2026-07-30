#!/usr/bin/env bash
# End-to-end smoke test against the in-memory mock org. No real Salesforce.
#   bash test/smoke.sh
set -euo pipefail

cd "$(dirname "$0")/.."
PORT=${PORT:-3717}

node test/mock-salesforce.mjs "$PORT" &
MOCK_PID=$!
trap 'kill $MOCK_PID 2>/dev/null || true' EXIT
sleep 0.7

export SALESFORCE_INSTANCE_URL="http://localhost:$PORT"
export SALESFORCE_ACCESS_TOKEN="mock-token"
export SALESFORCE_API_VERSION="v62.0"
unset SALESFORCE_REFRESH_TOKEN SALESFORCE_CLIENT_ID SALESFORCE_CLIENT_SECRET || true

run() { echo; echo "── $* ──"; npx tsx src/cli.ts "$@"; }
debug() { curl -s -H "Authorization: Bearer mock-token" "http://localhost:$PORT/__debug"; }
assert() {
  if [ "$2" = "$3" ]; then echo "  ✓ $1 = $2"; else
    echo "  ✗ $1: expected $3, got $2"; exit 1; fi
}

CAMPAIGN="EthCC Brussels 2026"

run whoami
run create-campaign --name "$CAMPAIGN" --type Conference --status "In Progress"
run create-campaign --name "$CAMPAIGN"                     # must report created:false
run campaign-from-channel --channel event-devconnect-2026

LEADS_BEFORE=$(debug | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).counts.Lead))')

run add-members --campaign "$CAMPAIGN" --file test/people.sample.csv --dry-run

echo
echo "── dry run must not have written anything ──"
assert "leads" "$(debug | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).counts.Lead))')" "$LEADS_BEFORE"
assert "contacts" "$(debug | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).counts.Contact))')" "1"

run add-members --campaign "$CAMPAIGN" --file test/people.sample.csv
run add-members --campaign "$CAMPAIGN" --file test/people.sample.csv   # must be all "already"

echo
echo "── contact-only guarantees ──"
# 5 valid unique emails: alice (existing contact) + bob, carol, erin, frank (new contacts)
assert "contacts total" "$(debug | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).counts.Contact))')" "5"
assert "leads unchanged" "$(debug | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).counts.Lead))')" "$LEADS_BEFORE"

MEMBERS_JSON=$(npx tsx src/cli.ts list-members --campaign "$CAMPAIGN" 2>/dev/null)
LEAD_MEMBERS=$(printf '%s' "$MEMBERS_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).members.filter(m=>m.Type!=="Contact").length))')
assert "non-contact members" "$LEAD_MEMBERS" "0"

CONTACT_MEMBERS=$(printf '%s' "$MEMBERS_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).count))')
assert "members on campaign" "$CONTACT_MEMBERS" "5"

echo
echo "── account resolution ──"
debug | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const db=JSON.parse(s);
  const byId=Object.fromEntries(db.Account.map(a=>[a.Id,a.Name]));
  for (const c of db.Contact) console.log(`  ${(c.Email??"(seeded)").padEnd(26)} → ${byId[c.AccountId] ?? "(no account)"}`);
  console.log(`  accounts now: ${db.Account.map(a=>a.Name).join(", ")}`);
})'

run member-stats --campaign "$CAMPAIGN"
run get-campaign --campaign "$CAMPAIGN"

echo
echo "── legacy lead mode still works when explicitly asked ──"
npx tsx src/cli.ts create-campaign --name "Legacy Lead Test" >/dev/null
npx tsx src/cli.ts add-members --campaign "Legacy Lead Test" \
  --emails legacy@legacy-co.io --create-missing lead >/dev/null
assert "leads after legacy run" "$(debug | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).counts.Lead))')" "$((LEADS_BEFORE + 1))"

echo
echo "── preflight must CATCH a bad picklist and a missing required field ──"
if SF_CAMPAIGN_DEFAULT_TYPE="Event" SF_ACCOUNT_EXTRA_FIELDS="" \
     npx tsx src/cli.ts preflight >/dev/null 2>/tmp/pre-bad.log; then
  echo "  ✗ preflight passed when it should have failed"; exit 1
else
  grep -q 'NOT a valid Campaign.Type' /tmp/pre-bad.log \
    && echo "  ✓ caught SF_CAMPAIGN_DEFAULT_TYPE=Event" \
    || { echo "  ✗ did not catch the bad campaign type"; cat /tmp/pre-bad.log; exit 1; }
  grep -q 'Status__c.*REQUIRED on insert' /tmp/pre-bad.log \
    && echo "  ✓ caught unpopulated required Account.Status__c" \
    || { echo "  ✗ did not catch required Status__c"; cat /tmp/pre-bad.log; exit 1; }
fi

echo
echo "── preflight must PASS with the corrected config ──"
SF_CAMPAIGN_DEFAULT_TYPE="Event - Industry" \
SF_CAMPAIGN_DEFAULT_STATUS="In Progress" \
SF_ACCOUNT_DEFAULT_TYPE="Prospect" \
SF_ACCOUNT_EXTRA_FIELDS='{"Status__c":"New"}' \
  npx tsx src/cli.ts preflight >/dev/null 2>/tmp/pre-good.log \
  && echo "  ✓ clean preflight" \
  || { echo "  ✗ corrected config still fails"; cat /tmp/pre-good.log; exit 1; }

echo
echo "── SF_ACCOUNT_EXTRA_FIELDS must land on created Accounts ──"
npx tsx src/cli.ts create-campaign --name "Extra Fields Test" >/dev/null 2>&1
SF_ACCOUNT_EXTRA_FIELDS='{"Status__c":"New"}' \
  npx tsx src/cli.ts add-members --campaign "Extra Fields Test" \
  --emails someone@brand-new-co.io >/dev/null 2>&1
debug | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const a=JSON.parse(s).Account.find(x=>x.Name==="Brand New Co");
  if (a && a.Status__c === "New") console.log("  ✓ Status__c=New written to new Account");
  else { console.log("  ✗ Status__c missing:", JSON.stringify(a)); process.exit(1); }
})'

echo
echo "── client credentials flow: id + secret only, no tokens ──"
(
  unset SALESFORCE_ACCESS_TOKEN
  SALESFORCE_CLIENT_ID="mock-client" \
  SALESFORCE_CLIENT_SECRET="mock-secret" \
  npx tsx src/cli.ts whoami | grep -q '"authFlow": "client_credentials"' \
    && echo "  ✓ authenticated with no refresh token" \
    || { echo "  ✗ client credentials flow failed"; exit 1; }
)

echo
echo "── stale access token must self-heal via refresh ──"
SALESFORCE_ACCESS_TOKEN="expired-token" \
SALESFORCE_REFRESH_TOKEN="mock-refresh-token" \
SALESFORCE_CLIENT_ID="mock-client" \
SALESFORCE_CLIENT_SECRET="mock-secret" \
SALESFORCE_LOGIN_URL="http://localhost:$PORT" \
  npx tsx src/cli.ts whoami >/dev/null && echo "  ✓ refreshed and retried"

echo
echo "── SF_DRY_RUN=1 must not create anything ──"
SF_DRY_RUN=1 npx tsx src/cli.ts create-campaign --name "Should Not Exist" >/dev/null
npx tsx src/cli.ts get-campaign --campaign "Should Not Exist" 2>/dev/null | grep -q '"found": false' \
  && echo "  ✓ confirmed: nothing was written" \
  || { echo "  ✗ dry run leaked a write"; exit 1; }

echo
echo "✓ smoke test passed"
