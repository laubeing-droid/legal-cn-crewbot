"""Isolated private bridge. Requires Docker, Node 26 dependencies and the imported fixture generators."""
import os, sys, io, json, secrets, hashlib, subprocess, time, uuid, base64
from pathlib import Path
from urllib.parse import quote
from contextlib import ExitStack
from PIL import Image
from docx import Document
from pptx import Presentation
from openpyxl import Workbook
from reportlab.pdfgen.canvas import Canvas

ROOT=Path(__file__).resolve().parents[1]
IMAGE="node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9"
def docker(*args):
    return subprocess.check_output(['docker',*args],text=True).strip()

def local_model(cid):
    # Ubuntu x64 loader and matching dependencies in the minimal Node image.
    cache=Path(os.environ['CREWBOT_LLM_CACHE']).resolve()
    runtime='llama-b13801-bin-ubuntu-x64.tar.gz'
    weights='Qwen3-1.7B-Q4_K_M.gguf'
    for file,sha in [(runtime,'55a4deab44cd11f9543c1f081e48155137dcc11d4a887116a86aa85b0e85b48f'),
                     (weights,'670a3c9f67783b7323c11c51a9ceebfaa1e67273111ce949cf2dee0437de1894')]:
        with (cache/file).open('rb') as f:assert hashlib.file_digest(f,'sha256').hexdigest()==sha
    def copy(folder,*names):
        with subprocess.Popen(['tar','-chf','-',*names],cwd=folder,stdout=subprocess.PIPE) as archive:
            subprocess.run(['docker','exec','-i',cid,'tar','-xf','-','-C','/tmp'],stdin=archive.stdout,check=True)
            assert archive.wait()==0
    copy(cache,runtime,weights)
    copy('/lib/x86_64-linux-gnu','ld-linux-x86-64.so.2','libstdc++.so.6','libgcc_s.so.1','libc.so.6',
         'libm.so.6','libssl.so.3','libcrypto.so.3','libgomp.so.1','libz.so.1')
    docker('exec','-w','/tmp',cid,'tar','-xzf',runtime)
    process=subprocess.Popen(['docker','exec','-w','/tmp/llama-b13801',cid,'/tmp/ld-linux-x86-64.so.2','--library-path','/tmp:/tmp/llama-b13801',
           './llama-server','-m','/tmp/'+weights,'-a','Qwen3-1.7B','--host','127.0.0.1','--port','19895',
           '--no-webui','-c','8192','-t','3','-np','1','--temp','0','--seed','42','--reasoning','off','--jinja','--log-disable'])
    time.sleep(1)
    assert process.poll() is None
    docker('exec',cid,'node','--input-type=module','-e', '''
      for(let i=0;i<100;i++){
        if(await fetch('http://127.0.0.1:19895/health').then(r=>r.ok,()=>false))process.exit(0);
        await new Promise(resolve=>setTimeout(resolve,250));
      }
      process.exit(1);
    ''')
    return 'Qwen3-1.7B'

def host(stack,bridge,name):
    cid=docker('run','-d','--user','node','--cap-drop','ALL','--network',bridge,IMAGE,'sleep','900')
    stack.callback(docker,'rm','-f',cid)
    assert docker('inspect','-f','{{len .Mounts}}',cid)=='0'
    # Install application files before creating any data, never mount the source checkout.
    files=['src','public','test/network-container.mjs','integrations/tobs/node_modules/@noble',
           'integrations/tobs/node_modules/zod']+[str(f.relative_to(ROOT)) for f in (ROOT/'integrations/tobs').glob('*.mjs')]
    archive=subprocess.check_output(['tar','-cf','-',*files],cwd=ROOT)
    subprocess.run(['docker','exec','-i',cid,'tar','-xf','-','-C','/tmp'],input=archive,check=True)
    model=[local_model(cid)] if name=='office' and '--model' in sys.argv else []
    pipe=subprocess.Popen(['docker','exec','-i','-w','/tmp',cid,'node','test/network-container.mjs',name,*model],
                          stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
    stack.callback(pipe.stdin.close)
    def api(action=None,**params):
        pipe.stdin.write(json.dumps(dict(action=action,**params))+'\n')
        pipe.stdin.flush()
        result=json.loads(pipe.stdout.readline())
        assert 'error' not in result,result
        if name=='home' and params.get('download') and '--model' in sys.argv and os.getenv('CREWBOT_CAPTURE'):
            # Export only the authenticated download, after both isolated services have finished.
            received=subprocess.check_output(['docker','exec',cid,'cat','/tmp/download'])
            assert hashlib.sha256(received).hexdigest()==result['result']['hash'].removeprefix('sha256:')
            capture=Path(os.environ['CREWBOT_CAPTURE'])
            capture.mkdir(parents=True,exist_ok=True)
            with (capture/'receipt.txt').open('xb') as out:out.write(received)
        return result['result']
    return api

def boundary():
    data=b'order id,invoice,quantity,notes\n'
    record=b'402,121450,100,hello\n'
    limit=20*1024**2
    data+=record*((limit-len(data))//len(record))
    data+=b' '*(limit-len(data))
    assert len(data)==limit
    # boundary+1 must fail on the server before the peer sees any mail
    right_before=right()['messages']
    left(dict(action='send',host=office['hostId'],bot='chief',peer='math',body='over limit',requestId=uuid.uuid4().hex),
       file=dict(name='extra.csv',data=base64.b64encode(data+b'X').decode()),expect=400)
    assert right()['messages']==right_before
    print('PASS server rejected 20MiB + 1 byte without delivery')
    yield '边界清单.csv',data

def samples():
    png=io.BytesIO()
    Image.frombytes('RGB',(960,640),secrets.token_bytes(960*640*3)).save(png,'PNG')
    yield '图像（原图）.png',png.getvalue()
    pdf=io.BytesIO()
    c=Canvas(pdf);c.drawString(80,700,'CrewBot - network review '+uuid.uuid4().hex);c.save()
    yield '复核报告.pdf',pdf.getvalue()
    doc=io.BytesIO();d=Document();d.add_heading('交付单');d.add_paragraph(uuid.uuid4().hex);d.save(doc)
    yield '会议纪要.docx',doc.getvalue()
    sheet=io.BytesIO();book=Workbook();book.active.append(['交办',uuid.uuid4().hex]);book.save(sheet)
    yield '核对表.xlsx',sheet.getvalue()
    slides=io.BytesIO();deck=Presentation();deck.slides.add_slide(deck.slide_layouts[0]).shapes.title.text='Review '+uuid.uuid4().hex
    deck.save(slides)
    yield '汇报.pptx',slides.getvalue()
    yield '长文本.txt',('本周工作记录\n'*18000+uuid.uuid4().hex).encode()

def send(name,data,goal=None):
    req=dict(action='send',host=office['hostId'],bot='chief',peer='math',body=goal or '请核对并回传 '+name,requestId=uuid.uuid4().hex)
    file=dict(name=name,data=base64.b64encode(data).decode())
    sent=left(req,file=file)['messages'][0]
    assert sent['state']=='sent'
    assert left(req,file=file)['messages'][0]['id']==sent['id']
    msg=right()['messages'][0]
    assert not msg['attachment']['ready'] and msg['state']=='pending'
    assert msg['attachment']['hash']=='sha256:'+hashlib.sha256(data).hexdigest()
    return sent,msg

def url(msg):
    return '/api/network/files/'+msg['id']+'/'+quote(msg['attachment']['name'])

with ExitStack() as stack:
    network='crewbot-files-'+secrets.token_hex(5)
    docker('network','create','--internal',network)
    stack.callback(docker,'network','rm',network)
    left,right=[host(stack,network,n) for n in ('home','office')]
    home,office=left()['self'],right()['self']
    assert home['origin']!=office['origin'] and home['publicKey']!=office['publicKey']
    print('Private LAN, separate storage, no mounts:',home['origin'],office['origin'],flush=True)
    left(dict(action='admit',peer=office));right(dict(action='admit',peer=home))
    left(dict(action='refresh'))
    if '--model' in sys.argv:
        code=str(10000+secrets.randbelow(90000))
        data=('Delivery reference: '+code+'\nDestination: Shanghai\n').encode()
        sent,msg=send('dispatch.txt',data,'请读取随单文本，把里面的五位交付编号单独写入 receipt.txt。文件中只写五位数字，不加其他内容。')
        accepted=right(dict(action='accept',id=msg['id'],acceptHash=msg['attachment']['hash'],requireArtifact=True))['messages'][0]
        path='/api/work/'+accepted['task']
        def settled():
            for _ in range(600):
                item=right(path=path)
                if item['state'] not in ('queued','running'):return item
                time.sleep(.25)
            raise TimeoutError('Task did not settle')
        item=settled()
        call=item.get('approval')
        assert call and call['call']['name']=='create_file' and call['call']['args']==dict(path='receipt.txt',content=code),item
        right(dict(action='restart'))
        assert right(path=path)['approval']==call
        print('Qwen3-1.7B read',accepted['workspaceName'],'and requested receipt.txt. Same ticket and approval after SIGKILL:',item['id'])
        right(dict(allow=True,approvalId=call['approvalId'],argHash=call['argHash']),path=path+'/approval',asDevice=True)
        result=settled()
        assert result['state']=='completed',result
        calls=[e['payload'] for e in right(path=path+'/events') if e['event']=='tool.call']
        assert any(c['name']=='read_file' and c['path']==accepted['workspaceName'] for c in calls)
        assert sum(c['name']=='create_file' for c in calls)==1
        print('Observed tool calls:',[(c['name'],c['path']) for c in calls])
        artifact,=result['verification']['verifiedArtifacts']
        right(dict(action='reply',id=msg['id'],body=result['result'],requestId=uuid.uuid4().hex,transfer=True,artifact=artifact))
        arrived=left()['messages'][0]
        assert arrived['state']=='result' and arrived['parent']==sent['id']
        left(dict(action='collect',id=arrived['id']),asDevice=True)
        final=left(path=url(arrived),download=True,asDevice=True)
        assert final==dict(hash='sha256:'+hashlib.sha256(code.encode()).hexdigest(),size=5)
        left(dict(action='revoke',host=office['hostId']))
        if os.getenv('CREWBOT_CAPTURE'):
            capture=Path(os.environ['CREWBOT_CAPTURE'])
            with (capture/'dispatch.txt').open('xb') as out:out.write(data)
            assert (capture/'receipt.txt').read_bytes()==code.encode()
            print('PASS downloaded receipt still readable after revoking host')
        print('PASS: input',repr(data),'output receipt.txt',code,final['hash'])
        sys.exit(0)
    full_size='--boundary' in sys.argv
    now=time.monotonic()
    for index,(name,data) in enumerate(boundary() if full_size else samples()):
        sent,msg=send(name,data)
        file=msg['attachment']
        action=dict(action='accept',id=msg['id'],acceptHash=file['hash'],requireArtifact=True)
        right(dict(action='accept',id=msg['id']),expect=409)
        if not index:
            saved=right(action,interrupt=True)
            print('Receiver killed, restarted with',saved['received'],'of',saved['size'],'bytes',flush=True)
            right(path=url(msg),expect=409)
        accepted=right(action)['messages'][0]
        assert accepted['attachment']['ready']
        assert right(path=url(msg),download=True)['hash']==file['hash']
        path='/api/work/'+accepted['task']
        for _ in range(120):
            item=right(path=path)
            if item.get('approval'):break
            time.sleep(.05)
        call=item['approval']
        assert call['call']['name']=='create_file'
        right(dict(allow=True,approvalId=call['approvalId'],argHash=call['argHash']),path=path+'/approval')
        for _ in range(120):
            result=right(path=path)
            if result['state']=='completed':break
            time.sleep(.05)
        assert result['state']=='completed'
        reply=dict(action='reply',id=msg['id'],body=result['result'],requestId=uuid.uuid4().hex)
        right(reply,**{'from':accepted})
        arrived=left()['messages'][0]
        assert arrived['state']=='result' and arrived['parent']==sent['id']
        left(dict(action='collect',id=arrived['id']),asDevice=True)
        left(path=url(arrived),device=True,expect=401)
        final=left(path=url(arrived),download=True,asDevice=True)
        assert final==dict(hash='sha256:'+hashlib.sha256(data).hexdigest(),size=len(data))
        print('PASS',name,final['size'],final['hash'],flush=True)
    if full_size:
        assert len(right(path='/api/work')['tasks'])==1
        print('Seconds including upload, invalid-file rejection, restart, review & downloads',round(time.monotonic()-now,3))
        sys.exit(0)
    sent,m=send('校验.txt',b'integrity')
    left(corrupt=sent['id'])
    assert '散列' in right(dict(action='collect',id=m['id']),expect=409)['error']
    right(path=url(m),expect=409)
    sent,m=send('未领取.txt',b'cancel')
    left(dict(action='withdraw',id=sent['id']))
    right(dict(action='collect',id=m['id']),expect=409)
    sent,m=send('撤销主机.txt',b'revoke')
    left(dict(action='revoke',host=office['hostId']))
    right(dict(action='collect',id=m['id']),expect=409)
    left(dict(action='admit',peer=office))
    right(dict(action='collect',id=m['id']),expect=409)
    print('PASS corruption, withdrawal, host revoke, re-pair isolation, 6 jobs',flush=True)
    assert len(right(path='/api/work')['tasks'])==6
