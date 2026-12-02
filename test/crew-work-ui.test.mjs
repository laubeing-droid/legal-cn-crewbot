import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

class Element {
 constructor(tag) {
  this.tag=tag; this.children=[]; this.events={}; this.dataset={}; this.attributes={};
  this.value=''; this.textContent=''; this.open=false; this.hidden=false; this.disabled=false;
 }
 get childNodes(){return this.children;}
 get firstChild(){return this.children[0];}
 append(...nodes){this.children.push(...nodes); for(const n of nodes)n.parent=this;}
 replaceChildren(...nodes){
  this.children=[];this.append(...nodes);
  if(this.tag==='select')this.value=nodes[0]?.value??'';
 }
 insertBefore(n,next){
  if(n.parent)n.remove();
  const at=next?this.children.indexOf(next):-1;
  if(at>=0)this.children.splice(at,0,n);else this.children.push(n);n.parent=this;
 }
 remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=undefined;}
 querySelectorAll(selector){
  const all=walk(this);
  if(selector==='.approval-card button')return all.filter(x=>x.tag==='button'&&x.parent?.parent?.className==='approval-card');
  return all.filter(x=>x.className===selector.slice(1));
 }
 querySelector(selector){return this.querySelectorAll(selector)[0];}
 addEventListener(name,listener){this.events[name]=listener;}
 setAttribute(name,value){this.attributes[name]=value;}
 fire(name){return this.events[name]({preventDefault(){},target:this});}
}
const walk=(el)=>el.children.flatMap(x=>[x,...walk(x)]);
const allText=(el)=>[el,...walk(el)].map(x=>x.textContent).join('\n');
const find=(el,tag,value)=>walk(el).find(x=>x.tag===tag && x.textContent===value);
const tick=()=>new Promise(setImmediate);
const hash='5'.repeat(64);

test('CrewBot Work synthetic UI: named dispatch, exact approval, pause/resume, ticket follow-up',async()=>{
 const html=readFileSync(new URL('../public/work.html',import.meta.url),'utf8');
 const ids=Object.fromEntries([...html.matchAll(/<([a-z][\w-]*)[^>]*\bid="([^"]+)"/g)].map(([,tag,id])=>[id,new Element(tag)]));
 const get=id=>ids[id];
 get('ticket-action').value='inventory';
 let task = {
  id:'task-42',goal:'合成写入',botId:'research',state:'awaiting_approval',step:1,
  approval:{approvalId:'approval-42',argHash:hash,call:{id:'call-42',name:'create_file',args:{path:'fixtures/result.txt',content:'<img src=x onerror=x>\n\t最后一行\n'}}},
  verification:{state:'not_completed'},
 };
 const cp={path:'fixtures/',seen:1,coverage:'sampled',sha256:hash,unknown:'未运行样本'};
 let tickets=[], dropped=false, fetches=[];
 const resp=(value,status=200)=>({ok:status<400,status,json:async()=>structuredClone(value),text:async()=>String(value)});
 const context=vm.createContext({
  document:{getElementById:get,createElement:t=>new Element(t),hidden:false},
  location:{search:'?bot=research&room=room1'},
  sessionStorage:{getItem:key=>key==='pangdun-token'?'synthetic-secret':''},window:{confirm:()=>true},
  URLSearchParams,Intl,Date,TextEncoder,crypto,
  async fetch(path,init){
   assert.equal(init.headers.Authorization,'Bearer synthetic-secret');
   const body=init.body?JSON.parse(init.body):undefined;
   fetches.push([path,body]);
   switch(path){
    case '/api/state':return resp({bots:[
      {id:'chief',name:'胖蹲',backend:'api'},
      {id:'research',name:'研究员',backend:'synthetic'},
      {id:'outside',name:'不在群里的机器人',backend:'api'},
     ],rooms:[{id:'room1',name:'样本群',members:['chief','research']}]});
    case '/api/work':if(!dropped){dropped=true;throw Error('offline');}return resp(task,202);
    case '/api/work?room=room1':return resp({tasks:[task]});
    case '/api/work/task-42/events':return resp(JSON.stringify({seq:8,event:'approval.required',payload:{path:'fixtures/result.txt',argHash:hash}})+'\n');
    case '/api/work/task-42/approval':
     assert.deepEqual(body,{approvalId:'approval-42',argHash:hash,allow:true});
     task={...task,state:'running',approval:null};return resp(task);
    case '/api/work/task-42/stop':task={...task,state:'interrupted'};return resp(task);
    case '/api/work/task-42/resume':assert.deepEqual(body,{confirmed:true});task={...task,state:'running'};return resp(task);
    case '/api/tickets':
     if(!body)return resp({sources:['approved-fixture'],tickets});
     assert.equal(body.source,'approved-fixture');
     tickets=[{id:'ticket-1',thread:'thread-1',worker:'worker-1',source:body.source,title:body.title,
       events:[{id:'evt-1',state:'completed',kind:'manual',checkpoint:cp}],final:null}];
     return resp(tickets[0],202);
    case '/api/tickets/ticket-1/artifacts/evt-1':return resp({schema:'crewbot-analysis/v1',fake:true});
    case '/api/threads/thread-1/events':
     assert.equal(body.kind,'follow_up');assert.equal(body.path,'src/sample.js');
     tickets[0].events.push({id:'evt-2',kind:'follow_up',state:'completed',checkpoint:{...cp,previous:'evt-1'}});
     return resp(tickets[0],202);
    case '/api/tickets/ticket-1/final':
     tickets[0].final={messageId:'final-1',status:'completed',evidence:tickets[0].events};return resp(tickets[0].final);
    default:throw new Error('unexpected URL '+path);
   }
  }
 });
 vm.runInContext(readFileSync(new URL('../public/shared.js',import.meta.url),'utf8'),context);
 vm.runInContext(readFileSync(new URL('../public/work.js',import.meta.url),'utf8'),context);
 await tick();await tick();
 assert.equal(get('worker').value,'research');
 assert.deepEqual(get('worker').children.map(el=>el.value),['','chief','research']);
 assert.match(get('work-context').textContent,/样本群/);
 assert.match(allText(get('work-tasks')),/fixtures\/result.txt/);
 assert.match(allText(get('work-tasks')),/<img src=x onerror=x>/);
 assert.ok(!walk(get('work-tasks')).some(n=>n.tag==='img'));
 assert.match(allText(get('work-tasks')),new RegExp(hash));
 const evidence=find(get('work-tasks'),'summary','查看证据和审批记录').parent;
 evidence.open=true;evidence.fire('toggle');await tick();
 assert.match(allText(evidence),/请求人工审批/);
 get('goal').value='合成派活';
 await get('work-form').fire('submit');
 assert.match(get('work-error').textContent,/原请求号/);
 await get('work-form').fire('submit');
 const bodies=fetches.filter(([path,body])=>path==='/api/work'&&body).map(([,body])=>body);
 assert.equal(bodies.length,2);assert.equal(bodies[0].requestId,bodies[1].requestId);
 assert.equal(bodies[1].botId,'research');
 assert.equal(bodies[1].roomId,'room1');
 find(get('work-tasks'),'button','允许一次').fire('click');await tick();await tick();
 assert.equal(evidence,find(get('work-tasks'),'summary','查看证据和审批记录').parent);
 assert.ok(evidence.open);
 find(get('work-tasks'),'button','停手').fire('click');await tick();await tick();
 assert.match(allText(get('work-tasks')),/上一步可能已经发生/);
 find(get('work-tasks'),'button','核对后续办').fire('click');await tick();await tick();
 assert.equal(task.state,'running');
 assert.equal(get('ticket-panel').hidden,false);
 get('ticket-source').value='approved-fixture';get('ticket-goal').value='合成工单';
 await get('ticket-form').fire('submit');await tick();
 assert.match(allText(get('tickets')),/抽样/);
 const artifact=find(get('tickets'),'summary','读回已核产物').parent;
 artifact.open=true;await artifact.fire('toggle');
 assert.match(allText(artifact),/crewbot-analysis\/v1/);
 const follow=walk(get('tickets')).find(node=>node.tag==='form');
 follow.children.find(el=>el.tag==='select').value='file';
 follow.children.find(el=>el.tag==='input').value='src/sample.js';
 await follow.fire('submit');await tick();
 assert.match(allText(get('tickets')),/evt-2/);
 await find(get('tickets'),'button','按现有证据结案').fire('click');await tick();
 assert.match(allText(get('tickets')),/结案回执 final-1/);
 assert.ok(follow.hidden);
});
