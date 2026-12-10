import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim(); if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("="); if (i === -1) continue;
    process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}
const H = { "X-N8N-API-KEY": process.env.N8N_API_KEY };
const B = "https://automation.rentingfreedom.com/api/v1";
mkdirSync("scripts/_tmp_js2", { recursive: true });
for (const [wf, names] of [["5UvuzQwLjCB4D25A", ["Build Nudge","Check Nudge Guards","Find Due Nudges"]], ["UbO0l29GtILMm1sP", ["Check & Build Message"]]]) {
  const w = await (await fetch(`${B}/workflows/${wf}`, { headers: H })).json();
  for (const n of w.nodes) {
    if (!names.includes(n.name)) continue;
    const f = `scripts/_tmp_js2/${wf}__${n.name.replace(/[^\w]+/g, "_")}.js`;
    writeFileSync(f, n.parameters.jsCode ?? "");
    console.log(f, (n.parameters.jsCode ?? "").split("\n").length, "lines");
  }
}
