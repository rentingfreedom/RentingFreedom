import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('.env.local','utf8').split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim()]));
const H = { Authorization:'Basic '+Buffer.from(env.FUB_API_KEY+':').toString('base64'), 'X-System':'RentingFreedom','X-System-Key':'55e05a4d42e692a05db7be23f2178e04','Content-Type':'application/json' };
const id = process.argv[2];
const r = await fetch(`https://api.followupboss.com/v1/people/${id}`,{method:'PUT',headers:H,body:JSON.stringify({background:'touch '+new Date().toISOString()})});
const j = await r.json();
console.log(id, r.status, 'stage=',j.stage,'cache=',j.customTrashGateLastStage,'phones=',JSON.stringify(j.phones));
