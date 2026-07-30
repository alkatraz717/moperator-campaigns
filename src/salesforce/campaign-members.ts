/**
 * CampaignMember operations: read the roster, and add people to a Campaign.
 *
 * DEFAULT BEHAVIOUR — Contact-only ("contact" mode):
 *   1. Email → existing Contact?  → CampaignMember.ContactId
 *   2. else                       → create a Contact under a resolved Account,
 *                                    then CampaignMember.ContactId
 *   Existing Leads are IGNORED. Members are always Contact-type.
 *
 * Legacy "lead" mode is still available (createMissingAs: "lead") but is not
 * used by any automation — see AGENTS.md.
 *
 * Never deletes members. Never overwrites fields on an existing Contact or
 * Lead — enrichment is a separate, explicit operation.
 */

import {
  aggregateQuery,
  createRecords,
  query,
  soqlEscape,
  soqlInList,
  type CreateResult,
} from "./client.js";
import {
  clearAccountCache,
  corporateDomain,
  preloadAccounts,
  resolveAccount,
} from "./accounts.js";
import { envJson } from "../lib/env.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CampaignMemberRow {
  Id: string;
  CampaignId: string;
  Status: string | null;
  HasResponded: boolean;
  FirstRespondedDate: string | null;
  ContactId: string | null;
  LeadId: string | null;
  Email: string | null;
  FirstName: string | null;
  LastName: string | null;
  Title: string | null;
  CompanyOrAccount: string | null;
  Type: string | null; // "Contact" | "Lead"
  CreatedDate: string;
}

const MEMBER_FIELDS = [
  "Id",
  "CampaignId",
  "Status",
  "HasResponded",
  "FirstRespondedDate",
  "ContactId",
  "LeadId",
  "Email",
  "FirstName",
  "LastName",
  "Title",
  "CompanyOrAccount",
  "Type",
  "CreatedDate",
].join(", ");

export interface PersonInput {
  email: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  title?: string;
  phone?: string;
  website?: string;
  leadSource?: string;
  /** Extra fields applied only when a NEW Contact (or Lead) is created. */
  extraFields?: Record<string, unknown>;
  /** Per-person member status override. */
  status?: string;
}

export type CreateMissingAs = "contact" | "lead" | "none";

export interface AddMembersSummary {
  campaignId: string;
  mode: CreateMissingAs;
  requested: number;
  skippedNoEmail: number;
  skippedDuplicateInInput: number;
  matchedContacts: number;
  contactsCreated: number;
  accountsMatched: number;
  accountsCreated: number;
  /** People who already existed as a Lead — a Contact was created anyway. */
  existingLeadsShadowed: number;
  existingLeadEmails: string[];
  /** Only non-zero in legacy "lead" mode. */
  matchedLeads: number;
  leadsCreated: number;
  personCreateFailures: Array<{ email: string; error: string }>;
  alreadyMembers: number;
  membersAdded: number;
  memberAddFailures: Array<{ email: string; error: string }>;
  dryRun: boolean;
}

function emptySummary(
  campaignId: string,
  mode: CreateMissingAs,
  requested: number,
  dryRun: boolean,
): AddMembersSummary {
  return {
    campaignId,
    mode,
    requested,
    skippedNoEmail: 0,
    skippedDuplicateInInput: 0,
    matchedContacts: 0,
    contactsCreated: 0,
    accountsMatched: 0,
    accountsCreated: 0,
    existingLeadsShadowed: 0,
    existingLeadEmails: [],
    matchedLeads: 0,
    leadsCreated: 0,
    personCreateFailures: [],
    alreadyMembers: 0,
    membersAdded: 0,
    memberAddFailures: [],
    dryRun,
  };
}

// ─── Reads ────────────────────────────────────────────────────────────────────

export async function listCampaignMembers(
  campaignId: string,
  {
    status,
    limit = 5000,
    type,
  }: { status?: string; limit?: number; type?: "Contact" | "Lead" } = {},
): Promise<CampaignMemberRow[]> {
  const clauses = [`CampaignId = '${soqlEscape(campaignId)}'`];
  if (status) clauses.push(`Status = '${soqlEscape(status)}'`);
  if (type === "Contact") clauses.push("ContactId != null");
  if (type === "Lead") clauses.push("LeadId != null");

  return query<CampaignMemberRow>(
    `SELECT ${MEMBER_FIELDS} FROM CampaignMember WHERE ${clauses.join(
      " AND ",
    )} ORDER BY CreatedDate DESC LIMIT ${limit}`,
    { maxRecords: limit },
  );
}

export async function countMembers(campaignId: string): Promise<number> {
  const rows = await aggregateQuery<{ expr0: number }>(
    `SELECT COUNT(Id) FROM CampaignMember WHERE CampaignId = '${soqlEscape(
      campaignId,
    )}'`,
  );
  return rows[0]?.expr0 ?? 0;
}

export async function memberCountsByStatus(
  campaignId: string,
): Promise<Array<{ status: string; count: number }>> {
  const rows = await aggregateQuery<{ Status: string | null; expr0: number }>(
    `SELECT Status, COUNT(Id) FROM CampaignMember WHERE CampaignId = '${soqlEscape(
      campaignId,
    )}' GROUP BY Status ORDER BY COUNT(Id) DESC`,
  );
  return rows.map((r) => ({ status: r.Status ?? "(none)", count: r.expr0 }));
}

/** Every ContactId + LeadId already on the campaign, for dedupe. */
async function existingMemberIds(campaignId: string): Promise<Set<string>> {
  const rows = await query<{ ContactId: string | null; LeadId: string | null }>(
    `SELECT ContactId, LeadId FROM CampaignMember WHERE CampaignId = '${soqlEscape(
      campaignId,
    )}'`,
  );
  const set = new Set<string>();
  for (const r of rows) {
    if (r.ContactId) set.add(r.ContactId);
    if (r.LeadId) set.add(r.LeadId);
  }
  return set;
}

// ─── Email → person resolution ────────────────────────────────────────────────

export interface ResolvedPerson {
  kind: "Contact" | "Lead";
  id: string;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Emails → existing Contact Ids. */
export async function findContactsByEmail(
  emails: string[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const batch of chunk(
    emails.map((e) => e.toLowerCase()),
    200,
  )) {
    if (batch.length === 0) continue;
    const rows = await query<{ Id: string; Email: string | null }>(
      `SELECT Id, Email FROM Contact WHERE Email IN ${soqlInList(batch)}`,
    );
    for (const c of rows) {
      if (!c.Email) continue;
      const key = c.Email.toLowerCase();
      if (!found.has(key)) found.set(key, c.Id);
    }
  }
  return found;
}

/** Emails → existing unconverted Lead Ids. */
export async function findLeadsByEmail(
  emails: string[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const batch of chunk(
    emails.map((e) => e.toLowerCase()),
    200,
  )) {
    if (batch.length === 0) continue;
    const rows = await query<{ Id: string; Email: string | null }>(
      `SELECT Id, Email FROM Lead WHERE IsConverted = false AND Email IN ${soqlInList(
        batch,
      )}`,
    );
    for (const l of rows) {
      if (!l.Email) continue;
      const key = l.Email.toLowerCase();
      if (!found.has(key)) found.set(key, l.Id);
    }
  }
  return found;
}

/** Contact-first lookup across both objects. Kept for callers that want it. */
export async function resolveByEmail(
  emails: string[],
): Promise<Map<string, ResolvedPerson>> {
  const out = new Map<string, ResolvedPerson>();
  const contacts = await findContactsByEmail(emails);
  for (const [email, id] of contacts) out.set(email, { kind: "Contact", id });

  const missing = emails
    .map((e) => e.toLowerCase())
    .filter((e) => !out.has(e));
  const leads = await findLeadsByEmail(missing);
  for (const [email, id] of leads) out.set(email, { kind: "Lead", id });

  return out;
}

// ─── Payload builders ─────────────────────────────────────────────────────────

function nameParts(p: PersonInput): { firstName?: string; lastName: string } {
  if (p.lastName) {
    return { firstName: p.firstName || undefined, lastName: p.lastName };
  }
  // "Alice Adams" in a single column, or nothing at all.
  const combined = (p.firstName ?? "").trim();
  if (combined.includes(" ")) {
    const bits = combined.split(/\s+/);
    return { firstName: bits.slice(0, -1).join(" "), lastName: bits.at(-1)! };
  }
  const localPart = p.email.split("@")[0] ?? "Unknown";
  return { firstName: combined || undefined, lastName: localPart };
}

function contactPayload(
  p: PersonInput,
  accountId: string | null,
): Record<string, unknown> {
  const { firstName, lastName } = nameParts(p);
  return {
    Email: p.email,
    FirstName: firstName,
    LastName: lastName,
    ...(accountId ? { AccountId: accountId } : {}),
    Title: p.title || undefined,
    Phone: p.phone || undefined,
    LeadSource: p.leadSource || undefined,
    // Org-specific required/custom fields on Contact.
    ...envJson("SF_CONTACT_EXTRA_FIELDS"),
    ...(p.extraFields ?? {}),
  };
}

function leadPayload(p: PersonInput): Record<string, unknown> {
  const { firstName, lastName } = nameParts(p);
  const domain = p.email.split("@")[1] ?? "";
  return {
    Email: p.email,
    FirstName: firstName,
    LastName: lastName,
    Company:
      p.company ||
      domain ||
      process.env.SF_LEAD_FALLBACK_COMPANY ||
      "Unknown Company",
    Title: p.title || undefined,
    Phone: p.phone || undefined,
    Website: p.website || undefined,
    LeadSource: p.leadSource || undefined,
    ...(p.extraFields ?? {}),
  };
}

// ─── Write path ───────────────────────────────────────────────────────────────

export interface AddMembersOptions {
  defaultStatus?: string;
  /**
   * What to do with an email that isn't already a Contact.
   *   "contact" (default) — create a Contact under a resolved Account
   *   "lead"              — legacy: create a Lead
   *   "none"              — create nothing; report the misses
   */
  createMissingAs?: CreateMissingAs;
  /** In contact mode: create the Account when no match exists. */
  createMissingAccounts?: boolean;
  dryRun?: boolean;
}

/**
 * Add people to a Campaign as Contacts. Idempotent: re-running with the same
 * list adds nothing. Returns a summary suitable for posting straight to Slack.
 */
export async function addCampaignMembers(
  campaignId: string,
  people: PersonInput[],
  {
    defaultStatus = process.env.SF_CAMPAIGN_DEFAULT_MEMBER_STATUS ?? "Sent",
    createMissingAs = (process.env.SF_CREATE_MISSING_AS as CreateMissingAs) ||
      "contact",
    createMissingAccounts = process.env.SF_CREATE_MISSING_ACCOUNTS !== "0",
    dryRun = false,
  }: AddMembersOptions = {},
): Promise<AddMembersSummary> {
  const summary = emptySummary(
    campaignId,
    createMissingAs,
    people.length,
    dryRun,
  );

  // 1. Clean the input: require an email, dedupe case-insensitively.
  const seen = new Set<string>();
  const rows: PersonInput[] = [];
  for (const p of people) {
    const email = (p.email ?? "").trim();
    if (!email || !email.includes("@")) {
      summary.skippedNoEmail++;
      continue;
    }
    const key = email.toLowerCase();
    if (seen.has(key)) {
      summary.skippedDuplicateInInput++;
      continue;
    }
    seen.add(key);
    rows.push({ ...p, email });
  }
  if (rows.length === 0) return summary;

  const allEmails = rows.map((r) => r.email);

  // 2. Match existing Contacts. Contacts are the only thing we attach in the
  //    default mode, so this is the whole lookup.
  const resolved = new Map<string, ResolvedPerson>();
  const contacts = await findContactsByEmail(allEmails);
  for (const [email, id] of contacts) {
    resolved.set(email, { kind: "Contact", id });
    summary.matchedContacts++;
  }

  const missing = rows.filter((r) => !resolved.has(r.email.toLowerCase()));

  if (missing.length > 0 && createMissingAs === "contact") {
    // 3a. Flag anyone who exists as a Lead. We deliberately create a Contact
    //     anyway (per config), but surface it so a human can dedupe later.
    const shadowLeads = await findLeadsByEmail(missing.map((m) => m.email));
    summary.existingLeadsShadowed = shadowLeads.size;
    summary.existingLeadEmails = [...shadowLeads.keys()].slice(0, 25);

    // 3b. Resolve Accounts. Warm the cache in bulk first.
    clearAccountCache();
    await preloadAccounts(
      missing.map((m) => m.company ?? "").filter(Boolean),
      missing
        .map((m) => corporateDomain(m.email) ?? "")
        .filter(Boolean),
    );

    const payloads: Array<Record<string, unknown>> = [];
    for (const person of missing) {
      const res = await resolveAccount(
        { company: person.company, email: person.email },
        { createMissing: createMissingAccounts, dryRun },
      );
      if (res.created) summary.accountsCreated++;
      else if (res.account) summary.accountsMatched++;
      payloads.push(contactPayload(person, res.account?.Id ?? null));
    }

    // 3c. Create the Contacts.
    if (dryRun) {
      missing.forEach((person, i) => {
        resolved.set(person.email.toLowerCase(), {
          kind: "Contact",
          id: `DRYRUN_CONTACT_${i}`,
        });
      });
      summary.contactsCreated = missing.length;
    } else {
      const results = await createRecords("Contact", payloads, {
        allOrNone: false,
      });
      results.forEach((res: CreateResult, i: number) => {
        const person = missing[i]!;
        if (res.success) {
          resolved.set(person.email.toLowerCase(), {
            kind: "Contact",
            id: res.id,
          });
          summary.contactsCreated++;
        } else {
          summary.personCreateFailures.push({
            email: person.email,
            error: res.errors
              .map((e) => e.message ?? e.errorCode ?? "")
              .join("; "),
          });
        }
      });
    }
  } else if (missing.length > 0 && createMissingAs === "lead") {
    // Legacy path. Attach existing Leads, create Leads for the rest.
    const existingLeads = await findLeadsByEmail(missing.map((m) => m.email));
    for (const [email, id] of existingLeads) {
      resolved.set(email, { kind: "Lead", id });
      summary.matchedLeads++;
    }
    const stillMissing = missing.filter(
      (m) => !resolved.has(m.email.toLowerCase()),
    );
    if (dryRun) {
      stillMissing.forEach((person, i) => {
        resolved.set(person.email.toLowerCase(), {
          kind: "Lead",
          id: `DRYRUN_LEAD_${i}`,
        });
      });
      summary.leadsCreated = stillMissing.length;
    } else if (stillMissing.length > 0) {
      const results = await createRecords(
        "Lead",
        stillMissing.map(leadPayload),
        { allOrNone: false },
      );
      results.forEach((res: CreateResult, i: number) => {
        const person = stillMissing[i]!;
        if (res.success) {
          resolved.set(person.email.toLowerCase(), {
            kind: "Lead",
            id: res.id,
          });
          summary.leadsCreated++;
        } else {
          summary.personCreateFailures.push({
            email: person.email,
            error: res.errors
              .map((e) => e.message ?? e.errorCode ?? "")
              .join("; "),
          });
        }
      });
    }
  } else if (missing.length > 0) {
    // createMissingAs === "none" — report and move on.
    for (const person of missing) {
      summary.personCreateFailures.push({
        email: person.email,
        error: "no matching Contact and person creation is disabled",
      });
    }
  }

  // 4. Filter out anyone already on the campaign.
  const already = await existingMemberIds(campaignId);
  const toInsert: Array<Record<string, unknown>> = [];
  const insertEmails: string[] = [];

  for (const person of rows) {
    const hit = resolved.get(person.email.toLowerCase());
    if (!hit) continue;
    if (already.has(hit.id)) {
      summary.alreadyMembers++;
      continue;
    }
    already.add(hit.id); // guard against dupes within this same run
    toInsert.push({
      CampaignId: campaignId,
      ...(hit.kind === "Contact" ? { ContactId: hit.id } : { LeadId: hit.id }),
      Status: person.status ?? defaultStatus,
    });
    insertEmails.push(person.email);
  }

  if (toInsert.length === 0) return summary;

  if (dryRun) {
    summary.membersAdded = toInsert.length;
    return summary;
  }

  // 5. Insert.
  const results = await createRecords("CampaignMember", toInsert, {
    allOrNone: false,
  });
  results.forEach((res: CreateResult, i: number) => {
    if (res.success) {
      summary.membersAdded++;
      return;
    }
    const message = res.errors
      .map((e) => e.message ?? e.errorCode ?? "")
      .join("; ");
    // ALREADY_MEMBER / duplicate is benign — count it as pre-existing.
    if (/already a member|DUPLICATE_VALUE/i.test(message)) {
      summary.alreadyMembers++;
    } else {
      summary.memberAddFailures.push({
        email: insertEmails[i] ?? "(unknown)",
        error: message,
      });
    }
  });

  return summary;
}

/** Human-readable block, ready to post in Slack. */
export function formatSummary(
  s: AddMembersSummary,
  campaignName: string,
  url: string,
): string {
  const lines = [
    `${s.dryRun ? "🧪 [dry run] would add" : "✅ Added"} ${
      s.membersAdded
    } to Campaign *${campaignName}* — ${url}`,
    `• ${s.matchedContacts} matched existing contacts`,
  ];

  if (s.mode === "contact") {
    lines.push(`• ${s.contactsCreated} new contacts created`);
    if (s.accountsMatched || s.accountsCreated)
      lines.push(
        `• accounts: ${s.accountsMatched} matched, ${s.accountsCreated} created`,
      );
  } else if (s.mode === "lead") {
    lines.push(`• ${s.matchedLeads} matched existing leads`);
    lines.push(`• ${s.leadsCreated} new leads created`);
  }

  lines.push(`• ${s.alreadyMembers} already on this campaign`);

  if (s.skippedNoEmail) lines.push(`• ${s.skippedNoEmail} skipped (no email)`);
  if (s.skippedDuplicateInInput)
    lines.push(`• ${s.skippedDuplicateInInput} skipped (duplicate row)`);
  if (s.existingLeadsShadowed)
    lines.push(
      `• ⚠️ ${s.existingLeadsShadowed} also exist as leads (contact created anyway — may need dedupe): ${s.existingLeadEmails
        .slice(0, 3)
        .join(", ")}${s.existingLeadEmails.length > 3 ? ", …" : ""}`,
    );
  if (s.personCreateFailures.length)
    lines.push(
      `• ⚠️ ${s.personCreateFailures.length} person create failures: ${s.personCreateFailures
        .slice(0, 3)
        .map((f) => `${f.email} (${f.error})`)
        .join(", ")}`,
    );
  if (s.memberAddFailures.length)
    lines.push(
      `• ⚠️ ${s.memberAddFailures.length} member add failures: ${s.memberAddFailures
        .slice(0, 3)
        .map((f) => `${f.email} (${f.error})`)
        .join(", ")}`,
    );
  return lines.join("\n");
}
