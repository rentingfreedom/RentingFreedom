// Run the PATCHED Build Nudge jsCode against synthetic input, offline.
import { readFileSync } from "fs";

const js = readFileSync("scripts/_tmp_js3/Build-Nudge.js", "utf8");

const run = (d) => {
  const $ = (name) => {
    if (name !== "Check Nudge Guards") throw new Error("unexpected node ref " + name);
    return { first: () => ({ json: d }) };
  };
  const logs = [];
  const console_ = { log: (...a) => logs.push(a.join(" ")) };
  const fn = new Function("$", "console", js);
  return { out: fn($, console_)[0].json, logs };
};

const SWEEP = (calLink, personId, phone) => {
  const baseOf = (l) => String(l || "").split("?")[0].replace(/^(?!https?:\/\/)/, "https://");
  const digits = String(phone).replace(/\D/g, "");
  const toNumber = digits.length === 10 ? "+1" + digits : "+" + digits;
  return baseOf(calLink) + "?metadata%5Bfub_person_id%5D=" + personId + "&metadata%5Bphone%5D=" + encodeURIComponent(toNumber);
};

const base = {
  event_id: "2013",
  first_name: "Nardiaa",
  property_address: "109 Larkspur Dr",
  cal_link: "cal.com/rentingfreedom/109-larkspur-drive",
  person_id: "2847",
  phone: "18436421103",
  reminder_number: 2,
  days_since_anchor: 2,
  has_phone: true,
  has_email: true,
};

let fails = 0;
const check = (label, cond, detail) => {
  console.log((cond ? "  ok   " : "  FAIL ") + label + (detail ? "  " + detail : ""));
  if (!cond) fails++;
};
const linkOf = (o) => (o.message.match(/https?:\/\/\S+/) || [""])[0];

console.log("\nA. Nardiaa's real case");
{
  const { out } = run({ ...base });
  const link = linkOf(out);
  console.log("   link:", link);
  check("carries fub_person_id", link.includes("metadata%5Bfub_person_id%5D=2847"));
  check("carries phone", link.includes("metadata%5Bphone%5D=%2B18436421103"));
  check("byte-identical to the sweep's link", link === SWEEP(base.cal_link, "2847", base.phone), link === SWEEP(base.cal_link, "2847", base.phone) ? "" : "sweep=" + SWEEP(base.cal_link, "2847", base.phone));
  check("email body carries the same link", out.body.includes(link));
  check("one '?' only", link.split("?").length === 2);
}

console.log("\nB. FUB-formatted phone '(843) 801-2771'");
{
  const { out } = run({ ...base, phone: "(843) 801-2771" });
  const link = linkOf(out);
  console.log("   link:", link);
  check("normalised to +1", link.includes("metadata%5Bphone%5D=%2B18438012771"));
}

console.log("\nC. Email-only lead (no phone)");
{
  const { out, logs } = run({ ...base, phone: "", has_phone: false });
  const link = linkOf(out);
  console.log("   link:", link);
  check("still carries fub_person_id", link.includes("metadata%5Bfub_person_id%5D=2847"));
  check("no empty phone param", !link.includes("metadata%5Bphone%5D"));
  check("no warning logged (person_id present)", !logs.join(" ").includes("WARNING"));
}

console.log("\nD. Column already holds an enriched link");
{
  const { out } = run({ ...base, cal_link: "https://cal.com/rentingfreedom/109-larkspur-drive?metadata%5Bfub_person_id%5D=999" });
  const link = linkOf(out);
  console.log("   link:", link);
  check("no double '?'", link.split("?").length === 2);
  check("stale id replaced", link.includes("fub_person_id%5D=2847") && !link.includes("=999"));
}

console.log("\nE. Neither person_id nor phone — degrade loudly, never crash");
{
  const { out, logs } = run({ ...base, person_id: "", phone: "", has_phone: false });
  const link = linkOf(out);
  console.log("   link:", link, "| logs:", logs.filter((l) => l.includes("WARNING")).join(""));
  check("falls back to the raw column", link === "" || out.message.includes(base.cal_link));
  check("warns", logs.join(" ").includes("WARNING bare cal link"));
}

console.log("\nF. Untouched behaviour");
{
  const { out, logs } = run({ ...base });
  check("greeting still rendered", out.message.startsWith("Hi Nardiaa,"));
  check("property address still rendered", out.message.includes("109 Larkspur Dr"));
  check("subject still built", /109 Larkspur Dr/.test(out.subject));
  check("sent_at still stamped", !!Date.parse(out.sent_at));
  check("original log line intact", logs.some((l) => l.includes("nudge #2") && l.includes("day 2")));
  check("passes through upstream fields", out.event_id === "2013" && out.person_id === "2847");
}

console.log("\nG. Control — the PRE-fix code must fail A");
{
  const pre = readFileSync("scripts/_tmp_js2/5UvuzQwLjCB4D25A__Build_Nudge.js", "utf8");
  const fn = new Function("$", "console", pre);
  const out = fn(() => ({ first: () => ({ json: base }) }), { log: () => {} })[0].json;
  const link = (out.message.match(/\S*cal\.com\S*/) || [""])[0];
  console.log("   pre-fix link:", link);
  check("pre-fix link has NO metadata (assertions are non-vacuous)", !link.includes("metadata"));
}

console.log("\n" + (fails ? `✗ ${fails} FAILED` : "✓ all checks passed"));
process.exitCode = fails ? 1 : 0;
