import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('.env.local','utf8').split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim()]));
const r = await fetch(`https://automation.rentingfreedom.com/api/v1/executions/${process.argv[2]}?includeData=true`,{headers:{'X-N8N-API-KEY':env.N8N_API_KEY}});
const j = await r.json();
const rd = j.data.resultData.runData;
console.log('status=', j.status, ' error=', j.data.resultData.error?.message ?? 'none');
for (const [name, runs] of Object.entries(rd)) {
  const out = runs[0]?.data?.main?.[0];
  console.log(`\n== ${name}  items=${out?.length ?? 0}`);
  if (/New Inquiry Lead|New-Lead|Trash Transition/.test(name)) console.log(JSON.stringify(out?.[0]?.json ?? {}, null, 1).slice(0,900));
}
