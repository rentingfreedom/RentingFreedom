import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('.env.local','utf8').split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim()]));
const KEY = env.N8N_API_KEY;
const r = await fetch(`https://automation.rentingfreedom.com/api/v1/executions?workflowId=L13GUyrWbjSJwn8p&limit=20&includeData=true`,{headers:{'X-N8N-API-KEY':KEY}});
const j = await r.json();
for (const e of j.data||[]) {
  const rd = e.data?.resultData?.runData || {};
  const gp = rd['FUB - Get Person']?.[0]?.data?.main?.[0]?.[0]?.json || {};
  const person = gp.people?.[0] || gp;
  const w = rd['Trash Transition Watcher']?.[0]?.data?.main?.[0]?.[0]?.json || {};
  const cg = rd['Check Guards']?.[0]?.data?.main?.[0]?.[0]?.json || {};
  console.log(`${e.id} ${e.startedAt} ${e.status} | person=${person.id ?? '?'} ${person.name ?? ''} stage="${person.stage ?? ''}" | watcher=${w.reason ?? (w.needs_write?'WRITE':'')} | guards=${cg.reason ?? ''}`);
}
