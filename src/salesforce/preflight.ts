/**
 * Preflight: check this repo's config against the live org schema BEFORE the
 * automation runs unattended.
 *
 * Catches the two classes of failure that describe-blind code hits in
 * production:
 *   1. a configured picklist value that doesn't exist in the org
 *   2. a required custom field on Account/Contact that we never populate
 *      (e.g. Blockaid's required Account.Status__c)
 */

import {
  activePicklistValues,
  describeObject,
  requiredForInsert,
  type SfField,
} from "./client.js";
import { envJson } from "../lib/env.js";

export interface Finding {
  level: "ok" | "warn" | "error";
  object: string;
  message: string;
}

/** Fields the tool always supplies itself. */
const SUPPLIED = {
  Campaign: ["Name", "Type", "Status", "IsActive", "StartDate", "EndDate", "Description", "ParentId"],
  Account: ["Name", "Website", "Type"],
  Contact: ["Email", "FirstName", "LastName", "AccountId", "Title", "Phone", "LeadSource"],
  CampaignMember: ["CampaignId", "ContactId", "LeadId", "Status"],
} as const;

function field(fields: SfField[], name: string): SfField | undefined {
  return fields.find((f) => f.name.toLowerCase() === name.toLowerCase());
}

function checkPicklist(
  findings: Finding[],
  object: string,
  fields: SfField[],
  fieldName: string,
  configuredValue: string | undefined,
  envVar: string,
): void {
  if (!configuredValue) return;
  const f = field(fields, fieldName);
  if (!f) {
    findings.push({
      level: "warn",
      object,
      message: `${fieldName} doesn't exist on ${object} — ${envVar} may be ignored`,
    });
    return;
  }
  const values = activePicklistValues(f);
  if (values.length === 0) return; // not a picklist, nothing to validate

  if (values.includes(configuredValue)) {
    findings.push({
      level: "ok",
      object,
      message: `${envVar}="${configuredValue}" is a valid ${fieldName}`,
    });
  } else {
    findings.push({
      level: "error",
      object,
      message:
        `${envVar}="${configuredValue}" is NOT a valid ${object}.${fieldName}. ` +
        `Valid values: ${values.join(" | ")}`,
    });
  }
}

function checkRequiredFields(
  findings: Finding[],
  object: keyof typeof SUPPLIED,
  fields: SfField[],
  extraFieldsEnvVar: string,
): void {
  const supplied = new Set<string>([
    ...SUPPLIED[object].map((s) => s.toLowerCase()),
    ...Object.keys(envJson(extraFieldsEnvVar)).map((s) => s.toLowerCase()),
  ]);

  const missing = requiredForInsert(fields).filter(
    (f) => !supplied.has(f.name.toLowerCase()),
  );

  if (missing.length === 0) {
    findings.push({
      level: "ok",
      object,
      message: `all required fields for insert are covered`,
    });
    return;
  }

  for (const f of missing) {
    const values = activePicklistValues(f);
    const hint = values.length
      ? ` Allowed: ${values.slice(0, 12).join(" | ")}${values.length > 12 ? " | …" : ""}`
      : "";
    findings.push({
      level: "error",
      object,
      message:
        `${f.name} ("${f.label}", ${f.type}) is REQUIRED on insert but never supplied. ` +
        `Add it to ${extraFieldsEnvVar}, e.g. ${extraFieldsEnvVar}='{"${f.name}":"…"}'.${hint}`,
    });
  }
}

/** Validate values inside SF_*_EXTRA_FIELDS against the org's picklists. */
function checkExtraFieldValues(
  findings: Finding[],
  object: string,
  fields: SfField[],
  envVar: string,
): void {
  for (const [name, value] of Object.entries(envJson(envVar))) {
    const f = field(fields, name);
    if (!f) {
      findings.push({
        level: "error",
        object,
        message: `${envVar} sets ${name}, which doesn't exist on ${object}`,
      });
      continue;
    }
    const values = activePicklistValues(f);
    if (values.length > 0 && typeof value === "string" && !values.includes(value)) {
      findings.push({
        level: "error",
        object,
        message:
          `${envVar} sets ${name}="${value}", not a valid value. ` +
          `Valid: ${values.join(" | ")}`,
      });
    } else {
      findings.push({
        level: "ok",
        object,
        message: `${envVar}.${name} accepted`,
      });
    }
  }
}

export async function runPreflight(): Promise<Finding[]> {
  const findings: Finding[] = [];

  const [campaign, account, contact, member] = await Promise.all([
    describeObject("Campaign"),
    describeObject("Account"),
    describeObject("Contact"),
    describeObject("CampaignMember"),
  ]);

  // Campaign
  checkPicklist(
    findings,
    "Campaign",
    campaign.fields,
    "Type",
    process.env.SF_CAMPAIGN_DEFAULT_TYPE,
    "SF_CAMPAIGN_DEFAULT_TYPE",
  );
  checkPicklist(
    findings,
    "Campaign",
    campaign.fields,
    "Status",
    process.env.SF_CAMPAIGN_DEFAULT_STATUS,
    "SF_CAMPAIGN_DEFAULT_STATUS",
  );
  checkRequiredFields(findings, "Campaign", campaign.fields, "SF_CAMPAIGN_EXTRA_FIELDS");

  // Account
  checkPicklist(
    findings,
    "Account",
    account.fields,
    "Type",
    process.env.SF_ACCOUNT_DEFAULT_TYPE,
    "SF_ACCOUNT_DEFAULT_TYPE",
  );
  checkRequiredFields(findings, "Account", account.fields, "SF_ACCOUNT_EXTRA_FIELDS");
  checkExtraFieldValues(findings, "Account", account.fields, "SF_ACCOUNT_EXTRA_FIELDS");

  // Contact
  checkRequiredFields(findings, "Contact", contact.fields, "SF_CONTACT_EXTRA_FIELDS");
  checkExtraFieldValues(findings, "Contact", contact.fields, "SF_CONTACT_EXTRA_FIELDS");

  // CampaignMember.Status is defined per-campaign, so it can't be validated
  // from describe alone — flag it as something to check on a real campaign.
  const memberStatus = field(member.fields, "Status");
  const memberValues = activePicklistValues(memberStatus);
  const configured = process.env.SF_CAMPAIGN_DEFAULT_MEMBER_STATUS ?? "Sent";
  if (memberValues.length && !memberValues.includes(configured)) {
    findings.push({
      level: "warn",
      object: "CampaignMember",
      message:
        `SF_CAMPAIGN_DEFAULT_MEMBER_STATUS="${configured}" isn't in the org-wide list ` +
        `(${memberValues.join(" | ")}). Member statuses are per-campaign, so this may still ` +
        `work on campaigns configured with it — verify with: member-stats --campaign <name>`,
    });
  } else {
    findings.push({
      level: "ok",
      object: "CampaignMember",
      message: `default member status "${configured}" looks valid`,
    });
  }

  return findings;
}
