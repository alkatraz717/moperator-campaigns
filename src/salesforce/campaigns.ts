/**
 * Campaign operations.
 *
 * Design rule inherited from the sf-agent pattern: NEVER create a duplicate,
 * NEVER mutate an existing Campaign unless explicitly told to. `ensureCampaign`
 * is the safe entrypoint an agent should call — it's idempotent, so re-running
 * the automation on the same Slack channel is a no-op.
 */

import {
  createRecord,
  query,
  queryOne,
  soqlEscape,
  updateRecord,
} from "./client.js";
import { getSession } from "./auth.js";

export interface Campaign {
  Id: string;
  Name: string;
  Type?: string | null;
  Status?: string | null;
  IsActive?: boolean;
  StartDate?: string | null;
  EndDate?: string | null;
  NumberOfLeads?: number;
  NumberOfContacts?: number;
  Description?: string | null;
  OwnerId?: string;
  CreatedDate?: string;
}

export const CAMPAIGN_FIELDS = [
  "Id",
  "Name",
  "Type",
  "Status",
  "IsActive",
  "StartDate",
  "EndDate",
  "NumberOfLeads",
  "NumberOfContacts",
  "Description",
  "OwnerId",
  "CreatedDate",
].join(", ");

export interface CampaignInput {
  name: string;
  type?: string;
  status?: string;
  isActive?: boolean;
  startDate?: string; // YYYY-MM-DD
  endDate?: string;
  description?: string;
  parentId?: string;
  /** Any additional/custom fields, e.g. { Slack_Channel__c: "event-devconnect" } */
  extraFields?: Record<string, unknown>;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function campaignLink(id: string): Promise<string> {
  const { instanceUrl } = await getSession();
  return `${instanceUrl}/lightning/r/Campaign/${id}/view`;
}

export async function findCampaignByName(
  name: string,
): Promise<Campaign | null> {
  return queryOne<Campaign>(
    `SELECT ${CAMPAIGN_FIELDS} FROM Campaign WHERE Name = '${soqlEscape(
      name,
    )}' ORDER BY CreatedDate DESC LIMIT 1`,
  );
}

export async function findCampaignById(id: string): Promise<Campaign | null> {
  return queryOne<Campaign>(
    `SELECT ${CAMPAIGN_FIELDS} FROM Campaign WHERE Id = '${soqlEscape(id)}'`,
  );
}

/** Fuzzy lookup — used when a human types a partial event name. */
export async function searchCampaigns(
  fragment: string,
  limit = 20,
): Promise<Campaign[]> {
  return query<Campaign>(
    `SELECT ${CAMPAIGN_FIELDS} FROM Campaign WHERE Name LIKE '%${soqlEscape(
      fragment,
    )}%' ORDER BY CreatedDate DESC LIMIT ${limit}`,
  );
}

/**
 * Resolve "the campaign the user meant" from either an 18/15-char Id or a name.
 */
export async function resolveCampaign(
  idOrName: string,
): Promise<Campaign | null> {
  const looksLikeId =
    /^[a-zA-Z0-9]{15}$|^[a-zA-Z0-9]{18}$/.test(idOrName) &&
    idOrName.startsWith("701");
  if (looksLikeId) {
    const byId = await findCampaignById(idOrName);
    if (byId) return byId;
  }
  return findCampaignByName(idOrName);
}

export async function createCampaign(input: CampaignInput): Promise<Campaign> {
  const data: Record<string, unknown> = {
    Name: input.name,
    Type: input.type ?? process.env.SF_CAMPAIGN_DEFAULT_TYPE ?? "Event",
    Status:
      input.status ?? process.env.SF_CAMPAIGN_DEFAULT_STATUS ?? "In Progress",
    IsActive: input.isActive ?? true,
    StartDate: input.startDate ?? today(),
    ...(input.endDate ? { EndDate: input.endDate } : {}),
    ...(input.description ? { Description: input.description } : {}),
    ...(input.parentId ? { ParentId: input.parentId } : {}),
    ...(input.extraFields ?? {}),
  };

  const id = await createRecord("Campaign", data);

  // Read back so callers always get real server-side values (formula fields,
  // defaulted picklists, record types, whatever validation rules changed).
  const created = await findCampaignById(id);
  return created ?? ({ Id: id, Name: input.name } as Campaign);
}

export interface EnsureCampaignResult {
  campaign: Campaign;
  created: boolean;
  url: string;
}

/**
 * Idempotent create. Returns the existing Campaign untouched if the name is
 * already taken. This is what the Slack automation should call.
 */
export async function ensureCampaign(
  input: CampaignInput,
): Promise<EnsureCampaignResult> {
  const existing = await findCampaignByName(input.name);
  if (existing) {
    return {
      campaign: existing,
      created: false,
      url: await campaignLink(existing.Id),
    };
  }
  const campaign = await createCampaign(input);
  return { campaign, created: true, url: await campaignLink(campaign.Id) };
}

/**
 * Explicit, opt-in update. Never called by the create automation.
 */
export async function updateCampaign(
  id: string,
  fields: Record<string, unknown>,
): Promise<void> {
  await updateRecord("Campaign", id, fields);
}

/**
 * Derive a human-friendly Campaign name from a Slack channel name.
 *   "event-devconnect-2026"  → "Event Devconnect 2026"
 *   "ethcc-brussels"         → "Ethcc Brussels"
 * Override this if your org has a naming convention (e.g. "FY27 - EthCC").
 */
export function campaignNameFromChannel(
  channelName: string,
  { stripPrefix = "event-", titleCase = true } = {},
): string {
  let name = channelName.trim().replace(/^#/, "");
  if (stripPrefix && name.startsWith(stripPrefix)) {
    name = name.slice(stripPrefix.length);
  }
  name = name.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!titleCase) return name;
  return name
    .split(" ")
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ");
}
