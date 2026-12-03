import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
class El {
 constructor(tag='node'){this.tag=tag;this.childNodes=[];this.handlers={};this.dataset={};this.textContent='';this.value='';this.open=false;this.disabled=false;this.attrs={};this.hidden=false;this.scrollHeight=200;this.scrollTop=0;this.clientHeight=200}
 append(...entries){for(const e of entries) if(e instanceof El && e.tag==='frag') this.childNodes.push(...e.childNodes); else this.childNodes.push(e)}
 replaceChildren(...entries){this.childNodes=[];this.append(...entries);if(this.tag==='select') this.value=this.childNodes[0]?.value??''}
 addEventListener(name,f){this.handlers[name]=f}
 setAttribute(k,v){this.attrs[k]=v}
 showModal(){this.open=true}
 close(){this.open=false}
 focus(){}
 reset(){}
 querySelectorAll(q){return descendants(this).filter(x=>x.tag==='button'&&x.dataset.taskId)}
 async fire(name,data={}){await this.handlers[name]({preventDefault(){},target:this,...data})}
}
function descendants(n){return n.childNodes.filter(x=>x instanceof El).flatMap(x=>[x,...descendants(x)])}
const ids=[...fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8').matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"/g)];
const elements=Object.fromEntries(ids.map(x=>[x[2],new El(x[1])]));
Object.assign(elements['sign-out'],{hidden:true});
const fixture={
  bots:[{id:'chief',primary:true,name:'胖蹲',model:'fake'},{id:'math',name:'数学员',model:'fake'}],
  rooms:[{id:'chief',kind:'dm',name:'胖蹲',members:['chief'],messages:[],tasks:[]},{id:'math',kind:'dm',name:'数学员',members:['math'],messages:[],tasks:[]}]
};
const msgs=[];
const response=(json,status=200)=>({ok:status<400,status,json:async()=>structuredClone(json)});
let simulatedNetworkFailure=false;
const context={
 document:{getElementById:id=>elements[id],createElement:t=>new El(t),createDocumentFragment:()=>new El('frag'),createTextNode:t=>t,addEventListener(){}},
 sessionStorage:{dict:{},getItem(k){return this.dict[k]},setItem(k,v){this.dict[k]=v},removeItem(k){delete this.dict[k]}},
 localStorage:{dict:{},getItem(k){return this.dict[k]},setItem(k,v){this.dict[k]=v},removeItem(k){delete this.dict[k]}},
 crypto,Intl,Date,window:{confirm:()=>true},FormData:class{getAll(){return ['chief','math']}},
 fetch:async(url,init)=>{
  if(init.headers.Authorization!=='Bearer good') return response({error:'bad token'},401);
  const match=url.split('/');
  const body=init.body?JSON.parse(init.body):null;
  if(url==='/api/state') return response(fixture);
  if(url==='/api/groups'){
   const r={...body,id:'test-group',kind:'group',messages:[],tasks:[]};fixture.rooms.push(r);return response(r)
  }
  if(match[2]==='rooms'){
   const r=fixture.rooms.find(x=>x.id===match[3]);
   if(!body) return response(r);
   msgs.push(body);
   if(simulatedNetworkFailure){simulatedNetworkFailure=false;throw new Error('offline')}
   r.messages.push({id:'m1',author:'user',text:body.text});r.tasks.push({id:'task1',botId:body.botId??'chief',state:'running'})
   return response(r.tasks.at(-1))
  }
  if(match[2]==='tasks'){
   const t=fixture.rooms.flatMap(r=>r.tasks).find(x=>x.id===match[3]);t.state=match[4]==='stop'?'stopped':'running';return response(t)
  }
  throw new Error('unexpected '+url);
 }
};
const $$=id=>elements[id];
vm.runInNewContext(fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8'),context);
const settle=()=>new Promise(r=>setImmediate(r));
assert($$('auth-dialog').open);
$$('auth-token').value='bad';await $$('auth-form').fire('submit');
assert.equal($$('auth-error').textContent,'访问口令无效或已失效。');
$$('auth-token').value='good';await $$('auth-form').fire('submit');
assert(!$$('auth-dialog').open);
assert.equal($$('contacts').childNodes.length,2);
await $$('contacts').childNodes[0].fire('click');await settle();
assert.equal($$('room-name').textContent,'胖蹲');
$$('draft').value='保留私聊草稿';await $$('draft').fire('input');
await $$('back').fire('click');
await $$('new-group').fire('click');
assert.equal($$('member-picker').childNodes.length,2);
$$('group-name').value='合成群';await $$('group-form').fire('submit');await settle();
assert.equal($$('room-name').textContent,'合成群');
$$('draft').value='@数学员 <img src=x onerror=1>';
simulatedNetworkFailure=true;
await $$('composer').fire('submit');await settle();
assert.match($$('compose-error').textContent,/同一请求编号/);
await $$('composer').fire('submit');await settle();
assert.equal(msgs[0].requestId,msgs[1].requestId);
assert.equal(msgs[1].botId,undefined);assert.match(msgs[1].text,/@数学员/u);
assert.equal(descendants($$('messages')).find(x=>x.className==='bubble').textContent,'@数学员 <img src=x onerror=1>');
assert(!descendants($$('messages')).some(x=>x.tag==='img'));
const action=()=>descendants($$('tasks')).find(x=>x.tag==='button');
assert.equal(action().textContent,'停手');await action().fire('click');
assert.equal(action().textContent,'续办');await action().fire('click');
assert.equal(action().textContent,'停手');
await $$('back').fire('click');
await $$('contacts').childNodes[0].fire('click');await settle();
assert.equal($$('draft').value,'保留私聊草稿');
await $$('sign-out').fire('click');
assert.equal(context.localStorage.getItem('pangdun-token'),undefined);
assert.equal($$('tasks').childNodes.length,0);
// 静态断言：终态结算停留 8 秒再归位；SSE 45 秒无帧看门狗；重连退避上限 60 秒（Grok 口径）。
const appSource=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const sharedSource=fs.readFileSync(new URL('../public/shared.js',import.meta.url),'utf8');
assert.match(appSource,/8000\)\);/);
assert.match(sharedSource,/45000/);
assert.match(sharedSource,/60000/);
console.log('PASS: JS DOM/HTTP fixture: invalid+valid login, bot list, DM draft retained, group create, @, same requestId on retry, literal payload, stop/resume, and logout clears session. Not browser e2e.');
