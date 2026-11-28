import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('.env.local','utf8').split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim()]));
const H = { Authorization:'Basic '+Buffer.from(env.FUB_API_KEY+':').toString('base64'), 'X-System':'RentingFreedom','X-System-Key':'55e05a4d42e692a05db7be23f2178e04','Content-Type':'application/json' };
const B='https://api.followupboss.com/v1';
const cmd = process.argv[2];
if (cmd === 'create') {
  const r = await fetch(B+'/people',{method:'POST',headers:H,body:JSON.stringify({source:'RF Automation Test',firstName:'Test',lastName:'NewLeadAlert',stage:'Tenant Still Looking For Rental'})});
  const j = await r.json(); console.log(r.status, 'id=',j.id,'stage=',j.stage,'phones=',JSON.stringify(j.phones));
} else if (cmd === 'move') {
  const id = process.argv[3];
  const r = await fetch(`${B}/people/${id}`,{method:'PUT',headers:H,body:JSON.stringify({stage:'Tenant Inquiry Lead (Do Not Contact)'})});
  const j = await r.json(); console.log(r.status,'stage=',j.stage);
} else if (cmd === 'show') {
  const id = process.argv[3];
  const r = await fetch(`${B}/people/${id}?fields=allFields`,{headers:H});
  const j = await r.json(); console.log('stage=',j.stage,'cache=',j.customTrashGateLastStage,'phones=',JSON.stringify(j.phones),'created=',j.created);
} else if (cmd === 'delete') {
  const r = await fetch(`${B}/people/${process.argv[3]}`,{method:'DELETE',headers:H});
  console.log('delete', r.status);
}
