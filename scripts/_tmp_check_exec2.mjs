import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('.env.local','utf8').split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim()]));
const KEY = env.N8N_API_KEY;
const wfId = '3tUbcCzaBqYisAHr';
const r = await fetch(`https://automation.rentingfreedom.com/api/v1/executions?workflowId=${wfId}&limit=1&includeData=true`, { headers: { 'X-N8N-API-KEY': KEY } });
const j = await r.json();
const ex = j.data[0];
console.log('execution id', ex.id, 'status', ex.status, 'startedAt', ex.startedAt);
const runData = ex.data?.resultData?.runData || {};
for (const node of Object.keys(runData)) {
  const out = runData[node][0];
  const items = out?.data?.main?.[0] || [];
  console.log('---', node, 'items=', items.length, 'error=', !!out?.error);
  if (items[0]) {
    const j2 = items[0].json;
    const keep = {};
    for (const k of ['error','status','sid','id','labelIds','message','body']) if (k in j2) keep[k]=j2[k];
    console.log(JSON.stringify(keep).slice(0,300));
  }
  if (out?.error) console.log('ERROR:', JSON.stringify(out.error).slice(0,300));
}
