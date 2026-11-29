export const reviewPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>App Builder Review</title>
<style>
body{margin:0;font:14px system-ui,sans-serif;background:#f4f5f7;color:#17202b}header{padding:16px 20px;background:#fff;border-bottom:1px solid #ddd;display:flex;gap:16px;align-items:center}h1{font-size:19px;margin:0}main{display:grid;grid-template-columns:minmax(0,2fr) minmax(280px,1fr);gap:16px;padding:16px}section{background:#fff;padding:16px;border:1px solid #ddd;border-radius:6px}iframe{width:100%;height:65vh;border:1px solid #ddd;background:white}h2{font-size:15px;margin:0 0 10px}textarea{box-sizing:border-box;width:100%;min-height:80px;font:inherit;padding:8px}button{padding:8px 12px;margin-top:8px;cursor:pointer}button:disabled{cursor:default;opacity:.6}ol{padding-left:22px;max-height:32vh;overflow:auto}li{margin:8px 0;overflow-wrap:anywhere}#screenshot{max-width:100%;border:1px solid #ddd}#error{color:#a12727;white-space:pre-wrap}#revision,#shot-label{color:#586475;font-size:12px}#notice{min-height:20px}#empty{padding:30px;color:#586475}aside{display:grid;gap:16px;align-content:start}@media(max-width:800px){main{grid-template-columns:1fr}}
</style></head><body>
<header><h1>App Builder</h1><span id="status">Connecting…</span><span id="revision"></span></header>
<main><section><h2>Live preview</h2><p id="empty">The preview will appear when the app is ready.</p>
<iframe id="preview" title="Application preview" sandbox="allow-scripts allow-forms allow-same-origin allow-modals" hidden></iframe>
<p>Preview readiness is separate from deliverable verification. Check verification results in Activity.</p>
<p id="error" role="alert"></p><button id="restore" disabled>Restore working source checkpoint</button><p>Restores source only. Database schema and data are not rolled back.</p>
<h2 style="margin-top:20px">Latest browser screenshot</h2><p id="shot-label">No screenshot yet.</p><img id="screenshot" alt="Latest agent browser screenshot" hidden></section>
<aside><section><h2>Feedback</h2><form id="feedback-form"><label for="feedback">Describe the next change</label><textarea id="feedback" maxlength="4000" required></textarea><button type="submit">Queue feedback</button></form><p id="notice" role="status"></p><h2>Queued requests</h2><ol id="queue"></ol></section>
<section><h2>Activity</h2><ol id="events"></ol></section></aside></main>
<script>
const el=id=>document.getElementById(id);let previewKey='',pending=false,dirty=false;
function safeLocalUrl(raw){try{const url=new URL(raw,location.href);return url.protocol==='http:'&&(url.hostname==='127.0.0.1'||url.hostname==='localhost')?url.href:null}catch{return null}}
function render(state){el('status').textContent=state.busy?'Working':'Ready for input';const p=state.preview;
el('revision').textContent=p?'Revision '+p.revision+' · '+p.status:'';el('error').textContent=p&&p.error?p.error:'';
if(p&&p.status==='ready'){const url=safeLocalUrl(p.url);if(url&&p.revision+' '+url!==previewKey){previewKey=p.revision+' '+url;el('preview').src=url;el('preview').hidden=false;el('empty').hidden=true}}
el('restore').disabled=state.busy||!state.checkpoint;el('queue').replaceChildren();for(const item of state.feedback){const li=document.createElement('li');li.textContent=item.text+(item.revision?' (from '+item.revision+')':'');el('queue').append(li)}
el('events').replaceChildren();for(const event of state.events.slice().reverse()){const li=document.createElement('li');li.textContent=new Date(event.at).toLocaleTimeString()+' · '+event.type+(event.role?' · '+event.role:'')+(event.message?' — '+event.message:'')+(event.files&&event.files.length?' · '+event.files.join(', '):'');el('events').append(li)}
if(state.screenshot){const s=state.screenshot;const url=new URL(s.url,location.href);if(url.origin===location.origin&&url.pathname.startsWith('/screenshots/')){el('screenshot').src=url.href;el('screenshot').hidden=false;el('shot-label').textContent=s.role+' · revision '+s.revision}}
}
async function refresh(){if(pending){dirty=true;return}pending=true;try{do{dirty=false;const response=await fetch('/api/state');if(!response.ok)throw Error('Could not load review state');render(await response.json())}while(dirty)}catch(error){el('status').textContent=error.message}finally{pending=false;if(dirty)void refresh()}}
async function post(path,data){const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const result=await response.json();if(!response.ok)throw Error(result.error||'Request failed');return result}
el('feedback-form').addEventListener('submit',async event=>{event.preventDefault();const button=event.submitter;button.disabled=true;try{await post('/feedback',{text:el('feedback').value});el('feedback').value='';el('notice').textContent='Feedback queued. It will run through the normal approval flow.';await refresh()}catch(error){el('notice').textContent=error.message}finally{button.disabled=false}});
el('restore').addEventListener('click',async()=>{el('restore').disabled=true;try{await post('/restore',{});el('notice').textContent='Source checkpoint restored. Verification is required.'}catch(error){el('notice').textContent=error.message}await refresh()});
const events=new EventSource('/events');events.addEventListener('state',event=>{render(JSON.parse(event.data));void refresh()});events.addEventListener('update',refresh);events.onerror=()=>{el('status').textContent='Reconnecting…'};refresh();
</script></body></html>`;
