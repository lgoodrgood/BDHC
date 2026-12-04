'use strict';
(()=>{
 const $=id=>document.getElementById(id), message=t=>$('authMessage').textContent=t;
 if(!window.supabase){message('Could not load the authentication library. Check your connection and reload.');return}
 const linkType=new URLSearchParams(location.hash.slice(1)).get('type')||new URLSearchParams(location.search).get('type');
 const sb=window.supabase.createClient(ATLAS_CONFIG.url,ATLAS_CONFIG.key,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true},global:{fetch:(url,options)=>fetch(url,{...options,cache:'no-store'})}});
 const redirect=location.origin+location.pathname;
 let active=false,loading=false,recovery=false, urls=[], initialUser=null;
 const fail=e=>{throw Error(e?.message||String(e))};
 function gate(title,detail,mode='login'){$('authTitle').textContent=title;message(detail);$('loginForm').hidden=mode!=='login';$('passwordForm').hidden=mode!=='password';$('gateSignout').hidden=mode==='login';$('atlas').hidden=true;$('authGate').hidden=false}
 function clear(){ $('atlas').hidden=true; $('atlas').replaceChildren(); urls.forEach(URL.revokeObjectURL);urls=[];window.EAGLE_DATA=null;window.ATLAS_CLOUD=null; }
 async function logout(){try{const {error}=await sb.auth.signOut({scope:'local'});if(error)fail(error);clear();location.replace(redirect)}catch(e){message('Sign out failed: '+e.message);alert('Sign out failed: '+e.message)}}
 $('gateSignout').onclick=logout;$('signoutBtn').onclick=logout;
 $('loginForm').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('[type=submit]');b.disabled=true;message('Signing in…');try{const {data,error}=await sb.auth.signInWithPassword({email:$('loginEmail').value.trim(),password:$('loginPassword').value});if(error)fail(error);$('loginPassword').value='';await enter(data.session)}catch(err){message(err.message)}finally{b.disabled=false}};
 $('forgotBtn').onclick=async()=>{
  const email=$('loginEmail').value.trim(), button=$('forgotBtn');
  if(!email||!$('loginEmail').checkValidity()){message('Enter a valid email address first.');$('loginEmail').focus();return}
  const original=button.textContent;button.disabled=true;button.textContent='Sending…';message('Requesting a password reset email from Supabase…');
  const slow=setTimeout(()=>message('Still waiting for Supabase. Check your connection and Authentication logs if this persists.'),10000);
  try{const {error}=await sb.auth.resetPasswordForEmail(email,{redirectTo:redirect});if(error)fail(error);message('Reset request accepted. If your account is eligible, check your inbox and spam folder.')}catch(e){message('Password reset failed: '+(e?.message||String(e)));console.error('Atlas password reset failed:',e)}finally{clearTimeout(slow);button.disabled=false;button.textContent=original}
 };
 $('passwordForm').onsubmit=async e=>{e.preventDefault();try{const {error}=await sb.auth.updateUser({password:$('newPassword').value});if(error)fail(error);$('newPassword').value='';recovery=false;location.replace(redirect)}catch(e){message(e.message)}};
 const download=async name=>{const {data,error}=await sb.storage.from('eagle-lake-private').download(name);if(error)fail(error);return data};
 async function enter(session){
  if(!session||active||loading||recovery)return;
  loading=true;gate('Opening atlas','Checking camp membership…','wait');
  try{
   const {data:userData,error:userError}=await sb.auth.getUser();if(userError)fail(userError);const user=userData.user; if(!user)throw Error('No authenticated user.');
   const {data:member,error:memberError}=await sb.from('atlas_members').select('user_id,role,display_name').eq('user_id',user.id).maybeSingle();if(memberError)fail(memberError);if(!member){gate('Access pending','Your account is not approved for this camp. Ask the administrator to enable your membership.','wait');return}
   initialUser=user.id;
   const names={};const {data:members,error:membersError}=await sb.from('atlas_members').select('user_id,display_name');if(membersError)fail(membersError);members.forEach(m=>names[m.user_id]=m.display_name);
   const list=async()=>{const {data:membership,error:membershipError}=await sb.from('atlas_members').select('user_id').eq('user_id',user.id).maybeSingle();if(membershipError)fail(membershipError);if(!membership){clear();location.replace(redirect);throw Error('Membership revoked')}let result=[];for(let start=0;;start+=500){const {data,error}=await sb.from('atlas_hunts').select('*').order('id').range(start,start+499);if(error)fail(error);result.push(...data);if(data.length<500)return result}};
   const listStandNames=async()=>{
    const {data,error}=await sb.from('atlas_stand_names').select('stand_id,name');
    if(error?.code==='PGRST205')return null;
    if(error)fail(error);
    return data;
   };
   const writeStandName=async(stand_id,name)=>{
    const {data,error}=await sb.from('atlas_stand_names').upsert({stand_id,name},{onConflict:'stand_id'}).select('stand_id,name').single();
    if(error)fail(error);
    return data;
   };
   const payload=r=>({stand:r.stand,species:r.species,date:r.date,type:r.type,...(r.hours === undefined ? {} : {hours:r.hours}),seen:r.seen,harvest:r.harvest,notes:r.notes,outcome:r.outcome??null});
   const write=async(r,edit)=>{const query=edit?sb.from('atlas_hunts').update(payload(r)).eq('id',r.id):sb.from('atlas_hunts').insert({...payload(r),id:r.id,owner_id:user.id});const {data,error}=await query.select('*').single();if(error)fail(error);return data};
   const remove=async id=>{const {data,error}=await sb.from('atlas_hunts').delete().eq('id',id).select('id').single();if(error)fail(error);return data};
   const importNew=async records=>{let added=0;const unique=[...new Map(records.map(r=>[r.id,r])).values()];for(let i=0;i<unique.length;i+=100){const batch=unique.slice(i,i+100).map(r=>({...payload(r),id:r.id,owner_id:user.id}));const {data,error}=await sb.from('atlas_hunts').upsert(batch,{onConflict:'id',ignoreDuplicates:true}).select('id');if(error)throw Error(`Imported ${added} records before error: ${error.message}. Refresh before retrying.`);added+=data.length}return added};
   message('Loading private map and shared hunt records…');
   const assets={};const [mapBlob,initialLogs,initialStandNames]=await Promise.all([download('map-data.json'),list(),listStandNames(),...['terrain.png','deer_rut.png','black_bear_fall.png','method.txt','stand_rankings.csv'].map(async name=>{const blob=await download(name);const mime=name.endsWith('.png')?'image/png':name.endsWith('.csv')?'text/csv':'text/plain';assets[name]=URL.createObjectURL(new Blob([blob],{type:mime}));urls.push(assets[name])})]);
   const map=JSON.parse(await mapBlob.text());if(!Array.isArray(map.stands)||![20,21].includes(map.stands.length))throw Error('Unexpected map data.');if(map.modelVersion!==4||!map.propertyBoundary?.path)throw Error('V4 private map data required. Replace map-data.json in private storage.');
   window.EAGLE_DATA=map;window.ATLAS_CLOUD={user,role:member.role,names,assets,initialLogs,initialStandNames,list,listStandNames,writeStandName,write,remove,importNew};
   $('accountLabel').textContent=`${member.display_name} · ${member.role}`;$('authGate').hidden=true;$('atlas').hidden=false;
   await new Promise((resolve,reject)=>{const s=document.createElement('script');s.src='app.js?v=trail-connectors-1';s.onload=resolve;s.onerror=()=>reject(Error('Could not load atlas application'));document.body.append(s)});active=true;
   window.addEventListener('focus',()=>window.atlasRefresh?.());
  }catch(e){urls.forEach(URL.revokeObjectURL);urls=[];gate('Atlas unavailable',e.message+' Check database setup, private files and membership.','wait')}finally{loading=false}
 }
 // Auth callback stays synchronous to avoid re-entering Supabase's session lock.
 sb.auth.onAuthStateChange((event,session)=>{
  if(event==='PASSWORD_RECOVERY'||(event==='SIGNED_IN'&&linkType==='invite')){recovery=true;gate('Set your password','Choose a password of at least 12 characters.','password');return}
  if(event==='SIGNED_OUT'){if(active||loading){clear();location.replace(redirect)}else gate('Sign in','Invitation-only access for camp members.');return}
  if(session&&initialUser&&session.user.id!==initialUser){clear();location.replace(redirect);return}
  if(session&&(event==='INITIAL_SESSION'||event==='SIGNED_IN'))setTimeout(()=>enter(session),0);
 });
 // Capture the invite/recovery intent before auth initialization removes URL tokens.
 if(linkType==='recovery'||linkType==='invite')recovery=true;
 sb.auth.getSession().then(({data,error})=>{if(error){gate('Sign in',error.message);return}if(recovery&&data.session){gate('Set your password','Choose a password of at least 12 characters.','password')}else if(data.session)enter(data.session);else if(recovery){recovery=false;gate('Sign in','This invitation or recovery link is expired. Request a new link.')}}).catch(e=>message(e.message));
})();
