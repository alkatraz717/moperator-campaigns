/**
 * Account resolution for new Contacts.
 *
 * Every Contact we create needs an AccountId, so we resolve one per person:
 *   1. exact Account.Name match (case-insensitive)
 *   2. Account.Website / Account.Name containing the email domain
 *   3. create the Account
 *
 * Results are memoised per run, keyed by both company name and domain, so a
 * 400-row CSV from one conference doesn't fire 400 identical lookups.
 */

import { createRecord, query, soqlEscape, soqlInList } from "./client.js";
import { envJson } from "../lib/env.js";

export interface AccountRef {
  Id: string;
  Name: string;
  Website?: string | null;
}

/** Domains that tell you nothing about the company. */
const FREE_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "duck.com",
  "hey.com",
  "msn.com",
  "yandex.com",
  "qq.com",
  "163.com",
]);

export function emailDomain(email: string): string | null {
  const domain = email.split("@")[1]?.toLowerCase().trim();
  if (!domain || !domain.includes(".")) return null;
  return domain;
}

/** A domain worth using to name or match an Account. */
export function corporateDomain(email: string): string | null {
  const domain = emailDomain(email);
  if (!domain || FREE_EMAIL_DOMAINS.has(domain)) return null;
  return domain;
}

/** "gamma.xyz" → "Gamma", "my-protocol.co.uk" → "My Protocol" */
export function companyNameFromDomain(domain: string): string {
  const root = domain.split(".")[0] ?? domain;
  return root
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|limited|corp|corporation|co|gmbh|sa|ag|bv|plc|labs?|foundation)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

// ─── per-run cache ────────────────────────────────────────────────────────────

const byNameKey = new Map<string, AccountRef | null>();
const byDomainKey = new Map<string, AccountRef | null>();

export function clearAccountCache(): void {
  byNameKey.clear();
  byDomainKey.clear();
}

/**
 * Warm the cache for a batch of company names + domains in as few queries as
 * possible. Call this before resolving individual people.
 */
export async function preloadAccounts(
  companies: string[],
  domains: string[],
): Promise<void> {
  const names = [...new Set(companies.filter(Boolean))];
  const doms = [...new Set(domains.filter(Boolean))];

  for (let i = 0; i < names.length; i += 100) {
    const batch = names.slice(i, i + 100);
    const rows = await query<AccountRef>(
      `SELECT Id, Name, Website FROM Account WHERE Name IN ${soqlInList(batch)}`,
    );
    for (const acct of rows) {
      byNameKey.set(normalizeName(acct.Name), acct);
    }
  }

  // Website matching has to be a LIKE, so batch it as an OR block.
  for (let i = 0; i < doms.length; i += 20) {
    const batch = doms.slice(i, i + 20);
    const clauses = batch
      .map((d) => `Website LIKE '%${soqlEscape(d)}%'`)
      .join(" OR ");
    const rows = await query<AccountRef>(
      `SELECT Id, Name, Website FROM Account WHERE ${clauses}`,
    );
    for (const acct of rows) {
      const site = (acct.Website ?? "").toLowerCase();
      for (const d of batch) {
        if (site.includes(d) && !byDomainKey.has(d)) byDomainKey.set(d, acct);
      }
    }
  }
}

export interface ResolveAccountOptions {
  /** false → never create an Account; unresolved people get no AccountId. */
  createMissing?: boolean;
  dryRun?: boolean;
  /** Extra fields stamped onto newly created Accounts. */
  extraFields?: Record<string, unknown>;
}

export interface AccountResolution {
  account: AccountRef | null;
  created: boolean;
  /** How we got there — useful in the run summary. */
  via: "name" | "domain" | "created" | "none";
}

/**
 * Resolve (and optionally create) the Account for one person.
 */
export async function resolveAccount(
  {
    company,
    email,
  }: {
    company?: string | undefined;
    email?: string | undefined;
  },
  { createMissing = true, dryRun = false, extraFields }: ResolveAccountOptions = {},
): Promise<AccountResolution> {
  const domain = email ? corporateDomain(email) : null;
  const nameKey = company ? normalizeName(company) : "";

  // 1. by name
  if (nameKey) {
    if (byNameKey.has(nameKey)) {
      const hit = byNameKey.get(nameKey);
      if (hit) return { account: hit, created: false, via: "name" };
    } else {
      const found = await query<AccountRef>(
        `SELECT Id, Name, Website FROM Account WHERE Name = '${soqlEscape(
          company!,
        )}' LIMIT 1`,
      );
      const hit = found[0] ?? null;
      byNameKey.set(nameKey, hit);
      if (hit) return { account: hit, created: false, via: "name" };
    }
  }

  // 2. by email domain
  if (domain) {
    if (byDomainKey.has(domain)) {
      const hit = byDomainKey.get(domain);
      if (hit) return { account: hit, created: false, via: "domain" };
    } else {
      const found = await query<AccountRef>(
        `SELECT Id, Name, Website FROM Account WHERE Website LIKE '%${soqlEscape(
          domain,
        )}%' LIMIT 1`,
      );
      const hit = found[0] ?? null;
      byDomainKey.set(domain, hit);
      if (hit) return { account: hit, created: false, via: "domain" };
    }
  }

  // 3. create
  if (!createMissing) return { account: null, created: false, via: "none" };

  const accountName =
    company?.trim() ||
    (domain ? companyNameFromDomain(domain) : "") ||
    process.env.SF_ACCOUNT_FALLBACK_NAME ||
    "Unknown Company";

  if (dryRun) {
    const stub: AccountRef = { Id: `DRYRUN_ACCT_${normalizeName(accountName)}`, Name: accountName };
    if (nameKey) byNameKey.set(nameKey, stub);
    if (domain) byDomainKey.set(domain, stub);
    return { account: stub, created: true, via: "created" };
  }

  const id = await createRecord("Account", {
    Name: accountName,
    ...(domain ? { Website: domain } : {}),
    ...(process.env.SF_ACCOUNT_DEFAULT_TYPE
      ? { Type: process.env.SF_ACCOUNT_DEFAULT_TYPE }
      : {}),
    // Org-specific required/custom fields, e.g. {"Status__c":"New"}.
    ...envJson("SF_ACCOUNT_EXTRA_FIELDS"),
    ...(extraFields ?? {}),
  });

  const created: AccountRef = { Id: id, Name: accountName, Website: domain };
  if (nameKey) byNameKey.set(normalizeName(accountName), created);
  if (domain) byDomainKey.set(domain, created);
  return { account: created, created: true, via: "created" };
}
