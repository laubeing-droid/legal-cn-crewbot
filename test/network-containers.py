"""Isolated private bridge. Requires Docker, Node 26 dependencies and the imported fixture generators."""
import io, json, secrets, hashlib, subprocess, time, uuid, base64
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

def host(stack,bridge,name):
    cid=docker('run','-d','--user','node','--cap-drop','ALL','--network',bridge,IMAGE,'sleep','900')
    stack.callback(docker,'rm','-f',cid)
    assert docker('inspect','-f','{{len .Mounts}}',cid)=='0'
    # Install application files before creating any data, never mount the source checkout.
    files=['src','public','test/network-container.mjs','integrations/tobs/node_modules/@noble',
           'integrations/tobs/node_modules/zod']+[str(f.relative_to(ROOT)) for f in (ROOT/'integrations/tobs').glob('*.mjs')]
    archive=subprocess.check_output(['tar','-cf','-',*files],cwd=ROOT)
    subprocess.run(['docker','exec','-i',cid,'tar','-xf','-','-C','/tmp'],input=archive,check=True)
    pipe=subprocess.Popen(['docker','exec','-i','-w','/tmp',cid,'node','test/network-container.mjs',name],
                          stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
    stack.callback(pipe.stdin.close)
    def api(action=None,**params):
        pipe.stdin.write(json.dumps(dict(action=action,**params))+'\n')
        pipe.stdin.flush()
        result=json.loads(pipe.stdout.readline())
        assert 'error' not in result,result
        return result['result']
    return api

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

def send(name,data):
    req=dict(action='send',host=office['hostId'],bot='chief',peer='math',body='请核对并回传 '+name,requestId=uuid.uuid4().hex)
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
    for index,(name,data) in enumerate(samples()):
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
