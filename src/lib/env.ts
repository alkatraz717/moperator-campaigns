/**
 * Env helpers for org-specific field defaults.
 *
 * Orgs bolt required custom fields onto standard objects (Blockaid's Account
 * has a required Status__c, for example). Rather than hard-coding those field
 * names, they're supplied as JSON in the env and merged into every insert.
 */

const cache = new Map<string, Record<string, unknown>>();

export function envJson(name: string): Record<string, unknown> {
  const cached = cache.get(name);
  if (cached) return cached;

  const raw = process.env[name]?.trim();
  if (!raw) {
    cache.set(name, {});
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `${name} must be valid JSON, e.g. ${name}='{"Status__c":"New"}'. Got: ${raw}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON object, e.g. {"Status__c":"New"}`);
  }

  const value = parsed as Record<string, unknown>;
  cache.set(name, value);
  return value;
}

/** Test hook — env is read once and memoised. */
export function clearEnvJsonCache(): void {
  cache.clear();
}
