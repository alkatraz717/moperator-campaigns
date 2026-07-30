#!/usr/bin/env tsx
/**
 * CLI surface. Every command prints JSON to stdout (so an agent can parse it)
 * and human-readable notes to stderr.
 *
 *   npm run sf -- whoami
 *   npm run sf -- login
 *   npm run sf -- create-campaign --name "EthCC Brussels 2026" --type Conference
 *   npm run sf -- campaign-from-channel --channel event-devconnect-2026
 *   npm run sf -- get-campaign --campaign "EthCC Brussels 2026"
 *   npm run sf -- list-members --campaign 701XXXXXXXXXXXXXXX --csv out.csv
 *   npm run sf -- member-stats --campaign "EthCC Brussels 2026"
 *   npm run sf -- add-members --campaign "EthCC Brussels 2026" --file people.csv --dry-run
 *   npm run sf -- soql "SELECT Id, Name FROM Campaign LIMIT 5"
 */

import "dotenv/config";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";

import {
  authFlow,
  authorizeUrl,
  exchangeCodeForTokens,
  redirectUri,
} from "./salesforce/auth.js";
import { identity, query } from "./salesforce/client.js";
import {
  campaignNameFromChannel,
  campaignLink,
  ensureCampaign,
  resolveCampaign,
  searchCampaigns,
  type CampaignInput,
} from "./salesforce/campaigns.js";
import {
  addCampaignMembers,
  formatSummary,
  listCampaignMembers,
  memberCountsByStatus,
  type CreateMissingAs,
  type PersonInput,
} from "./salesforce/campaign-members.js";
import { runPreflight } from "./salesforce/preflight.js";
import { parseCsvRecords, pick, toCsv } from "./lib/csv.js";

// ─── arg parsing ──────────────────────────────────────────────────────────────

interface Args {
  _: string[];
  [flag: string]: string | boolean | string[];
}

function parseArgs(argv: string[]): Args {
  const args: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function str(args: Args, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" ? v : undefined;
}

function flag(args: Args, key: string): boolean {
  return args[key] === true || args[key] === "true";
}

function out(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function note(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

function dryRunPrefix(): string {
  return process.env.SF_DRY_RUN === "1" || process.env.SF_DRY_RUN === "true"
    ? "🧪 [dry run] "
    : "";
}

function fail(msg: string): never {
  process.stderr.write(`✗ ${msg}\n`);
  process.exit(1);
}

// ─── commands ─────────────────────────────────────────────────────────────────

async function cmdWhoami(): Promise<void> {
  const flow = authFlow();
  const me = await identity();
  note(
    `Connected as ${me.name} <${me.preferred_username}> (org ${me.organization_id}) via ${flow}`,
  );
  out({ ...me, authFlow: flow });
}

/**
 * One-time interactive OAuth: opens a tiny local server, prints the authorize
 * URL, catches the ?code=, and prints the refresh token to paste into .env.
 */
async function cmdLogin(): Promise<void> {
  const uri = new URL(redirectUri());
  const port = Number(uri.port || 1717);

  note(`\n1. Open this URL in a browser and approve:\n\n${authorizeUrl()}\n`);
  note(`2. Waiting for the redirect on ${redirectUri()} ...\n`);

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost:${port}`);
      const received = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(
        received
          ? "Got it. You can close this tab and return to the terminal."
          : `OAuth error: ${error ?? "no code in callback"}`,
      );
      server.close();
      if (received) resolve(received);
      else reject(new Error(error ?? "no code in callback"));
    });
    server.listen(port);
    setTimeout(() => {
      server.close();
      reject(new Error("timed out waiting for the OAuth redirect (5 min)"));
    }, 300_000);
  });

  const tokens = await exchangeCodeForTokens(code);
  note("\n✓ Success. Put these in your .env:\n");
  note(`SALESFORCE_REFRESH_TOKEN=${tokens.refreshToken}`);
  note(`SALESFORCE_INSTANCE_URL=${tokens.instanceUrl}\n`);
  out({ instanceUrl: tokens.instanceUrl, refreshTokenAcquired: true });
}

function campaignInputFromArgs(args: Args, name: string): CampaignInput {
  const extraRaw = str(args, "extra");
  let extraFields: Record<string, unknown> | undefined;
  if (extraRaw) {
    try {
      extraFields = JSON.parse(extraRaw) as Record<string, unknown>;
    } catch {
      fail(`--extra must be valid JSON, got: ${extraRaw}`);
    }
  }
  return {
    name,
    type: str(args, "type"),
    status: str(args, "status"),
    startDate: str(args, "start"),
    endDate: str(args, "end"),
    description: str(args, "description"),
    parentId: str(args, "parent"),
    extraFields,
  };
}

async function cmdCreateCampaign(args: Args): Promise<void> {
  const name = str(args, "name") ?? args._[0];
  if (!name) fail("--name is required");

  const result = await ensureCampaign(campaignInputFromArgs(args, name));
  note(
    result.created
      ? `${dryRunPrefix()}✓ Created Campaign "${result.campaign.Name}" — ${result.url}`
      : `↺ Campaign "${result.campaign.Name}" already exists — ${result.url}`,
  );
  out(result);
}

async function cmdCampaignFromChannel(args: Args): Promise<void> {
  const channel = str(args, "channel");
  if (!channel) fail("--channel is required (e.g. --channel event-devconnect)");

  const name =
    str(args, "name") ??
    campaignNameFromChannel(channel, {
      stripPrefix: str(args, "strip-prefix") ?? "event-",
      titleCase: !flag(args, "no-title-case"),
    });

  const input = campaignInputFromArgs(args, name);
  // Stamp the source channel so the link back to Slack survives.
  input.description =
    input.description ?? `Created from Slack channel #${channel}`;

  const result = await ensureCampaign(input);
  note(
    result.created
      ? `${dryRunPrefix()}✓ Created Campaign "${result.campaign.Name}" for #${channel} — ${result.url}`
      : `↺ Campaign "${result.campaign.Name}" already exists — ${result.url}`,
  );
  out({ ...result, sourceChannel: channel, derivedName: name });
}

async function cmdGetCampaign(args: Args): Promise<void> {
  const key = str(args, "campaign") ?? args._[0];
  if (!key) fail("--campaign <id|name> is required");

  const campaign = await resolveCampaign(key);
  if (!campaign) {
    const near = await searchCampaigns(key, 10);
    note(`✗ No exact match for "${key}".`);
    if (near.length) note(`Closest: ${near.map((c) => c.Name).join(", ")}`);
    out({ found: false, suggestions: near });
    return;
  }
  out({
    found: true,
    campaign,
    url: await campaignLink(campaign.Id),
    memberStatuses: await memberCountsByStatus(campaign.Id),
  });
}

async function cmdListMembers(args: Args): Promise<void> {
  const key = str(args, "campaign") ?? args._[0];
  if (!key) fail("--campaign <id|name> is required");

  const campaign = await resolveCampaign(key);
  if (!campaign) fail(`No Campaign matching "${key}"`);

  const typeArg = str(args, "type");
  const members = await listCampaignMembers(campaign.Id, {
    status: str(args, "status"),
    limit: Number(str(args, "limit") ?? 5000),
    type:
      typeArg === "Contact" || typeArg === "Lead" ? typeArg : undefined,
  });

  const csvPath = str(args, "csv");
  if (csvPath) {
    await writeFile(
      csvPath,
      toCsv(members as unknown as Array<Record<string, unknown>>),
      "utf8",
    );
    note(`✓ Wrote ${members.length} rows to ${csvPath}`);
  }

  note(`${members.length} member(s) on "${campaign.Name}"`);
  out({
    campaign: { Id: campaign.Id, Name: campaign.Name },
    count: members.length,
    members,
  });
}

async function cmdMemberStats(args: Args): Promise<void> {
  const key = str(args, "campaign") ?? args._[0];
  if (!key) fail("--campaign <id|name> is required");

  const campaign = await resolveCampaign(key);
  if (!campaign) fail(`No Campaign matching "${key}"`);

  const byStatus = await memberCountsByStatus(campaign.Id);
  const total = byStatus.reduce((n, r) => n + r.count, 0);
  note(
    `"${campaign.Name}": ${total} members — ${byStatus
      .map((r) => `${r.status}: ${r.count}`)
      .join(", ")}`,
  );
  out({
    campaign: { Id: campaign.Id, Name: campaign.Name },
    total,
    byStatus,
    url: await campaignLink(campaign.Id),
  });
}

function peopleFromCsv(text: string): PersonInput[] {
  return parseCsvRecords(text).map((row) => ({
    email: pick(row, "email", "email address", "work email", "e-mail") ?? "",
    firstName: pick(row, "firstname", "first name", "given name"),
    lastName: pick(row, "lastname", "last name", "surname", "family name"),
    company: pick(row, "company", "account", "organization", "org", "employer"),
    title: pick(row, "title", "job title", "role", "position"),
    phone: pick(row, "phone", "phone number", "mobile"),
    website: pick(row, "website", "domain", "company domain"),
    leadSource: pick(row, "leadsource", "lead source", "source"),
    status: pick(row, "status", "member status", "campaign member status"),
  }));
}

async function cmdAddMembers(args: Args): Promise<void> {
  const key = str(args, "campaign");
  if (!key) fail("--campaign <id|name> is required");

  const file = str(args, "file");
  const emailsArg = str(args, "emails");
  if (!file && !emailsArg)
    fail("provide either --file <csv> or --emails a@b.com,c@d.com");

  const campaign = await resolveCampaign(key);
  if (!campaign)
    fail(
      `No Campaign matching "${key}". Create it first: npm run sf -- create-campaign --name "${key}"`,
    );

  let people: PersonInput[];
  if (file) {
    people = peopleFromCsv(await readFile(file, "utf8"));
  } else {
    people = emailsArg!
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean)
      .map((email) => ({ email }));
  }

  if (people.length === 0) fail("no rows parsed from input");

  const createMissingAs = (str(args, "create-missing") ??
    "contact") as CreateMissingAs;
  if (!["contact", "lead", "none"].includes(createMissingAs))
    fail("--create-missing must be one of: contact, lead, none");

  const summary = await addCampaignMembers(campaign.Id, people, {
    defaultStatus: str(args, "status"),
    createMissingAs,
    createMissingAccounts: !flag(args, "no-create-accounts"),
    dryRun: flag(args, "dry-run"),
  });

  const url = await campaignLink(campaign.Id);
  note(`\n${formatSummary(summary, campaign.Name, url)}\n`);
  out({ campaign: { Id: campaign.Id, Name: campaign.Name }, url, summary });
}

async function cmdPreflight(): Promise<void> {
  const findings = await runPreflight();
  const icon = { ok: "✓", warn: "⚠", error: "✗" } as const;

  for (const f of findings) {
    note(`  ${icon[f.level]} [${f.object}] ${f.message}`);
  }

  const errors = findings.filter((f) => f.level === "error");
  const warns = findings.filter((f) => f.level === "warn");
  note(
    `\n${errors.length} error(s), ${warns.length} warning(s), ${
      findings.length - errors.length - warns.length
    } ok`,
  );
  out({ findings, ok: errors.length === 0 });
  if (errors.length > 0) process.exit(1);
}

async function cmdSoql(args: Args): Promise<void> {
  const soql = args._[0] ?? str(args, "q");
  if (!soql) fail('pass a query: npm run sf -- soql "SELECT Id FROM Campaign"');
  if (/^\s*(insert|update|delete|upsert)\b/i.test(soql))
    fail("soql is read-only");

  const rows = await query(soql, { maxRecords: Number(str(args, "limit") ?? 5000) });
  const csvPath = str(args, "csv");
  if (csvPath) {
    await writeFile(csvPath, toCsv(rows as Array<Record<string, unknown>>), "utf8");
    note(`✓ Wrote ${rows.length} rows to ${csvPath}`);
  }
  note(`${rows.length} row(s)`);
  out(rows);
}

const USAGE = `sf-campaign-agent

  whoami                                    Verify auth, print the connected user
  preflight                                 Validate .env picklists + required fields vs the org
  login                                     One-time OAuth to mint a refresh token
  create-campaign --name <name>              Idempotent Campaign create
                  [--type --status --start --end --description --parent --extra '{"F__c":1}']
  campaign-from-channel --channel <slug>     Derive a name from a Slack channel, then create
                  [--name --strip-prefix event- --no-title-case ...same flags as above]
  get-campaign --campaign <id|name>          Fetch one Campaign + member status breakdown
  list-members --campaign <id|name>          Full roster [--status --type Contact|Lead --limit --csv out.csv]
  member-stats --campaign <id|name>          Counts grouped by member status
  add-members  --campaign <id|name>          Add people as CONTACTS, from CSV or a comma list
                  (--file people.csv | --emails a@b.com,c@d.com)
                  [--status Sent --dry-run]
                  [--create-missing contact|lead|none]   default: contact
                  [--no-create-accounts]                 match accounts only, never create
  soql "<query>"                             Read-only SOQL [--csv out.csv --limit N]

Global: set SF_DRY_RUN=1 to make every write a no-op.
`;

// ─── entry ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const args = parseArgs(argv.slice(1));

  switch (command) {
    case "whoami":
      return cmdWhoami();
    case "preflight":
    case "picklists":
      return cmdPreflight();
    case "login":
      return cmdLogin();
    case "create-campaign":
      return cmdCreateCampaign(args);
    case "campaign-from-channel":
      return cmdCampaignFromChannel(args);
    case "get-campaign":
      return cmdGetCampaign(args);
    case "list-members":
      return cmdListMembers(args);
    case "member-stats":
      return cmdMemberStats(args);
    case "add-members":
      return cmdAddMembers(args);
    case "soql":
      return cmdSoql(args);
    case "help":
    case "--help":
    case undefined:
      process.stderr.write(USAGE);
      return;
    default:
      process.stderr.write(USAGE);
      fail(`unknown command: ${command}`);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`\n✗ ${message}\n`);
  if (err && typeof err === "object" && "details" in err) {
    process.stderr.write(`${JSON.stringify((err as { details: unknown }).details, null, 2)}\n`);
  }
  process.exit(1);
});
