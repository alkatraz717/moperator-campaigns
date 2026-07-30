/**
 * Salesforce OAuth. Two server-to-server flows, auto-detected:
 *
 *   client_credentials — client id + secret only. Requires "Enable Client
 *                        Credentials Flow" on the Connected App plus a Run As
 *                        user. Nothing to mint up front, nothing to rotate.
 *   refresh_token      — client id + secret + a refresh token from
 *                        `npm run sf -- login`. Acts as the user who authorised.
 *
 * Detection: a refresh token in the env wins; otherwise client_credentials.
 * Override with SALESFORCE_AUTH_FLOW.
 *
 * Access tokens are minted on demand and cached in memory for the life of the
 * process. When a request returns 401 INVALID_SESSION_ID, `client.ts` calls
 * `invalidateAccessToken()` and retries once, forcing a fresh token.
 */

import "dotenv/config";

export interface SfSession {
  accessToken: string;
  instanceUrl: string;
}

export class SalesforceAuthError extends Error {
  constructor(
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "SalesforceAuthError";
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new SalesforceAuthError(
      `Missing required env var ${name}. Copy .env.example to .env and fill it in.`,
    );
  }
  return value;
}

export function loginUrl(): string {
  return (
    process.env.SALESFORCE_LOGIN_URL?.replace(/\/+$/, "") ??
    "https://login.salesforce.com"
  );
}

export function apiVersion(): string {
  const v = process.env.SALESFORCE_API_VERSION ?? "v62.0";
  return v.startsWith("v") ? v : `v${v}`;
}

let cached: SfSession | null = null;
let inFlight: Promise<SfSession> | null = null;
let envSeedConsumed = false;

/**
 * Seed the cache from env on first use, so a hand-set access token is honoured.
 * Only ever used once — after a 401 we must NOT hand back the same stale token,
 * or we'd loop. From then on tokens come from the refresh flow.
 */
function seedFromEnv(): SfSession | null {
  if (envSeedConsumed) return null;
  const accessToken = process.env.SALESFORCE_ACCESS_TOKEN;
  const instanceUrl = process.env.SALESFORCE_INSTANCE_URL;
  if (accessToken && instanceUrl) {
    envSeedConsumed = true;
    return {
      accessToken,
      instanceUrl: instanceUrl.replace(/\/+$/, ""),
    };
  }
  return null;
}

export type AuthFlow = "refresh_token" | "client_credentials";

export function authFlow(): AuthFlow {
  const explicit = process.env.SALESFORCE_AUTH_FLOW;
  if (explicit === "refresh_token" || explicit === "client_credentials") {
    return explicit;
  }
  return process.env.SALESFORCE_REFRESH_TOKEN
    ? "refresh_token"
    : "client_credentials";
}

/**
 * Host to hit for tokens. The client credentials flow must go to the org's My
 * Domain host, not login.salesforce.com — Salesforce rejects it otherwise.
 */
function tokenHost(flow: AuthFlow): string {
  if (flow === "client_credentials") {
    const instance = process.env.SALESFORCE_INSTANCE_URL?.replace(/\/+$/, "");
    if (instance) return instance;
    if (/login\.salesforce\.com|test\.salesforce\.com/.test(loginUrl())) {
      throw new SalesforceAuthError(
        "The client credentials flow needs your org's My Domain host. Set SALESFORCE_INSTANCE_URL " +
          "(e.g. https://yourorg.my.salesforce.com) or point SALESFORCE_LOGIN_URL at it.",
      );
    }
  }
  return loginUrl();
}

export async function refreshSession(): Promise<SfSession> {
  const flow = authFlow();

  const body = new URLSearchParams(
    flow === "client_credentials"
      ? {
          grant_type: "client_credentials",
          client_id: requiredEnv("SALESFORCE_CLIENT_ID"),
          client_secret: requiredEnv("SALESFORCE_CLIENT_SECRET"),
        }
      : {
          grant_type: "refresh_token",
          refresh_token: requiredEnv("SALESFORCE_REFRESH_TOKEN"),
          client_id: requiredEnv("SALESFORCE_CLIENT_ID"),
          client_secret: requiredEnv("SALESFORCE_CLIENT_SECRET"),
        },
  );

  const res = await fetch(`${tokenHost(flow)}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const raw = await res.text();
  let data: Record<string, string>;
  try {
    data = JSON.parse(raw) as Record<string, string>;
  } catch {
    throw new SalesforceAuthError(
      `Token endpoint returned non-JSON (HTTP ${res.status})`,
      raw.slice(0, 500),
    );
  }

  if (!res.ok || data.error) {
    // Common causes:
    //   invalid_grant  — refresh token revoked, or wrong login host
    //                    (login.salesforce.com vs test.salesforce.com)
    //   invalid_client — in client_credentials mode, usually means the flow
    //                    isn't enabled on the Connected App or no Run As user
    //                    is set
    const hint =
      flow === "client_credentials" && data.error === "invalid_client"
        ? " — check 'Enable Client Credentials Flow' is ticked on the Connected App and a Run As user is selected"
        : "";
    throw new SalesforceAuthError(
      `OAuth ${flow} failed: ${data.error ?? res.status} — ${
        data.error_description ?? "no description"
      }${hint}`,
      data,
    );
  }

  const accessToken = data.access_token;
  const instanceUrl =
    data.instance_url ?? process.env.SALESFORCE_INSTANCE_URL ?? "";

  if (!accessToken || !instanceUrl) {
    throw new SalesforceAuthError(
      "Token response missing access_token or instance_url",
      data,
    );
  }

  cached = { accessToken, instanceUrl: instanceUrl.replace(/\/+$/, "") };
  return cached;
}

export async function getSession(): Promise<SfSession> {
  if (cached) return cached;

  const seeded = seedFromEnv();
  if (seeded) {
    cached = seeded;
    return cached;
  }

  // Collapse concurrent refreshes into one token request.
  if (!inFlight) {
    inFlight = refreshSession().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

export function invalidateAccessToken(): void {
  cached = null;
}

// ─── One-time interactive login (used by `npm run sf -- login`) ───────────────

export function redirectUri(): string {
  return (
    process.env.SALESFORCE_REDIRECT_URI ?? "http://localhost:1717/callback"
  );
}

export function authorizeUrl(): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: requiredEnv("SALESFORCE_CLIENT_ID"),
    redirect_uri: redirectUri(),
    scope: "api refresh_token offline_access",
    prompt: "login consent",
  });
  return `${loginUrl()}/services/oauth2/authorize?${params.toString()}`;
}

export async function exchangeCodeForTokens(code: string): Promise<{
  accessToken: string;
  refreshToken: string;
  instanceUrl: string;
}> {
  const res = await fetch(`${loginUrl()}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: requiredEnv("SALESFORCE_CLIENT_ID"),
      client_secret: requiredEnv("SALESFORCE_CLIENT_SECRET"),
      redirect_uri: redirectUri(),
    }),
  });

  const data = (await res.json()) as Record<string, string>;
  if (!res.ok || data.error) {
    throw new SalesforceAuthError(
      `Code exchange failed: ${data.error ?? res.status} — ${
        data.error_description ?? ""
      }`,
      data,
    );
  }
  if (!data.refresh_token) {
    throw new SalesforceAuthError(
      "No refresh_token in response. Add the 'refresh_token, offline_access' scope to your Connected App.",
      data,
    );
  }
  return {
    accessToken: data.access_token!,
    refreshToken: data.refresh_token,
    instanceUrl: (data.instance_url ?? "").replace(/\/+$/, ""),
  };
}
