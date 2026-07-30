/**
 * In-memory fake Salesforce REST API — enough of /query, /sobjects and
 * /composite/sobjects to exercise the whole campaign + member flow without
 * touching a real org. Used by test/smoke.sh.
 *
 *   node test/mock-salesforce.mjs 3717
 */

import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 3717);
let seq = 0;
const newId = (prefix) =>
  `${prefix}${String(++seq).padStart(15, "0")}`.slice(0, 18);

const db = {
  Campaign: [],
  Account: [
    { Id: newId("001"), Name: "Acme", Website: "https://acme.com" },
    { Id: newId("001"), Name: "Beta Labs", Website: "https://beta.io" },
  ],
  Contact: [
    { Id: newId("003"), Email: "alice@acme.com", FirstName: "Alice", LastName: "Adams" },
  ],
  Lead: [
    {
      Id: newId("00Q"),
      Email: "bob@beta.io",
      FirstName: "Bob",
      LastName: "Brown",
      Company: "Beta",
      IsConverted: false,
    },
    {
      Id: newId("00Q"),
      Email: "zombie@old.io",
      LastName: "Zombie",
      Company: "Old",
      IsConverted: true,
    },
  ],
  CampaignMember: [],
};

const json = (res, code, body) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

const inList = (soql) => {
  const m = soql.match(/IN\s*\(([^)]*)\)/i);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((s) => s.trim().replace(/^'|'$/g, "").replace(/\\'/g, "'"))
    .filter(Boolean);
};

const eqValue = (soql, field) => {
  const m = soql.match(new RegExp(`${field}\\s*=\\s*'([^']*)'`, "i"));
  return m ? m[1].replace(/\\'/g, "'") : null;
};

function runQuery(soql) {
  const from = (soql.match(/FROM\s+(\w+)/i) ?? [])[1];

  // Aggregate: SELECT Status, COUNT(Id) FROM CampaignMember ... GROUP BY Status
  if (/COUNT\(/i.test(soql) && from === "CampaignMember") {
    const campaignId = eqValue(soql, "CampaignId");
    const rows = db.CampaignMember.filter((m) => m.CampaignId === campaignId);
    if (/GROUP BY\s+Status/i.test(soql)) {
      const counts = new Map();
      for (const r of rows) counts.set(r.Status, (counts.get(r.Status) ?? 0) + 1);
      return [...counts].map(([Status, expr0]) => ({ Status, expr0 }));
    }
    return [{ expr0: rows.length }];
  }

  if (from === "Campaign") {
    const byId = eqValue(soql, "Id");
    const byName = eqValue(soql, "Name");
    const like = (soql.match(/Name\s+LIKE\s+'%([^%']*)%'/i) ?? [])[1];
    let rows = db.Campaign;
    if (byId) rows = rows.filter((c) => c.Id === byId);
    else if (byName) rows = rows.filter((c) => c.Name === byName);
    else if (like)
      rows = rows.filter((c) =>
        c.Name.toLowerCase().includes(like.toLowerCase()),
      );
    return rows;
  }

  if (from === "Account") {
    const byName = eqValue(soql, "Name");
    const names = inList(soql).map((n) => n.toLowerCase());
    // Website LIKE '%domain%' (possibly several OR'd together)
    const domains = [...soql.matchAll(/Website\s+LIKE\s+'%([^%']*)%'/gi)].map(
      (m) => m[1].toLowerCase(),
    );

    if (byName) return db.Account.filter((a) => a.Name === byName);
    if (names.length)
      return db.Account.filter((a) => names.includes(a.Name.toLowerCase()));
    if (domains.length)
      return db.Account.filter((a) =>
        domains.some((d) => (a.Website ?? "").toLowerCase().includes(d)),
      );
    return db.Account;
  }

  if (from === "Contact") {
    const emails = inList(soql).map((e) => e.toLowerCase());
    return db.Contact.filter((c) => emails.includes((c.Email ?? "").toLowerCase()));
  }

  if (from === "Lead") {
    const emails = inList(soql).map((e) => e.toLowerCase());
    const excludeConverted = /IsConverted\s*=\s*false/i.test(soql);
    return db.Lead.filter(
      (l) =>
        emails.includes((l.Email ?? "").toLowerCase()) &&
        (!excludeConverted || !l.IsConverted),
    );
  }

  if (from === "CampaignMember") {
    const campaignId = eqValue(soql, "CampaignId");
    const status = eqValue(soql, "Status");
    let rows = db.CampaignMember.filter((m) => m.CampaignId === campaignId);
    if (status) rows = rows.filter((m) => m.Status === status);
    if (/ContactId\s*!=\s*null/i.test(soql)) rows = rows.filter((m) => m.ContactId);
    if (/LeadId\s*!=\s*null/i.test(soql)) rows = rows.filter((m) => m.LeadId);
    return rows;
  }

  return [];
}

function hydrateMember(m) {
  const person =
    (m.ContactId && db.Contact.find((c) => c.Id === m.ContactId)) ||
    (m.LeadId && db.Lead.find((l) => l.Id === m.LeadId)) ||
    {};
  const account = person.AccountId
    ? db.Account.find((a) => a.Id === person.AccountId)
    : null;
  return {
    ...m,
    Email: person.Email ?? null,
    FirstName: person.FirstName ?? null,
    LastName: person.LastName ?? null,
    Title: person.Title ?? null,
    CompanyOrAccount: account?.Name ?? person.Company ?? null,
    Type: m.ContactId ? "Contact" : "Lead",
  };
}

createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  const path = url.pathname;

  // Token endpoint — pretend to be login.salesforce.com so the refresh path
  // can be exercised end to end.
  if (path === "/services/oauth2/token") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const form = new URLSearchParams(raw);
      if (!form.get("client_id") || !form.get("client_secret")) {
        return json(res, 400, {
          error: "invalid_client",
          error_description: "missing client credentials",
        });
      }
      if (form.get("grant_type") === "refresh_token" && !form.get("refresh_token")) {
        return json(res, 400, {
          error: "invalid_grant",
          error_description: "expired access/refresh token",
        });
      }
      process.stderr.write(`mock: issued a fresh access token\n`);
      return json(res, 200, {
        access_token: "mock-token-refreshed",
        instance_url: `http://localhost:${port}`,
        token_type: "Bearer",
        ...(form.get("grant_type") === "authorization_code"
          ? { refresh_token: "mock-refresh-token" }
          : {}),
      });
    });
    return;
  }

  const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/, "");
  // "expired-token" simulates a stale access token so the 401 → refresh →
  // retry path in client.ts gets exercised.
  if (!bearer || bearer === "expired-token") {
    return json(res, 401, [
      { message: "Session expired or invalid", errorCode: "INVALID_SESSION_ID" },
    ]);
  }

  if (path === "/services/oauth2/userinfo") {
    return json(res, 200, {
      user_id: "005MOCK",
      organization_id: "00DMOCK",
      preferred_username: "agent@mock.example",
      name: "Mock Service User",
    });
  }

  // Test-only introspection so smoke.sh can assert on what was written.
  if (path === "/__debug") {
    return json(res, 200, {
      counts: Object.fromEntries(
        Object.entries(db).map(([k, v]) => [k, v.length]),
      ),
      Contact: db.Contact,
      Account: db.Account,
      Lead: db.Lead,
    });
  }

  // Describe — shaped to mirror Blockaid's real org so preflight can be tested:
  // Campaign.Type has no plain "Event", and Account.Status__c is required.
  const describe = path.match(/\/sobjects\/(\w+)\/describe$/);
  if (describe) {
    const f = (name, over = {}) => ({
      name,
      label: name,
      type: "string",
      custom: name.endsWith("__c"),
      createable: true,
      nillable: true,
      defaultedOnCreate: false,
      ...over,
    });
    const picklist = (name, values, over = {}) =>
      f(name, {
        type: "picklist",
        picklistValues: values.map((v) => ({ value: v, label: v, active: true })),
        ...over,
      });
    const checkbox = (name) =>
      f(name, { type: "boolean", nillable: false, defaultedOnCreate: true });

    const schema = {
      Campaign: [
        f("Name", { nillable: false, defaultedOnCreate: false }),
        picklist("Type", [
          "Event - Industry",
          "Event - Blockaid",
          "Webinar",
          "Demo request",
          "Other",
        ]),
        picklist("Status", ["In Progress", "Completed", "Aborted", "Planned"]),
        f("StartDate", { type: "date" }),
        f("Description", { type: "textarea" }),
        checkbox("IsActive"),
      ],
      Account: [
        f("Name", { nillable: false, defaultedOnCreate: false }),
        f("Website", { type: "url" }),
        picklist("Type", ["Prospect", "Customer", "Partner", "Investor", "Other"]),
        picklist(
          "Status__c",
          ["New", "Prospecting", "Working", "Qualified", "Nurture", "Disqualified"],
          { nillable: false, defaultedOnCreate: false },
        ),
        checkbox("Target_Account__c"),
      ],
      Contact: [
        f("LastName", { nillable: false, defaultedOnCreate: false }),
        f("FirstName"),
        f("Email", { type: "email" }),
        f("AccountId", { type: "reference" }),
        f("Title"),
        f("Phone", { type: "phone" }),
        picklist("LeadSource", ["Trade Show", "Webinar", "Website", "Other"]),
        picklist("Latest_source__c", ["Conference", "Event", "Demo request"]),
        checkbox("Do_Not_Contact__c"),
      ],
      CampaignMember: [
        f("CampaignId", { type: "reference", nillable: false, defaultedOnCreate: false }),
        f("ContactId", { type: "reference" }),
        f("LeadId", { type: "reference" }),
        picklist("Status", ["Sent", "Responded"]),
      ],
    };

    const fields = schema[describe[1]];
    if (!fields) return json(res, 404, [{ message: `no describe for ${describe[1]}` }]);
    return json(res, 200, { name: describe[1], fields });
  }

  if (path.endsWith("/query")) {
    const soql = url.searchParams.get("q") ?? "";
    let records = runQuery(soql);
    if (/FROM\s+CampaignMember/i.test(soql) && !/COUNT\(/i.test(soql)) {
      records = records.map(hydrateMember);
    }
    return json(res, 200, { totalSize: records.length, done: true, records });
  }

  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const payload = body ? JSON.parse(body) : {};

    // Single create: POST /sobjects/<Object>
    const single = path.match(/\/sobjects\/(\w+)\/?$/);
    if (single && req.method === "POST") {
      const sobject = single[1];
      const prefix = { Campaign: "701", Lead: "00Q", Contact: "003", CampaignMember: "00v", Account: "001" }[sobject] ?? "000";
      const record = { Id: newId(prefix), ...payload };
      (db[sobject] ??= []).push(record);
      return json(res, 201, { id: record.Id, success: true, errors: [] });
    }

    // Collection create: POST /composite/sobjects
    if (path.endsWith("/composite/sobjects") && req.method === "POST") {
      const results = payload.records.map((r) => {
        const sobject = r.attributes.type;
        const { attributes, ...fields } = r;

        if (sobject === "CampaignMember") {
          const dupe = db.CampaignMember.find(
            (m) =>
              m.CampaignId === fields.CampaignId &&
              ((fields.ContactId && m.ContactId === fields.ContactId) ||
                (fields.LeadId && m.LeadId === fields.LeadId)),
          );
          if (dupe) {
            return {
              id: null,
              success: false,
              errors: [
                {
                  message: "Already a campaign member.",
                  statusCode: "DUPLICATE_VALUE",
                },
              ],
            };
          }
        }

        if (sobject === "Lead" && !fields.Company) {
          return {
            id: null,
            success: false,
            errors: [
              { message: "Required fields are missing: [Company]", statusCode: "REQUIRED_FIELD_MISSING" },
            ],
          };
        }

        if (sobject === "Contact" && !fields.LastName) {
          return {
            id: null,
            success: false,
            errors: [
              { message: "Required fields are missing: [LastName]", statusCode: "REQUIRED_FIELD_MISSING" },
            ],
          };
        }

        const prefix = { Lead: "00Q", CampaignMember: "00v", Contact: "003", Account: "001" }[sobject] ?? "000";
        const record = {
          Id: newId(prefix),
          CreatedDate: new Date().toISOString(),
          HasResponded: false,
          FirstRespondedDate: null,
          ContactId: null,
          LeadId: null,
          ...fields,
        };
        (db[sobject] ??= []).push(record);
        return { id: record.Id, success: true, errors: [] };
      });
      return json(res, 200, results);
    }

    return json(res, 404, [{ message: `mock: no route for ${req.method} ${path}` }]);
  });
}).listen(port, () => {
  process.stderr.write(`mock salesforce listening on http://localhost:${port}\n`);
});
