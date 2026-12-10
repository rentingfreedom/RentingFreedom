import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('.env.local','utf8').split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim()]));
const K = {'X-N8N-API-KEY':env.N8N_API_KEY};
// Every Identity Gate execution we can page back through, mapped to person id.
let url = 'https://automation.rentingfreedom.com/api/v1/executions?workflowId=L13GUyrWbjSJwn8p&limit=250&includeData=true';
const seen = [];
for (let page=0; page<3 && url; page++) {
  const j = await (await fetch(url,{headers:K})).json();
  for (const e of j.data||[]) {
    const gp = e.data?.resultData?.runData?.['FUB - Get Person']?.[0]?.data?.main?.[0]?.[0]?.json || {};
    const p = gp.people?.[0] || gp;
    seen.push({ id: e.id, at: e.startedAt, person: p.id ?? null, stage: p.stage ?? '' });
  }
  url = j.nextCursor ? `https://automation.rentingfreedom.com/api/v1/executions?workflowId=L13GUyrWbjSJwn8p&limit=250&includeData=true&cursor=${j.nextCursor}` : null;
}
console.log('identity-gate executions scanned:', seen.length, ' earliest:', seen[seen.length-1]?.at);
// The two people the Zillow workflow itself created via POST /v1/people.
for (const target of [2649, 2650, 2607, 2656]) {
  const hits = seen.filter(s => s.person === target);
  console.log(`\nperson ${target}: ${hits.length} identity-gate execution(s)`);
  for (const h of hits) console.log(`   ${h.id} ${h.at} stage="${h.stage}"`);
}
