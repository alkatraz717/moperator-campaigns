# Agent instructions

Read this before touching Salesforce from this repo.

## First, in a fresh sandbox

Dependencies aren't committed. Before the first `npm run sf` command in a new
run, install them:

```bash
npm install    # only needed once per sandbox; skip if node_modules/ exists
```

If `npm run sf -- whoami` fails with a missing-module error, that's all it is.

## How to talk to Salesforce

Do **not** write a new HTTP client, install `jsforce`, or read tokens out of `.env` yourself. Everything goes through the modules in `src/salesforce/`, which already handle OAuth refresh, 401 retry, SOQL escaping, and 200-record batching.

Prefer the CLI — it's the tested surface and prints machine-readable JSON on stdout:

| Task | Command |
| --- | --- |
| Verify auth | `npm run sf -- whoami` |
| Check config vs org schema | `npm run sf -- preflight` |
| Create a Campaign (idempotent) | `npm run sf -- create-campaign --name "<name>"` |
| Create from a Slack channel slug | `npm run sf -- campaign-from-channel --channel <slug>` |
| Look one up | `npm run sf -- get-campaign --campaign "<id or name>"` |
| Member roster | `npm run sf -- list-members --campaign "<id or name>"` |
| Member counts by status | `npm run sf -- member-stats --campaign "<id or name>"` |
| Add members (as Contacts) from CSV | `npm run sf -- add-members --campaign "<id or name>" --file <path>` |
| Ad-hoc read | `npm run sf -- soql "SELECT ..."` |

If you need something the CLI doesn't cover, import from `src/salesforce/` in a small script rather than hitting the REST API directly:

```ts
import { ensureCampaign } from "./src/salesforce/campaigns.js";
import { addCampaignMembers, formatSummary } from "./src/salesforce/campaign-members.js";
import { resolveAccount } from "./src/salesforce/accounts.js";
import { query, createRecord, soqlEscape } from "./src/salesforce/client.js";
```

## Hard rules

1. **Campaign members are Contacts. Never create a Lead.** `add-members` defaults to `--create-missing contact`, which matches or creates a Contact under a matched-or-created Account. Do not pass `--create-missing lead` unless a human explicitly asks for Leads in that specific request.
2. **Never create a duplicate Campaign.** Always go through `ensureCampaign` / `create-campaign`, which looks up by exact name first.
3. **Never modify an existing Campaign** unless the human explicitly asked for that specific change.
4. **Never delete** a Campaign, CampaignMember, Contact, Lead, or Account. There is no delete helper on purpose.
5. **Never overwrite fields on an existing Contact, Lead, or Account.** Matching is read-only; enrichment is a separate, explicit request.
6. **Don't hand-roll the Contact or Account creation.** `addCampaignMembers` already resolves Accounts, dedupes, batches, and reports. Creating Contacts yourself will skip the Account resolution and produce orphaned records.
7. **Never interpolate user input into SOQL by hand.** Use `soqlEscape()` / `soqlInList()`.
8. When a person's email is missing, **skip the row and report the count** — do not invent an email.
9. If you're unsure whether an operation writes, run it with `SF_DRY_RUN=1` first and show the human the projected summary.
10. Report failures with the Salesforce `errorCode` included. Don't retry a `REQUIRED_FIELD_MISSING` or `FIELD_CUSTOM_VALIDATION_EXCEPTION` — surface it.
11. If the summary reports `existingLeadsShadowed`, **surface those emails to the human**. A Contact was created for people who already existed as Leads, so someone may need to convert or merge them.

## Org conventions

Set these here so every automation agrees:

- Campaign naming: `campaignNameFromChannel()` in `src/salesforce/campaigns.ts` strips the `event-` prefix and title-cases the rest (`event-devconnect-2026` → `Devconnect 2026`). **Edit that function if your org has a different convention** (e.g. `FY27 - EthCC Brussels`).
- Default Campaign `Type` / `Status` / member `Status` come from `SF_CAMPAIGN_DEFAULT_*` in `.env`.
- People policy comes from `SF_CREATE_MISSING_AS=contact` and `SF_CREATE_MISSING_ACCOUNTS=1` in `.env`, so the automations need no flags. New Accounts are named from the CSV company column, or title-cased from the email domain; free-mail domains fall back to `SF_ACCOUNT_FALLBACK_NAME`.
- `Type` and `Status` are picklists. **If a create fails on a picklist or required-field error, run `npm run sf -- preflight`** — it lists the org's valid values and any required field the config doesn't populate. Fix the config; don't guess a second value.
- Blockaid's `Campaign.Type` has no plain `Event`. Use `Event - Industry` for conferences you attend, `Event - Blockaid` for events you host.
- `CampaignMember.Status` is defined **per campaign**. A newly created campaign only has the org defaults (`Sent`, `Responded`), so richer labels like `Met at Event` will fail on a fresh campaign until someone configures them.

---

# Slack automation configs

Both automations point at **this repo, `main` branch**, and inherit the Salesforce client + env secrets from it. Neither one conflicts with the original `sf-agent` automation, which is scoped to `#sf-bot`.

## Automation 1 — `event-campaign-create`

**Trigger.** Cursor's Slack trigger fires on *messages*, not on the `channel_created` event. Two ways to get "campaign exists as soon as the channel does":

- **Fully automatic:** build a native **Slack Workflow** with the trigger "When a channel is created" (optionally filtered to names starting `event-`) whose only step is posting `mop create campaign` into that new channel. The Cursor automation then fires on that message. Zero code, no polling.
- **Manual gate:** a human types `mop create campaign` in the channel.

Either way, configure the automation as:

| Field | Value |
| --- | --- |
| Trigger | Any message from anyone, in `#event-*` (or all channels) |
| Message must contain | `mop create campaign` |
| On completion | React with ✅ |
| Tools | Send to Slack (same channel), Read Public Slack Channels, Slack MCP |

**Instructions:**

```
Use this repo's Salesforce client to create a Salesforce Campaign for the Slack
channel that triggered you. Do not write your own HTTP calls or install an SDK.

1. Get the triggering channel's name from the trigger context (e.g. "event-devconnect-2026").
2. Run:  npm run sf -- campaign-from-channel --channel <channel-name>
   Parse the JSON on stdout: { created, campaign: { Id, Name }, url, derivedName }.
3. If created is false, reply in-thread:
      "↺ Campaign *<Name>* already exists — <url>"
   and stop. Do not modify it.
4. If created is true, reply in-thread:
      "✅ Created Campaign *<Name>* — <url>
       Next: drop the attendee/followups CSV here and react :campaign: on it,
       or reply `mop add members` on the message with the file."
5. If the command exits non-zero, reply in-thread with the error line and the
   Salesforce errorCode. Do not retry more than once.

Always reply as a threaded reply to the message that triggered you.
Never create a second Campaign with the same name.
```

## Automation 2 — `event-campaign-add-members`

| Field | Value |
| --- | --- |
| Trigger (preferred) | Reaction added — `:campaign:` on any message in `#event-*` |
| Trigger (fallback) | Message containing `mop add members`, as a thread reply |
| On completion | React with ✅ |
| Tools | Send to Slack (same channel), Read Public Slack Channels, Slack MCP (needed to fetch the file's private download URL) |

**Instructions:**

```
Use this repo's Salesforce client to add CampaignMembers from a CSV shared in Slack.
Members are added as CONTACTS — never create Leads. Do not write your own HTTP
calls, do not create Contacts or Accounts yourself, and do not install an SDK.

1. Locate the source file:
   - Reaction trigger: the message that was reacted to.
   - "mop add members" trigger: the parent message of the thread.
   The message must have exactly one .csv or .xlsx attachment, or a Google Sheets link.
   If there's none, or more than one, reply
     "No single CSV found — attach one file and react :campaign: on that message."
   and stop.

2. Get its contents to disk as /tmp/members.csv. Try in this order:
   a. Use your Slack tool/MCP to read the file directly.
   b. If a Slack bot token is available in the environment, fetch the private URL:
        curl -sL -H "Authorization: Bearer $SLACK_BOT_TOKEN" "<url_private_download>" -o /tmp/members.csv
   c. Google Sheets link: append /export?format=csv to the doc URL.
   For .xlsx, convert to CSV first.
   If none of these work, reply "I can't read that attachment — paste the rows
   in this thread or share a Google Sheets link with view access." and stop.
   Verify the download is a CSV and not an HTML login page before parsing.

3. Resolve the Campaign for the triggering channel:
     npm run sf -- get-campaign --campaign "<name derived from channel>"
   If found is false, reply
     "No Campaign for #<channel> yet — run `mop create campaign` in this channel first."
   and stop. Do not create it silently.

4. Dry run first:
     npm run sf -- add-members --campaign "<id>" --file /tmp/members.csv --dry-run
   If the projected membersAdded is 0 and alreadyMembers equals the row count,
   reply "Everyone in that file is already on *<Name>* — nothing to do." and stop.

5. Real run:
     npm run sf -- add-members --campaign "<id>" --file /tmp/members.csv
   The command already dedupes, matches existing Contacts, resolves or creates
   the Account, creates Contacts for unknown emails, and skips existing members.
   Do not pre-process the CSV and do not pass --create-missing.

6. Reply in-thread with the summary block printed on stderr, verbatim. It looks like:
     ✅ Added 42 to Campaign *EthCC Brussels 2026* — <url>
     • 18 matched existing contacts
     • 24 new contacts created
     • accounts: 9 matched, 7 created
     • 3 already on this campaign
     • 2 skipped (no email)

7. If there are personCreateFailures or memberAddFailures, include the first
   three with their Salesforce error codes so a human can fix the sheet.

8. If existingLeadsShadowed is greater than zero, add a line naming those people
   so someone can convert or merge the duplicate Lead records.

Always reply as a threaded reply. Never delete members. Never create Leads.
Never modify existing Contact, Lead, or Account fields.
```

## Getting the CSV to the agent

Slack attachments sit behind `files.slack.com` private URLs that require a token with `files:read`. Cursor's Slack app requests that scope, but agent access to attachments has been unreliable, so pick a path that works for your workspace:

| Option | Setup | Trade-off |
| --- | --- | --- |
| Cursor's Slack tool reads it | None — try it first | If it works, nothing else to do |
| Google Sheets link | Sheet shared "anyone with the link can view" | Agent appends `/export?format=csv`. No tokens, works today. |
| Narrow Slack bot token | Create a Slack app with only `files:read`, store the token as a Cursor secret | One extra credential to manage, but fully automatic |
| Commit the CSV | Human drops the file in a `data/` folder on a branch | Clunky, but zero auth and fully auditable |
| Paste the rows | Human pastes CSV text into the thread | Fine for 10 rows, not 400 |

Whichever you choose, the agent must confirm it downloaded a CSV and not an HTML sign-in page before parsing — a silent auth failure otherwise looks like an empty sheet.

## Setup checklist

- [ ] `.env` populated and `npm run sf -- whoami` succeeds from the agent's environment (Cursor secrets, not a committed file).
- [ ] `bash test/smoke.sh` passes.
- [ ] Slack `#event-*` wildcard is supported in the trigger UI; if not, either add channels individually, funnel through one `#events` channel, or leave the channel scope open and rely on the `mop …` phrase gate.
- [ ] `:campaign:` emoji exists in the workspace (otherwise use the `mop add members` fallback).
- [ ] `campaignNameFromChannel()` matches your org's naming convention.
- [ ] Campaign `Type` / `Status` and CampaignMember `Status` defaults in `.env` are real picklist values in your org.
- [ ] Contact creation isn't blocked by required custom fields or validation rules — test with one row, or add the defaults via `PersonInput.extraFields`.
- [ ] You're happy with Accounts being auto-created. If not, set `SF_CREATE_MISSING_ACCOUNTS=0` and unmatched people will get a Contact with no Account.
- [ ] First run done in a throwaway `#event-test` channel with `SF_DRY_RUN=1`.
