import {guestThemeAccess,publishedGuestTheme} from './lib/restaurant-theme-access.mjs';
import {createHash, randomBytes} from 'node:crypto';

// Guest restaurant API. No service_role secret: Netlify uses the
// publishable (anon) key and Supabase SECURITY DEFINER RPCs
// (supabase/migrations/20261223180000_qr_rpc_no_service_role.sql)
// validate and perform every read/write.
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'}});
const text=(v,n=2000)=>String(v??'').trim().slice(0,n);
const hash=v=>createHash('sha256').update(v).digest('hex');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const USER_ERRORS=/not published|rating|loyalty|first name|card not found|invalid event/i;
export default async function handler(req) {
 try {
  if(req.method!=='POST') return json({error:'Use POST'},405);
  const origin=req.headers.get('origin');
  if(origin && origin!==new URL(req.url).origin) return json({error:'Invalid origin'},403);
  const raw=await req.text(); if(raw.length>12000) return json({error:'Request too large'},413);
  let b;try {b=JSON.parse(raw);}catch{return json({error:'Invalid request'},400);}
  if(!b || typeof b!=='object' || Array.isArray(b)) return json({error:'Invalid request'},400);
  const env=k=>typeof Netlify!=='undefined'?Netlify.env.get(k):process.env[k];
  const url=env('SUPABASE_URL'),key=env('SUPABASE_PUBLISHABLE_KEY')||env('SUPABASE_ANON_KEY');
  if(!url||!key) return json({error:'Restaurant service is not configured'},503);
  async function rpc(name,args){
   const r=await fetch(`${url}/rest/v1/rpc/${name}`,{method:'POST',
    headers:{apikey:key,'content-type':'application/json'},
    body:JSON.stringify(args),signal:AbortSignal.timeout(10000)});
   const data=await r.json().catch(()=>null);
   if(!r.ok){
    const msg=data?.message||'';
    if(r.status===404||/PGRST202|Could not find the function/i.test(JSON.stringify(data||{})))
     throw Object.assign(new Error('Restaurant setup pending: run supabase/migrations/20261223180000_qr_rpc_no_service_role.sql in Supabase SQL Editor.'),{status:503});
    if(USER_ERRORS.test(msg)) throw Object.assign(new Error(msg),{status:400});
    throw new Error(`Database request failed (${r.status}) ${msg}`.slice(0,300));
   }
   return data;
  }
  if(b.action==='venue'){
   if(!/^[a-z0-9][a-z0-9-]{2,59}$/.test(b.slug||''))return json({error:'Invalid restaurant link'},400);
   const {venue,theme_requests}=await rpc('qr_public_venue',{p_slug:b.slug,p_record_scan:true});
   venue.theme=publishedGuestTheme(venue.theme,guestThemeAccess(theme_requests,venue.id));
   return json({venue});
  }
  if(!uuid.test(b.venue_id||'')) return json({error:'Invalid restaurant'},400);
  if(b.action==='feedback'){
   if(!Number.isInteger(b.rating)||b.rating<1||b.rating>5) return json({error:'Choose a rating from 1 to 5'},400);
   for(const x of ['food','service'])if(b[x]!=null&&(!Number.isInteger(b[x])||b[x]<1||b[x]>5))return json({error:'Invalid rating'},400);
   return json(await rpc('qr_submit_feedback',{p_venue_id:b.venue_id,p_rating:b.rating,p_food:b.food??null,p_service:b.service??null,p_message:text(b.message),p_name:text(b.name,100)}));
  }
  if(b.action==='join'){
   const name=text(b.name,100);if(!name)return json({error:'Enter your first name'},400);
   const token=randomBytes(32).toString('hex');
   const {card}=await rpc('qr_join_loyalty',{p_venue_id:b.venue_id,p_name:name,p_token_hash:hash(token)});
   return json({card,token});
  }
  if(b.action==='card'){
   if(!/^[a-f0-9]{64}$/.test(b.token||''))return json({error:'Invalid loyalty card'},400);
   return json(await rpc('qr_get_card',{p_venue_id:b.venue_id,p_token_hash:hash(b.token)}));
  }
  if(b.action==='event'){
   if(!['menu','wifi','loyalty','review'].includes(b.event))return json({error:'Invalid event'},400);
   return json(await rpc('qr_record_event',{p_venue_id:b.venue_id,p_event:b.event}));
  }
  return json({error:'Unknown action'},400);
 } catch(e){
  if(!e.status)console.error('Restaurant API error:',e.message);
  return json({error:e.status?e.message:'Unable to complete this request. Please try again.'},e.status||500);
 }
}
export const config={path:'/api/restaurant',method:['GET','POST'],rateLimit:{action:'rate_limit',aggregateBy:['ip','domain'],windowSize:60,windowLimit:60}};
