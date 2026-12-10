import { readFileSync, writeFileSync } from "fs";
for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}
const w = await (await fetch("https://automation.rentingfreedom.com/api/v1/workflows/5UvuzQwLjCB4D25A", { headers: { "X-N8N-API-KEY": process.env.N8N_API_KEY } })).json();
const live = w.nodes.find(n => n.name === "Build Nudge").parameters.jsCode;
const local = readFileSync("scripts/_tmp_js3/Build-Nudge.js", "utf8");
console.log("workflow active:", w.active, "| errorWorkflow:", w.settings?.errorWorkflow);
console.log("deployed === tested:", live === local);
writeFileSync("scripts/_tmp_js3/Build-Nudge.js", live);
