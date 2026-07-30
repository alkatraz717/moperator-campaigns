# sf-campaign-agent

A minimal Salesforce toolkit for **creating Campaigns and adding CampaignMembers as Contacts**, built to be driven by a Cursor / Claude background agent the same way `sf-agent` is — the agent runs code *in this repo*, and this repo owns the Salesforce client and the secrets.

No SDK, no server, no framework. Salesforce REST API over `fetch`, refresh-token OAuth, one CLI.

```
src/
  salesforce/
    auth.ts               refresh-token OAuth, in-memory access token cache
    client.ts             sfRequest + query/create/update + sObject Collections
    campaigns.ts          findCampaignByName, createCampaign, ensureCampaign (idempotent)
    accounts.ts           Account match-by-name / match-by-domain / create, cached per run
    campaign-members.ts   listCampaignMembers, findContactsByEmail, addCampaignMembers
  lib/csv.ts              dependency-free CSV read/write with fuzzy headers
  cli.ts                  every operation as a command
test/
  mock-salesforce.mjs     in-memory fake org
  smoke.sh                full end-to-end test, no real Salesforce needed
```

---

## What you do NOT need

This repo is **not** a Slack bot and **not** a hosted app. Cursor is the runtime: it provides the model, the Slack connection, and the sandbox. So there is no:

| Not needed | Why |
| --- | --- |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / AI gateway key | Cursor supplies the model. You pick it in the automation config. |
| `SLACK_BOT_TOKEN` / `SLACK_BOT_USER_ID` | Cursor's own Slack app posts the replies. You never authenticate to Slack. |
| `SLACK_SIGNING_SECRET` / `SLACK_CLIENT_ID` / `SLACK_CLIENT_SECRET` | No webhook endpoint of your own to verify, and no admin pages to gate. |
| Redis / Upstash | No approval queue or session state to persist. |
| `NEXT_PUBLIC_APP_URL`, Vercel, any hosting | Nothing is deployed. Cursor clones this repo into a sandbox per run. |
| The Salesforce CLI (`sf`/`sfdx`) | This talks to the REST API directly. No CLI to install or keep authenticated in the sandbox. |

**With the client credentials flow, the entire required config is three vars:** `SALESFORCE_CLIENT_ID`, `SALESFORCE_CLIENT_SECRET`, `SALESFORCE_INSTANCE_URL`. Set them as secrets in the Cursor automation, not in a committed file.

> **One caveat.** Slack file attachments live behind private URLs that need a token with `files:read`. Cursor's Slack app does request that scope, but agent access to attachments has been inconsistent in practice. Test it early; if the agent can't read the CSV, see [`AGENTS.md`](./AGENTS.md#getting-the-csv-to-the-agent) for the fallbacks.

## Setup

### 1. Install

```bash
npm install
cp .env.example .env
```

### 2. Create a Connected App in Salesforce

Setup → App Manager → **New Connected App** → Enable OAuth Settings. Copy the **Consumer Key** → `SALESFORCE_CLIENT_ID` and **Consumer Secret** → `SALESFORCE_CLIENT_SECRET`, and set `SALESFORCE_INSTANCE_URL` to your My Domain host (Setup → My Domain).

### 3. Pick an auth flow

Both are server-to-server and refresh themselves. Access tokens are minted on demand and re-minted automatically when a call returns 401.

**A. Client credentials — recommended for an automation.** Your two secrets are the whole config.

On the Connected App:

| Setting | Value |
| --- | --- |
| OAuth Scopes | `Manage user data via APIs (api)` |
| Enable Client Credentials Flow | ✅ ticked |
| Run As user | an integration user with access to Campaign, CampaignMember, Contact, Account |

Nothing to paste, nothing to rotate. Every record shows the Run As user as `CreatedBy`, which is usually what you want for a bot. This is the default when no refresh token is present.

> The token request must go to your My Domain host, not `login.salesforce.com` — that's why `SALESFORCE_INSTANCE_URL` is required here. An `invalid_client` error almost always means the flow isn't ticked or no Run As user is set.

**B. Refresh token — acts as a specific human.** Add `Perform requests at any time (refresh_token, offline_access)` to the scopes and set the callback URL to `http://localhost:1717/callback`, then:

```bash
npm run sf -- login
```

Approve in the browser and paste the printed `SALESFORCE_REFRESH_TOKEN` into `.env`. Records show that person as `CreatedBy`. Sandbox? `SALESFORCE_LOGIN_URL=https://test.salesforce.com`.

> Already have an access token from elsewhere? Set `SALESFORCE_ACCESS_TOKEN` and it's used until it expires, then whichever flow you configured takes over.

### 4. Verify

```bash
npm run sf -- whoami      # auth works, and shows which flow was used
npm run sf -- preflight   # your .env vs the org's real schema
```

`preflight` is the one to run before letting the automation loose. It describes Campaign, Account, Contact, and CampaignMember and checks that every picklist value in your `.env` actually exists, and that every field the org requires on insert is one this tool populates. It exits non-zero on errors, so you can gate a deploy on it.

```
✗ [Campaign] SF_CAMPAIGN_DEFAULT_TYPE="Event" is NOT a valid Campaign.Type.
             Valid values: Event - Industry | Event - Blockaid | Webinar | …
✗ [Account]  Status__c ("Status", picklist) is REQUIRED on insert but never supplied.
             Add it to SF_ACCOUNT_EXTRA_FIELDS, e.g. '{"Status__c":"New"}'
```

### 5. Org-specific required fields

Orgs bolt required custom fields onto standard objects. Rather than hard-coding them, pass them as JSON:

```bash
SF_ACCOUNT_EXTRA_FIELDS={"Status__c":"New"}
SF_CONTACT_EXTRA_FIELDS={"Latest_source__c":"Conference"}
```

These merge into every Account/Contact this tool creates. `preflight` validates both the field names and their picklist values.

---

## Commands

```bash
# Idempotent Campaign create — returns the existing one if the name is taken
npm run sf -- create-campaign --name "EthCC Brussels 2026" --type Conference --status "In Progress"

# Derive the name from a Slack channel slug, then create
npm run sf -- campaign-from-channel --channel event-devconnect-2026
#   → Campaign "Devconnect 2026"

# Custom fields
npm run sf -- create-campaign --name "Q3 Webinar" --extra '{"Slack_Channel__c":"event-q3-webinar"}'

# Read
npm run sf -- get-campaign  --campaign "EthCC Brussels 2026"
npm run sf -- member-stats  --campaign "EthCC Brussels 2026"
npm run sf -- list-members  --campaign "EthCC Brussels 2026" --csv members.csv
npm run sf -- list-members  --campaign 701XXXXXXXXXXXXXXX --status Responded --type Lead

# Add members from a CSV (any reasonable header spelling works)
npm run sf -- add-members --campaign "EthCC Brussels 2026" --file people.csv --dry-run
npm run sf -- add-members --campaign "EthCC Brussels 2026" --file people.csv

# Or straight from a list of emails
npm run sf -- add-members --campaign "EthCC Brussels 2026" --emails a@x.com,b@y.com

# Read-only SOQL escape hatch
npm run sf -- soql "SELECT Id, Name, NumberOfContacts FROM Campaign ORDER BY CreatedDate DESC LIMIT 10"
```

Every command prints **JSON on stdout** and human-readable notes on **stderr**, so an agent can pipe stdout into a parser and paste stderr into Slack.

### CSV columns for `add-members`

`Email` is the only required column. Headers are matched case- and punctuation-insensitively, so `First Name`, `first_name`, and `FirstName` are all the same thing.

| Concept | Accepted headers | Used for |
| --- | --- | --- |
| Email | `Email`, `Email Address`, `Work Email`, `E-mail` | matching, and the Account domain fallback |
| Name | `First Name` / `Last Name`, `Given Name` / `Surname` | new Contact's name |
| Company | `Company`, `Account`, `Organization`, `Employer` | **Account matching** — include it if you can |
| Title | `Title`, `Job Title`, `Role`, `Position` | new Contact's title |
| Other | `Phone`, `Lead Source`, `Status` | Contact fields / per-row member status |

---

## What `add-members` actually does

**Campaign members are Contacts. This tool does not create Leads.**

For each row, in order:

1. `Email` → existing **Contact**? Attach `ContactId`. Nothing is written to that Contact.
2. Else **resolve an Account**:
   - exact `Account.Name` match on the CSV's company column, else
   - `Account.Website` contains the email domain, else
   - **create the Account** — named from the company column, or title-cased from the email domain (`new-protocol.io` → `New Protocol`). Free-mail domains (gmail, proton, …) are ignored for naming and fall back to `SF_ACCOUNT_FALLBACK_NAME`.
3. **Create the Contact** under that Account. `LastName` falls back to a split of a single-column full name, then the email local-part.
4. Skip anyone already on the Campaign.
5. Insert `CampaignMember` rows with `ContactId` via sObject Collections, 200 at a time, `allOrNone: false` — one bad row can't kill a 500-row import.

### Existing Leads

If someone is already in Salesforce as a **Lead**, a Contact is created for them anyway (that's the configured behaviour) and they're flagged in the summary so you can dedupe or convert later:

```
• ⚠️ 1 also exist as leads (contact created anyway — may need dedupe): bob@beta.io
```

The full list is in the JSON as `existingLeadEmails`.

### Guarantees, by design

- **Every member is Contact-type.** No `LeadId` members are ever created in the default mode.
- **Idempotent.** Re-running the same CSV adds nothing.
- **Never deletes** a CampaignMember.
- **Never overwrites** fields on an existing Contact, Lead, or Account.
- **Never creates a duplicate Campaign** — `ensureCampaign` looks up by exact name first.
- **Account cache** — one lookup per distinct company/domain per run, not one per row.

### Overrides

| Flag / env | Effect |
| --- | --- |
| `--create-missing contact` | **Default.** Create Contacts for unknown emails. |
| `--create-missing lead` | Legacy mode: attach existing Leads and create new Leads instead. |
| `--create-missing none` | Create nobody. Only attach emails that already exist as Contacts; the rest are reported. |
| `--no-create-accounts` | Match Accounts only. Unmatched people get a Contact with a blank `AccountId`. |
| `SF_CREATE_MISSING_AS` | Sets the default for the flag above, so the Slack automation needs no flags. |
| `SF_ACCOUNT_FALLBACK_NAME` | Account name when there's no company *and* no usable domain. |
| `SF_ACCOUNT_DEFAULT_TYPE` | Stamped on every Account this tool creates (e.g. `Prospect`). |

---

## Safety

`SF_DRY_RUN=1` turns every write into a logged no-op. Reads still hit the real org, so summaries are accurate.

```bash
SF_DRY_RUN=1 npm run sf -- add-members --campaign "EthCC Brussels 2026" --file people.csv
```

Scope the Connected App to only Campaign, CampaignMember, Contact, and Lead. If your org uses IP allowlisting (Setup → Network Access), add the egress IP of wherever the agent runs.

---

## Tests

```bash
bash test/smoke.sh
```

Spins up `test/mock-salesforce.mjs` — an in-memory fake org — and runs the whole flow: create, idempotent re-create, dry run, real add, idempotent re-add, roster read, stale-token refresh, and a check that `SF_DRY_RUN=1` writes nothing. No Salesforce credentials required.

```bash
npm run typecheck
```

---

## Wiring it to Slack

See [`AGENTS.md`](./AGENTS.md) — it's written for the Cursor background agent and contains the two automation configs (create-campaign on new channel, add-members from a CSV reaction).
