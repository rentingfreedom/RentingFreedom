import { readFileSync, existsSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
for (const line of readFileSync(envPath, "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}
const H = { "X-N8N-API-KEY": process.env.N8N_API_KEY };
const B = "https://automation.rentingfreedom.com/api/v1";
const w = await (await fetch(`${B}/workflows/5UvuzQwLjCB4D25A`, { headers: H })).json();
for (const n of w.nodes) if (/FUB/i.test(n.name)) console.log(n.name, "|", n.type, "|", JSON.stringify(n.parameters?.url ?? "").slice(0,160));
const g = await (await fetch(`${B}/workflows/gR6FWXMcc08ps8LT`, { headers: H })).json();
const pc = g.nodes.find(n => n.name === "Parse Created Booking");
const js = pc.parameters.jsCode;
console.log("\n=== Parse Created Booking: phone/metadata lines ===");
console.log(js.split("\n").filter(l => /phone|metadata|fub_person/i.test(l)).join("\n"));
const bs = g.nodes.find(n => n.name === "Build Showing Row");
console.log("\n=== Build Showing Row: phone/person lines ===");
console.log(bs.parameters.jsCode.split("\n").filter(l => /phone|person_id|fub/i.test(l)).join("\n"));
