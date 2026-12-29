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
  localStorage:{getItem:key=>key==='pangdun-token'?'synthetic-secret':''},window:{confirm:()=>true},
  URLSearchParams,Intl,Date,TextEncoder,crypto,
  async fetch(path,init){
   assert.equal(init.headers.Authorization,'Bearer synthetic-secret');
   const body=init.body?JSON.parse(init.body):undefined;
   fetches.push([path,body]);
   switch(path){
    case '/api/state':return resp({bots:[
      {id:'chief',name:'胖蹲',backend:'api'},
      {id:'research',name:'研究员',backend:'synthetic',tools:['edit_file']},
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
    case '/api/tickets?archived=excluded':return resp({sources:['approved-fixture'],tickets});
    case '/api/tickets':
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
 assert.equal(get('file-option').hidden,false);
 assert.equal(get('require-artifact').checked,false);
 get('require-artifact').checked=true;
 get('worker').value='chief';get('worker').fire('change');
 assert.equal(get('file-option').hidden,true);
 assert.equal(get('require-artifact').disabled,true);
 assert.equal(get('require-artifact').checked,false,'切换到无写入权限的岗位要取消要求');
 get('worker').value='research';get('worker').fire('change');
 assert.equal(get('require-artifact').disabled,false);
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
 assert.equal('requireArtifact' in bodies[1],false,'默认不改变交办参数');
 dropped=false;get('goal').value='同一份报告';
 await get('work-form').fire('submit');
 const old=fetches.at(-1)[1].requestId;
 dropped=false;get('require-artifact').checked=true;
 await get('work-form').fire('submit');
 const revised=fetches.at(-1)[1];
 assert.equal(revised.requireArtifact,true);
 assert.notEqual(revised.requestId,old,'验收条件改变必须使用新请求号');
 await get('work-form').fire('submit');
 const retried=fetches.filter(([path])=>path==='/api/work').at(-1)[1];
 assert.deepEqual(retried,revised);
 assert.equal(get('require-artifact').checked,false,'已成功交办后下一个任务恢复默认');
 find(get('work-tasks'),'button','允许一次').fire('click');await tick();await tick();
 assert.equal(evidence,find(get('work-tasks'),'summary','查看证据和审批记录').parent);
 assert.ok(evidence.open);
 find(get('work-tasks'),'button','停手').fire('click');await tick();await tick();
 assert.match(allText(get('work-tasks')),/上一步可能已经发生/);
 find(get('work-tasks'),'button','核对后续办').fire('click');await tick();await tick();
 assert.equal(task.state,'running');
 task={...task,state:'completed',result:'已写入项目周报',verification:{state:'response_only',verifiedArtifacts:[]}};
 get('work-refresh').fire('click');await tick();
 assert.match(allText(get('work-tasks')),/仅文字回复/);
 assert.doesNotMatch(allText(get('work-tasks')),/文件已核验|下载产物/);
 get('work-filter').value='files';get('work-filter').fire('change');
 assert.equal(get('filter-count').textContent,'当前 0 项');
 get('work-filter').value='text';get('work-filter').fire('change');
 assert.equal(get('filter-count').textContent,'当前 1 项');
 get('work-filter').value='all';get('work-filter').fire('change');
 task={...task,requireArtifact:true,state:'blocked',blockReason:'artifact_changed',verification:{state:'not_completed',verifiedArtifacts:[{path:'report.txt',bytes:6,sha256:hash}]}};
 get('work-refresh').fire('click');await tick();
 assert.match(allText(get('work-tasks')),/文件已变化/);
 assert.doesNotMatch(allText(get('work-tasks')),/下载产物/);
 task={...task,blockReason:'artifact_missing',verification:{state:'not_completed',verifiedArtifacts:[]}};
 get('work-refresh').fire('click');await tick();
 assert.match(allText(get('work-tasks')),/未交付文件/);
 context.window.confirm=()=>false;
 find(get('work-tasks'),'button','核对后续办').fire('click');await tick();
 assert.equal(task.state,'blocked');
 context.window.confirm=()=>true;
 find(get('work-tasks'),'button','核对后续办').fire('click');await tick();await tick();
 assert.equal(task.state,'running');
 task={...task,state:'blocked',blockReason:'mutation_uncertain',verification:{state:'mutation_uncertain'}};
 get('work-refresh').fire('click');await tick();
 assert.ok(!find(get('work-tasks'),'button','核对后续办')&&!find(get('work-tasks'),'button','续办'));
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

test('审批卡通用化：只有新建工作区文件能自动运行，命令和外发逐次确认，终态徽标驻留不可交互',async()=>{
 // 独立薄壳：只装 shared.js，直接驱动 CrewUI.approvalCard（存储桩与上方同一口径）。
 const confirmBox={asked:0,answer:false,msgs:[]};
 const context=vm.createContext({
  document:{createElement:t=>new Element(t)},
  localStorage:{getItem:()=>'',setItem(){},removeItem(){}},
  TextEncoder,
  window:{confirm:(msg)=>{confirmBox.asked++;confirmBox.msgs.push(String(msg));return confirmBox.answer;}},
 });
 vm.runInContext(readFileSync(new URL('../public/shared.js',import.meta.url),'utf8'),context);
 const Crew=vm.runInContext('globalThis.CrewUI',context);
 const base={id:'task-cmd',goal:'跑一条命令',botId:'research',botName:'研究员',state:'awaiting_approval'};
 let allowed=0,standing=0,denied=0;
 const handlers={hostname:'本机',allow:()=>{allowed++;},standing:()=>{standing++;},deny:()=>{denied++;}};
 // run_command：卡面显示命令原文（多行 pre 保留换行）、有「查看命令」入口、只能允许一次。
 const cmdTask={...base,approval:{approvalId:'approval-cmd',argHash:hash,call:{id:'call-cmd',name:'run_command',args:{command:'node scripts/build.mjs\necho done'}}}};
 const cmdCard=Crew.approvalCard(cmdTask,handlers);
 assert.match(allText(cmdCard),/node scripts\/build\.mjs/);
 assert.match(allText(cmdCard),/echo done/);
 assert.ok(find(cmdCard,'summary','查看命令'),'run_command 卡须有查看命令入口');
 assert.ok(find(cmdCard,'button','允许一次'));
 assert.ok(!find(cmdCard,'button','始终允许（自动运行）'));
 find(cmdCard,'button','允许一次').fire('click');await tick();
 assert.equal(allowed,0,'取消命令确认时不得执行');
 assert.equal(confirmBox.asked,1);
 confirmBox.answer=true;
 find(cmdCard,'button','允许一次').fire('click');await tick();
 assert.equal(allowed,1);
 assert.equal(confirmBox.asked,2);
 const fileCard=Crew.approvalCard({...cmdTask,approval:{...cmdTask.approval,decision:'require_approval',call:{name:'create_file',args:{path:'new.txt',content:'合成内容'}}}},handlers);
 assert.ok(find(fileCard,'button','始终允许（自动运行）'));
 confirmBox.answer=false;
 find(fileCard,'button','始终允许（自动运行）').fire('click');await tick();
 assert.equal(confirmBox.asked,3);
 assert.equal(standing,0,'用户取消则不放行');
 assert.match(confirmBox.msgs[2],/打开自动运行/);
 assert.match(confirmBox.msgs[2],/自动新建工作区文件/);
 assert.match(confirmBox.msgs[2],/可随时在岗位页关闭/);
 confirmBox.answer=true;
 find(fileCard,'button','始终允许（自动运行）').fire('click');await tick();
 assert.equal(standing,1,'确认后交页面处理器打开岗位文件新建免审并放行本单');
 const hookTask={...base,approval:{approvalId:'approval-hook',argHash:hash,call:{id:'call-hook',name:'webhook_post',args:{url:'https://example.com/hook',body:'{"ok":true}'}}}};
 const hookCard=Crew.approvalCard(hookTask,handlers);
 assert.match(allText(hookCard),/https:\/\/example\.com\/hook/);
 assert.ok(find(hookCard,'button','允许一次'));
 assert.ok(!find(hookCard,'button','始终允许（自动运行）'),'外发不允许自动运行');
 confirmBox.answer=false;find(hookCard,'button','允许一次').fire('click');await tick();
 assert.equal(allowed,1,'取消外发确认不得执行');confirmBox.answer=true;
 find(hookCard,'button','允许一次').fire('click');await tick();
 assert.equal(allowed,2);
 assert.ok(find(hookCard,'summary','查看完整输入'));
 // 电脑程序内容和例程目标在批准前可核对，必要输入缺失时无法批准。
 const approval=(name,args)=>Crew.approvalCard({...cmdTask,approval:{...cmdTask.approval,call:{name,args}}},handlers);
 const program=approval('computer_use',{action:'program',value:'show synthetic receipt'});
 assert.match(allText(program),/show synthetic receipt/);
 assert.ok(find(program,'button','允许一次'));
 assert.ok(!find(program,'button','始终允许（自动运行）'));
 assert.ok(!find(approval('computer_use',{action:'program'}),'button','允许一次'));
 const routine={title:'周报',goal:'整理工作清单'};
 assert.ok(!find(approval('create_routine',routine),'button','允许一次'));
 const routineCard=approval('create_routine',{...routine,intervalMinutes:1440});
 assert.match(allText(routineCard),/整理工作清单/);
 assert.match(allText(routineCard),/1440 分钟/);
 assert.ok(find(routineCard,'button','允许一次'));
 assert.ok(!find(routineCard,'button','始终允许（自动运行）'));
 // 纯读动作不给自动运行入口（effect=read 不在审批开关语义内）。
 const readCard=Crew.approvalCard({...base,approval:{approvalId:'approval-read',argHash:hash,call:{id:'call-read',name:'read_file',args:{path:'a.txt'}}}},handlers);
 assert.ok(!find(readCard,'button','始终允许（自动运行）'),'读动作不显示自动运行按钮');
 // 终态徽标：decision 传入后按钮区消失，徽标按四态落字。
 const granted=Crew.approvalCard({...cmdTask,approval:{...cmdTask.approval,decision:{decision:'granted'}}},handlers);
 assert.match(allText(granted),/已批准/);
 assert.ok(!walk(granted).some(n=>n.tag==='button'),'终态卡不再可交互');
 const standingDone=Crew.approvalCard({...cmdTask,approval:{...cmdTask.approval,decision:{decision:'granted',standing:true}}},handlers);
 assert.match(allText(standingDone),/始终允许/);
 const rejected=Crew.approvalCard({...cmdTask,approval:{...cmdTask.approval,decision:{decision:'denied',reason:'不想外发'}}},handlers);
 assert.match(allText(rejected),/已拒绝/);assert.match(allText(rejected),/不想外发/);
 const expired=Crew.approvalCard({...base,state:'blocked',blockReason:'approval_expired',approval:{...cmdTask.approval}},handlers);
 assert.match(allText(expired),/已过期/);
 assert.ok(!walk(expired).some(n=>n.tag==='button'));
});
