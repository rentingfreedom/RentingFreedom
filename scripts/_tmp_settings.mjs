import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('.env.local','utf8').split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim()]));
const r = await fetch(`https://automation.rentingfreedom.com/api/v1/executions/15315?includeData=true`,{headers:{'X-N8N-API-KEY':env.N8N_API_KEY}});
const j = await r.json();
const rows = j.data.resultData.runData['Read Settings'][0].data.main[0].map(i=>i.json);
console.log('rows=',rows.length);
for (const row of rows) if (/phone|from_number/i.test(row.key||'')) console.log(` ${row.key} = ${row.value}`);
