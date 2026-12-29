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
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {startServer} from '../../src/server.mjs';

const temp = await mkdtemp(join(tmpdir(), 'crewbot-mobile-'));
const local = name => fileURLToPath(new URL(name, import.meta.url));
const java = name => local('../app/src/main/java/app/crewbot/shell/' + name + '.java');
let host, tls, child, stream, redirect = false, followed = false;
try {
  const run = (cmd, args) => execFileSync(cmd, args, {cwd: temp, stdio: 'pipe'});
  const jar = process.env.CREWBOT_JSON_JAR || join(temp, 'json.jar');
  if (!process.env.CREWBOT_JSON_JAR) run('curl', ['-fsSL',
    'https://repo.maven.apache.org/maven2/org/json/json/20250517/json-20250517.jar', '-o', jar]);
  assert.equal(createHash('sha256').update(await readFile(jar)).digest('hex'),
    '3ea61b2a06e31edf1c91134fe9106b0ebb16628be169f3db75bc7a2b06b45796');
  run('javac', ['-d', temp, '-cp', jar, java('Pairing'), java('ApprovalFeed'), local('FeedCheck.java')]);
  run('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','test.key','-out','test.crt']);
  run('keytool', ['-importcert','-noprompt','-file','test.crt','-keystore','trust.p12','-storepass','changeit']);
  const owner = randomUUID();
  host = await startServer({dataDir: join(temp, 'app'), token: owner, synthetic:true,
    bots:[{id:'chief',primary:true,name:'验收',backend:'synthetic',tools:['create_file']}]});
  const send = async (path, body) => {
    const response = await fetch(host.url + path, {method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+owner, 'Content-Type':'application/json'}, body: JSON.stringify(body)});
    assert.equal(response.ok, true, 'HTTP ' + response.status);
    return response.json();
  };
  tls = createServer({key:await readFile(join(temp,'test.key')), cert:await readFile(join(temp,'test.crt'))},(req,res)=>{
    if (req.url === '/forbidden') followed = true;
    if (req.url.startsWith('/api/events')) {
      if (redirect) {
        redirect = false;
        res.writeHead(302, {location:'/forbidden'}).end();
        return;
      }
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
  child.stdin.end(offer.offer + '\n');
  await check('CONNECTED');
  const item = await send('/api/work',{botId:'chief',requestId:randomUUID(),goal:'生成示例成果'});
  await check('SHOW ' + item.id);
  // Drop the stream and return a redirect once. Reconnection must not re-alert.
  redirect = true;
  stream.destroy();
  await check('CONNECTED');
  assert.equal(followed,false);
  const path = '/api/work/' + item.id;
  const {approval:{approvalId,argHash}} = await send(path);
  await send(path + '/approval',{allow:true,approvalId,argHash});
  await check('REMOVE ' + item.id);
  const other = await send('/api/work',{botId:'chief',requestId:randomUUID(),goal:'验证取消'});
  await check('SHOW ' + other.id);
  await send('/api/work/' + other.id + '/stop',{});
  await check('REMOVE ' + other.id);
  const {devices:[device]} = await send('/api/devices');
  await send('/api/devices',{action:'revoke',id:device.id,confirmed:true});
  await check('REVOKED');
  assert.equal((await done)[0],0);
  console.log('PASS · Java 设备配对 / HTTPS 事件 / 断线重连 / 拒绝重定向 / 去重 / 批准与取消清理 / 撤权');
} finally {
  child?.kill();
  tls?.closeAllConnections();
  tls?.close();
  await host?.close();
  await rm(temp,{recursive:true,force:true});
}
