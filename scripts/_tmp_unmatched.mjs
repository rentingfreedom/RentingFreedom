// TEMP read-only: list non-matched Inquiries / Rental Applications rows.
import { createRequire } from "module";
import fs from "fs";
const require = createRequire(import.meta.url);
for (const raw of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const l = raw.trim();
  if (!l || l.startsWith("#")) continue;
  const i = l.indexOf("=");
  if (i > 0) process.env[l.slice(0, i).trim()] = l.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}
const { google } = require("googleapis");
const { GoogleAuth } = require("google-auth-library");
const auth = new GoogleAuth({
  credentials: {
    client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    private_key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
  },
  scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
});
const sheets = google.sheets({ version: "v4", auth });
const spreadsheetId = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
async function tab(n) {
  const r = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${n}!A:ZZ` });
  const rows = r.data.values ?? [];
  const h = rows[0].map((x) => String(x).trim());
  return rows.slice(1).map((row) => Object.fromEntries(h.map((k, i) => [k, row[i] ?? ""])));
}
const norm = (x) => String(x).trim().toLowerCase();
console.log("--- Inquiries not matched ---");
for (const r of (await tab("Inquiries")).filter((r) => norm(r.match_status) !== "matched"))
  console.log([r.inquired_at, r.person_id, r.source, r.match_status, JSON.stringify(r.property_address), r.link_sent].join(" | "));
console.log("--- Rental Applications not matched ---");
for (const r of (await tab("Rental Applications")).filter((r) => norm(r.match_status) !== "matched"))
  console.log([r.received_at, r.person_id, r.applicant_name, r.match_status, JSON.stringify(r.property_address)].join(" | "));
console.log("--- Properties rows matching kitridge/lady ---");
for (const r of (await tab("Properties")).filter((r) => /kitridge|lady/i.test(JSON.stringify(r))))
  console.log(r.street_address, "|", r.property_key, "|", r.status, "|", r.doorloop_property_id, "|", r.cal_event_type_id, "|", r.active);
const dl = { headers: { Authorization: `Bearer ${process.env.DOORLOOP_API_KEY}` } };
for (const ep of ["properties", "units"]) {
  let page = 1, hits = [];
  for (;;) {
    const j = await (await fetch(`https://app.doorloop.com/api/${ep}?page_number=${page}&page_size=50`, dl)).json();
    const d = j.data ?? [];
    hits.push(...d.filter((x) => /kitridge|lady/i.test(JSON.stringify(x))).map((x) => ({ id: x.id, name: x.name, addr: x.address?.street1, active: x.active, property: x.property })));
    if (d.length < 50) break; page++;
  }
  console.log(`--- DoorLoop ${ep} matching ---`, JSON.stringify(hits));
}
