/**
 * Thin Salesforce REST client. No SDK — just fetch.
 *
 * Everything goes through `sfRequest`, which:
 *   - resolves instanceUrl + access token from auth.ts
 *   - retries exactly once on 401 / INVALID_SESSION_ID with a fresh token
 *   - throws a SalesforceApiError carrying the parsed SF error array
 *
 * Higher-level helpers (query, createRecord, createRecords, ...) sit on top.
 */

import {
  apiVersion,
  getSession,
  invalidateAccessToken,
} from "./auth.js";

export interface SfErrorDetail {
  message?: string;
  errorCode?: string;
  fields?: string[];
  statusCode?: string;
}

export class SalesforceApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details: SfErrorDetail[] = [],
    readonly path?: string,
  ) {
    super(message);
    this.name = "SalesforceApiError";
  }

  get errorCodes(): string[] {
    return this.details
      .map((d) => d.errorCode ?? d.statusCode)
      .filter((c): c is string => Boolean(c));
  }

  /** True when the failure is a duplicate/already-exists style error. */
  get isDuplicate(): boolean {
    return this.errorCodes.some((c) =>
      ["DUPLICATE_VALUE", "DUPLICATES_DETECTED", "DUPLICATE_EXTERNAL_ID"].includes(
        c,
      ),
    );
  }
}

function isDryRun(): boolean {
  return process.env.SF_DRY_RUN === "1" || process.env.SF_DRY_RUN === "true";
}

/**
 * @param path Either a full API path ("/services/data/v62.0/query")
 *             or a version-relative path ("/query", "/sobjects/Campaign").
 */
export async function sfRequest<T = unknown>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  { retry = true }: { retry?: boolean } = {},
): Promise<T> {
  const session = await getSession();

  const url = path.startsWith("http")
    ? path
    : path.startsWith("/services/")
      ? `${session.instanceUrl}${path}`
      : `${session.instanceUrl}/services/data/${apiVersion()}${path}`;

  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (res.status === 401 && retry) {
    invalidateAccessToken();
    return sfRequest<T>(method, path, body, { retry: false });
  }

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const details: SfErrorDetail[] = Array.isArray(parsed)
      ? (parsed as SfErrorDetail[])
      : parsed && typeof parsed === "object"
        ? [parsed as SfErrorDetail]
        : [{ message: String(parsed ?? "") }];

    const summary =
      details
        .map((d) =>
          [d.errorCode ?? d.statusCode, d.message].filter(Boolean).join(": "),
        )
        .filter(Boolean)
        .join(" | ") || `HTTP ${res.status}`;

    throw new SalesforceApiError(
      `${method} ${path} failed — ${summary}`,
      res.status,
      details,
      path,
    );
  }

  return parsed as T;
}

// ─── SOQL ─────────────────────────────────────────────────────────────────────

/** Escape a value for safe interpolation inside a SOQL string literal. */
export function soqlEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/** Build a quoted SOQL IN-list: ('a','b') */
export function soqlInList(values: string[]): string {
  return `(${values.map((v) => `'${soqlEscape(v)}'`).join(",")})`;
}

interface QueryResponse<T> {
  totalSize: number;
  done: boolean;
  nextRecordsUrl?: string;
  records: T[];
}

/**
 * Run a SOQL query, following nextRecordsUrl until exhausted.
 * `maxRecords` guards against accidentally pulling an entire object.
 */
export async function query<T = Record<string, unknown>>(
  soql: string,
  { maxRecords = 50_000 }: { maxRecords?: number } = {},
): Promise<T[]> {
  let page = await sfRequest<QueryResponse<T>>(
    "GET",
    `/query?q=${encodeURIComponent(soql)}`,
  );
  const records: T[] = [...page.records];

  while (!page.done && page.nextRecordsUrl && records.length < maxRecords) {
    page = await sfRequest<QueryResponse<T>>("GET", page.nextRecordsUrl);
    records.push(...page.records);
  }

  return records.slice(0, maxRecords);
}

export async function queryOne<T = Record<string, unknown>>(
  soql: string,
): Promise<T | null> {
  const rows = await query<T>(soql, { maxRecords: 1 });
  return rows[0] ?? null;
}

/** Run an aggregate query (COUNT, GROUP BY, ...). */
export async function aggregateQuery<T = Record<string, unknown>>(
  soql: string,
): Promise<T[]> {
  const res = await sfRequest<QueryResponse<T>>(
    "GET",
    `/query?q=${encodeURIComponent(soql)}`,
  );
  return res.records;
}

// ─── Record CRUD ──────────────────────────────────────────────────────────────

export interface CreateResult {
  id: string;
  success: boolean;
  errors: SfErrorDetail[];
}

export async function createRecord(
  sobject: string,
  data: Record<string, unknown>,
): Promise<string> {
  if (isDryRun()) {
    console.error(
      `[dry-run] would create ${sobject}: ${JSON.stringify(data)}`,
    );
    return `DRYRUN_${sobject}_${Math.random().toString(36).slice(2, 10)}`;
  }
  const res = await sfRequest<CreateResult>(
    "POST",
    `/sobjects/${sobject}`,
    data,
  );
  if (!res.success) {
    throw new SalesforceApiError(
      `Create ${sobject} failed: ${JSON.stringify(res.errors)}`,
      400,
      res.errors,
    );
  }
  return res.id;
}

export async function updateRecord(
  sobject: string,
  id: string,
  data: Record<string, unknown>,
): Promise<void> {
  if (isDryRun()) {
    console.error(
      `[dry-run] would update ${sobject}/${id}: ${JSON.stringify(data)}`,
    );
    return;
  }
  await sfRequest("PATCH", `/sobjects/${sobject}/${id}`, data);
}

export async function getRecord<T = Record<string, unknown>>(
  sobject: string,
  id: string,
  fields?: string[],
): Promise<T> {
  const qs = fields?.length ? `?fields=${fields.join(",")}` : "";
  return sfRequest<T>("GET", `/sobjects/${sobject}/${id}${qs}`);
}

export interface SfField {
  name: string;
  label: string;
  type: string;
  custom: boolean;
  createable: boolean;
  nillable: boolean;
  defaultedOnCreate: boolean;
  restrictedPicklist?: boolean;
  picklistValues?: Array<{ value: string; label: string; active: boolean }>;
}

export async function describeObject(
  sobject: string,
): Promise<{ name: string; fields: SfField[] }> {
  return sfRequest("GET", `/sobjects/${sobject}/describe`);
}

/**
 * Fields you must supply on an insert: writable, not nillable, and without a
 * server-side default. This correctly excludes checkbox fields (which report
 * nillable: false but default to false) and system fields.
 */
export function requiredForInsert(fields: SfField[]): SfField[] {
  return fields.filter(
    (f) => f.createable && !f.nillable && !f.defaultedOnCreate,
  );
}

export function activePicklistValues(field: SfField | undefined): string[] {
  return (field?.picklistValues ?? [])
    .filter((v) => v.active)
    .map((v) => v.value);
}

/**
 * Bulk insert via the sObject Collections endpoint. Chunks at 200 records
 * (the API hard limit) and returns a per-record result array in input order.
 *
 * allOrNone=false means partial success is allowed — preferred here, since one
 * bad row in a 500-row event CSV shouldn't nuke the whole import.
 */
export async function createRecords(
  sobject: string,
  records: Array<Record<string, unknown>>,
  { allOrNone = false }: { allOrNone?: boolean } = {},
): Promise<CreateResult[]> {
  if (records.length === 0) return [];

  if (isDryRun()) {
    console.error(
      `[dry-run] would create ${records.length} ${sobject} record(s)`,
    );
    return records.map((_, i) => ({
      id: `DRYRUN_${sobject}_${i}`,
      success: true,
      errors: [],
    }));
  }

  const out: CreateResult[] = [];
  for (let i = 0; i < records.length; i += 200) {
    const chunk = records.slice(i, i + 200).map((r) => ({
      attributes: { type: sobject },
      ...r,
    }));
    const res = await sfRequest<CreateResult[]>("POST", `/composite/sobjects`, {
      allOrNone,
      records: chunk,
    });
    out.push(...res);
  }
  return out;
}

export interface Identity {
  user_id: string;
  organization_id: string;
  preferred_username: string;
  name: string;
  email?: string;
}

/** Who am I connected as? Useful smoke test that auth + instance URL work. */
export async function identity(): Promise<Identity> {
  return sfRequest<Identity>("GET", "/services/oauth2/userinfo");
}

export function recordUrl(id: string, instanceUrl: string): string {
  return `${instanceUrl}/lightning/r/${id}/view`;
}
