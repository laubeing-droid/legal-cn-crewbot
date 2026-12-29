// Host check. Uses Android's Java client sources and a real CrewBot process with a synthetic model.
// org.json here is for the host JVM only. Android supplies its own implementation.
import {execFileSync, spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {request} from 'node:http';
import {createServer} from 'node:https';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {startServer} from '../../src/server.mjs';

const temp = await mkdtemp(join(tmpdir(), 'crewbot-mobile-'));
const local = name => fileURLToPath(new URL(name, import.meta.url));
const java = name => local('../app/src/main/java/app/crewbot/shell/' + name + '.java');
let host, tls, child, stream, redirect = false, followed = false, pairRedirect = true, offline = false;
try {
  const run = (cmd, args) => execFileSync(cmd, args, {cwd: temp, stdio: 'pipe'});
  const jar = process.env.CREWBOT_JSON_JAR || join(temp, 'json.jar');
  if (!process.env.CREWBOT_JSON_JAR) run('curl', ['-fsSL',
    'https://repo.maven.apache.org/maven2/org/json/json/20250517/json-20250517.jar', '-o', jar]);
  assert.equal(createHash('sha256').update(await readFile(jar)).digest('hex'),
    '3ea61b2a06e31edf1c91134fe9106b0ebb16628be169f3db75bc7a2b06b45796');
  run('javac', ['-d', temp, '-cp', jar, java('Pairing'), java('ApprovalFeed'), java('CrewFile'),
    local('FileCheck.java'), local('FeedCheck.java')]);
  run('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','test.key','-out','test.crt']);
  run('keytool', ['-importcert','-noprompt','-file','test.crt','-keystore','trust.p12','-storepass','changeit']);
  const owner = randomUUID();
  const dataDir = join(temp, 'app');
  const start = () => startServer({dataDir, token: owner, synthetic:true,
    bots:[{id:'chief',primary:true,name:'验收',backend:'synthetic',notify:true,tools:['create_file']},
      {id:'quiet',name:'静音岗位',backend:'synthetic',notify:false}]});
  host = await start();
  const send = async (path, body) => {
    const response = await fetch(host.url + path, {method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+owner, 'Content-Type':'application/json'}, body: JSON.stringify(body)});
    assert.equal(response.ok, true, 'HTTP ' + response.status);
    return response.json();
  };
  const waitFor = async (path, state) => {
    for (let i=0; i<125; i++) {
      const job = await send(path);
      if (job.state === state) return job;
      await sleep(80);
    }
    throw Error('No ' + state + ' for ' + path);
  };
  const message = (id, attachments=[]) => send('/api/rooms/dm:' + id + '/messages',
    {text:'检查私聊通知',requestId:randomUUID(),attachments});
  const staged = await send('/api/attachments/stage',
    {name:'附件（手机）.txt',dataBase64:Buffer.from('设备文件').toString('base64')});
  const seed = await message('chief',[staged.stagedId]);
  await waitFor('/api/tasks/'+seed.id,'completed');
  const attachment = (await send('/api/rooms/dm:chief')).messages.find(m=>m.attachments?.length).attachments[0];
  const fixture = await send('/api/work',{botId:'chief',requestId:randomUUID(),goal:'测试产物下载'});
  const work = '/api/work/'+fixture.id;
  const {approval} = await waitFor(work,'awaiting_approval');
  await send(work+'/approval',{allow:true,approvalId:approval.approvalId,argHash:approval.argHash});
  await waitFor(work,'completed');
  tls = createServer({key:await readFile(join(temp,'test.key')), cert:await readFile(join(temp,'test.crt'))},(req,res)=>{
    if (req.url === '/forbidden') followed = true;
    if (req.url === '/api/devices/redeem' && pairRedirect) {
      pairRedirect = false;
      return res.writeHead(307,{location:'/forbidden'}).end();
    }
    // Local proxy faults. Even a same-origin redirect must not receive a second bearer request.
    if (req.url.startsWith('/api/work/a/artifacts/')) {
      const headers = {'Content-Disposition':'attachment; filename="guard.txt"'};
      switch(req.url.split('/').at(-1)) {
        case 'redirect': return res.writeHead(302,{location:'/forbidden'}).end();
        case 'not-file': return res.writeHead(200,{'Content-Type':'text/html'}).end('Login');
        case 'truncated': return res.writeHead(200,{...headers,'Content-Length':80,connection:'close'}).end('cut');
        case 'oversized': return res.writeHead(200,{...headers,'Content-Length':67108865,connection:'close'}).end();
        case 'binary': return res.writeHead(200,headers).end(Buffer.from([0,255,1]));
        case 'long-preview': return res.writeHead(200,headers).end(Buffer.alloc(65537,65));
      }
    }
    if (req.url.startsWith('/api/events')) {
      if (redirect) {
        redirect = false;
        res.writeHead(302, {location:'/forbidden'}).end();
        return;
      }
      if (offline) return res.writeHead(503).end();
      stream = res;
    }
    const upstream = request(new URL(req.url,host.url), {
      method:req.method,headers:{...req.headers,host:new URL(host.url).host}
    },r=>{
      res.writeHead(r.statusCode, r.headers);
      r.on('error',()=>res.destroy());
      r.pipe(res);
    });
    upstream.on('error',()=>res.destroy());
    res.on('close',()=>upstream.destroy());
    req.pipe(upstream);
  });
  tls.listen(0, '127.0.0.1');
  await once(tls,'listening');
  const offer = await send('/api/devices',{action:'offer',confirmed:true});
  child = spawn('java',['-Djavax.net.ssl.trustStore=trust.p12','-Djavax.net.ssl.trustStorePassword=changeit',
    '-cp',temp + delimiter + jar,'app.crewbot.shell.FeedCheck','https://127.0.0.1:' + tls.address().port],
    {cwd:temp,stdio:['pipe','pipe','inherit'],timeout:30000});
  const done = once(child,'close');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const check = async message => assert.equal((await lines.next()).value,message);
  const attachmentPath = '/api/attachments/'+attachment.path.split('/').map(encodeURIComponent).join('/');
  const artifactPath = work+'/artifacts/'+encodeURIComponent(approval.call.args.path);
  child.stdin.end([offer.offer,attachmentPath,artifactPath].join('\n')+'\n');
  await check('FILES');
  await check('CONNECTED');
  const item = await send('/api/work',{botId:'chief',requestId:randomUUID(),goal:'生成示例成果'});
  await check('SHOW ' + item.id);
  // Drop the stream and return a redirect once. Reconnection must not re-alert.
  redirect = true;
  stream.destroy();
  await check('CONNECTED');
  assert.equal(followed,false);
  assert.equal(pairRedirect,false);
  // Drop the transport while the host is restarted. Only the opted-in reply is replayed.
  offline = true;
  stream.destroy();
  await host.close();
  host = await start();
  const quiet = await message('quiet');
  const active = await message('chief');
  await waitFor('/api/tasks/'+quiet.id,'completed');
  await waitFor('/api/tasks/'+active.id,'completed');
  offline = false;
  await check('UPDATE dm:chief');
  await check('CONNECTED');
  stream.destroy();
  await check('CONNECTED');
  const path = '/api/work/' + item.id;
  const {approval:{approvalId,argHash}} = await send(path);
  await send(path + '/approval',{allow:true,approvalId,argHash});
  await check('REMOVE ' + item.id);
  const other = await send('/api/work',{botId:'chief',requestId:randomUUID(),goal:'验证取消'});
  await check('SHOW ' + other.id);
  await send('/api/work/' + other.id + '/stop',{});
  await check('REMOVE ' + other.id);
  // Advance only the test routine's due date. The real scheduler handles the missed run.
  const routine = await send('/api/routines',{botId:'chief',title:'停机补查',goal:'检查例程',
    requestId:randomUUID(),intervalMinutes:15});
  await send('/api/routines/'+routine.id+'/enabled',{enabled:true,confirmed:true});
  const db = new DatabaseSync(join(dataDir,'pangdun.sqlite'));
  try {
    db.prepare('UPDATE crew_routines SET due=? WHERE id=?').run(Date.now()-3600000,routine.id);
  } finally { db.close(); }
  await check('UPDATE routines');
  const {devices:[device]} = await send('/api/devices');
  await send('/api/devices',{action:'revoke',id:device.id,confirmed:true});
  await check('REVOKED');
  assert.equal((await done)[0],0);
  console.log('PASS · Java 配对 / 附件及产物 / 预览 / HTTPS 事件 / 断网和主机重启 / 拒绝重定向 / 私聊和例程 / 去重 / 批准与取消清理 / 撤权');
} finally {
  child?.kill();
  tls?.closeAllConnections();
  tls?.close();
  await host?.close();
  await rm(temp,{recursive:true,force:true});
}
