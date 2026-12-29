const el=id=>document.getElementById(id);
const status=message=>{el('device-status').textContent=message;};
let timer;
async function api(input,redeem=false){
  const headers={'Content-Type':'application/json'};
  if(!redeem)headers.Authorization='Bearer '+(window.crewbotDeviceToken || localStorage.getItem('pangdun-token'));
  const result=await fetch('/api/devices'+(redeem?'/redeem':''),{
    headers,cache:'no-store',...(input?{method:'POST',body:JSON.stringify(input)}:{})
  });
  const body=await result.json();
  if(!result.ok)throw Object.assign(Error(body.error||'设备连接失败'),{status:result.status});
  return body;
}
async function perform(event,task){
  event.preventDefault();
  const button=event.submitter||event.currentTarget;
  button.disabled=true;el('device-error').textContent='';
  try{await task();}
  catch(error){el('device-error').textContent=error.message;}
  finally{button.disabled=false;}
}
function hideCode(){
  clearTimeout(timer);
  el('offer').value='';
  el('offer').type='password';
  el('reveal').textContent='显示配对码';
  el('offer-panel').hidden=true;
}
async function refresh(){
  const {devices}=await api();
  el('owner').hidden=false;
  el('devices').replaceChildren(...devices.map(device=>{
    const row=document.createElement('div');row.className='work-actions';
    const text=document.createElement('p');text.className='work-muted work-code';
    text.textContent=device.name+' · '+device.id.slice(0,8)+' · '+(device.lastSeenAt?'最近访问 ':'已配对 ')+
      new Date(device.lastSeenAt||device.pairedAt).toLocaleString();
    const revoke=document.createElement('button');revoke.type='button';revoke.textContent='撤销 '+device.name;
    revoke.onclick=e=>perform(e,async()=>{
      if(!confirm('断开 '+device.name+' 的所有会话、通知和语音连接？重新使用需再次配对。'))return;
      await api({action:'revoke',id:device.id,confirmed:true});
      await refresh();status('已撤销 '+device.name+' 的访问权限。');
    });
    row.append(text,revoke);return row;
  }));
  status('当前已绑定 '+devices.length+' 台设备。');
}
el('generate').onclick=e=>perform(e,async()=>{
  if(!confirm('配对即可使用本机的聊天、工单、审批和文件。确认仅本人使用？旧配对码将失效。'))return;
  const {offer,expiresAt}=await api({action:'offer',confirmed:true});
  hideCode();
  el('offer').value=offer;el('offer-panel').hidden=false;
  status('在手机打开同一主机的 /network 页面并输入配对码。有效至 '+new Date(expiresAt).toLocaleTimeString()+'。');
  timer=setTimeout(()=>{hideCode();status('配对码已过期。');},Math.max(0,Date.parse(expiresAt)-Date.now()));
});
el('reload-devices').onclick=e=>perform(e,refresh);
el('copy-offer').onclick=e=>perform(e,async()=>{
  await navigator.clipboard.writeText(el('offer').value);
  status('已复制。请保密，并在十分钟内完成绑定。');
});
el('reveal').onclick=()=>{
  const show=el('offer').type==='password';
  el('offer').type=show?'text':'password';el('reveal').textContent=show?'隐藏配对码':'显示配对码';
};
el('cancel-offer').onclick=e=>perform(e,async()=>{
  await api({action:'cancel',confirmed:true});
  hideCode();status('未使用的配对码已作废。');
});
el('redeem').onsubmit=e=>perform(e,async()=>{
  if(!window.isSecureContext)throw Error('请从本机或私网 HTTPS 地址打开此页面。');
  const name=el('phone-name').value.trim(),offer=el('phone-code').value.trim();
  const {credential}=await api({offer,name},true);
  el('phone-code').value='';
  localStorage.setItem('pangdun-token',credential);
  status('已绑定，正在进入会话。');
  location.replace('/');
});
try{
  if((window.crewbotDeviceToken || localStorage.getItem('pangdun-token')))await refresh();
  else el('redeem').hidden=false;
}catch(e){
  if(e.status===401&&window.crewbotDeviceToken){
    el('device-error').textContent='授权已失效。请在右上菜单的连接设置重新配对。';
    const again=document.createElement('button');
    again.textContent='打开连接设置';
    again.onclick=()=>window.CrewSession?.postMessage('reconnect');
    el('device-error').after(again);
  }
  else if(e.status===401)el('redeem').hidden=false;
  else if(e.status===403)status('已通过设备授权登录。请在主机管理其他设备。');
  else el('device-error').textContent=e.message;
}
