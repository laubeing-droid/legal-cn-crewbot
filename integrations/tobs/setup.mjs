import {networkInterfaces,homedir,hostname} from 'node:os';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {stdin,stdout} from 'node:process';
import {mkdir,writeFile} from 'node:fs/promises';
import {settings} from './transport.mjs';
import {isLanAddress} from './upstream.mjs';

const home=resolve(process.env.CREWBOT_TOBS_HOME||join(homedir(),'.crewbot','network'));
const io=createInterface({input:stdin,output:stdout});
try{
  const available=['127.0.0.1',...Object.values(networkInterfaces()).flat().map(n=>n.address).filter(isLanAddress)];
  console.log('仅启动加密的同事连接。主机的聊天和管理接口仍只在本机监听。');
  console.log('可选地址（127.0.0.1 仅本机）',available.join('、'));
  const address=(await io.question('选择监听地址 [127.0.0.1] ')).trim()||'127.0.0.1';
  if(!available.includes(address))throw Error('请选择列出的本机地址');
  const name=(await io.question('设备名称 ['+hostname()+'] ')).trim()||hostname();
  const publish=(await io.question('开放的岗位 ID，用逗号隔开，例如 chief,math ')).trim().split(/[，,]/).map(s=>s.trim());
  const discovery=address!=='127.0.0.1' && (await io.question('在局域网广播设备名称、公钥和端口？[y/N] ')).trim().toLowerCase()==='y';
  const result=settings.safeParse({address,name,publish,discovery});
  if(!result.success)throw Error('请核对名称和岗位 ID，仅支持小写字母、数字和单个连字符分隔的单词');
  await mkdir(home,{recursive:true,mode:0o700});
  const file=join(home,'settings.json');
  await writeFile(file,JSON.stringify(result.data,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('配置已写入',file);
  console.log('启动前在同一个终端设置以下变量，然后打开跨机协作。');
  console.log(process.platform==='win32'?"$env:CREWBOT_TOBS_HOME='"+home.replaceAll("'","''")+"'":
    "export CREWBOT_TOBS_HOME='"+home.replaceAll("'","'\\''")+"'");
}catch(e){
  process.exitCode=1;
  console.error(e.code==='EEXIST'?'现有配置已保留，请直接编辑 '+join(home,'settings.json'):e.message);
}finally{io.close();}
