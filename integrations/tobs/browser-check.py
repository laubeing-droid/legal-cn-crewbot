"""Independent headless Chromium contexts: 2 hosts, 1 phone viewport and no external account."""
import json
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import tempfile
from contextlib import ExitStack
from playwright.sync_api import sync_playwright, expect

ROOT = pathlib.Path(__file__).resolve().parents[2]
CAPTURE = pathlib.Path(os.environ.get("CREWBOT_CAPTURE", ROOT / "dist" / "network-check"))
CAPTURE.mkdir(parents=True, exist_ok=True)


def stop(proc):
    proc.terminate()
    proc.wait(timeout=8)


def host(group, browser, name):
    home = pathlib.Path(group.enter_context(tempfile.TemporaryDirectory()))
    (home / "settings.json").write_text(json.dumps({"name": name, "port": 0, "publish": ["chief", "math"]}))
    token = secrets.token_urlsafe(32)
    proc = subprocess.Popen(["node", "src/cli.mjs"], cwd=ROOT, stdout=subprocess.PIPE,
                            env={"PATH": os.environ["PATH"], "CREWBOT_TOBS_HOME": str(home),
                                 "PANGDUN_DATA": str(home / "data"), "PANGDUN_SYNTHETIC": "1",
                                 "PANGDUN_PORT": "0", "PANGDUN_TOKEN": token})
    group.callback(stop, proc)
    url = re.search(r'http://127\.0\.0\.1:\d+', proc.stdout.readline().decode()).group(0)
    tab = browser.new_page(viewport={"width": 1280, "height": 860}, locale="zh-CN")
    tab.on("dialog", lambda dialog: dialog.accept())
    tab.goto(url)
    tab.locator("#auth-token").fill(token)
    tab.locator("#auth-submit").press("Enter")
    tab.locator("#contacts button").first.wait_for()
    tab.goto(url + "/network")
    tab.locator("#own").wait_for()
    return url, tab


def capture(tab, name):
    # Close identity details and mask all ephemeral offers, including in the accessibility tree.
    assert tab.locator("#offer-panel").is_hidden()
    assert not tab.locator("#pair").evaluate("node => node.open")
    assert tab.evaluate("document.documentElement.scrollWidth <= innerWidth")
    tab.screenshot(path=CAPTURE / (name + ".png"), full_page=True)
    tree = tab.locator("body").aria_snapshot()
    if name == "return-phone":
        assert "确认发送全文" in tree and "取消" in tree
    else:
        assert "跨机协作" in tree and "刷新" in tree
    (CAPTURE / (name + ".txt")).write_text(tree, encoding="utf-8")


with ExitStack() as stack:
    pw = stack.enter_context(sync_playwright())
    browser = pw.chromium.launch(executable_path=os.environ.get("CREWBOT_BROWSER") or shutil.which("chromium"),
                                 headless=True, chromium_sandbox=True)
    stack.callback(browser.close)
    left_url, left = host(stack, browser, "家里")
    right_url, right = host(stack, browser, "办公室")
    for me, peer in [(left, right), (right, left)]:
        me.locator("#invitation").fill(peer.locator("#own").input_value())
        me.locator("#pair-form button").press("Enter")
        expect(me.locator("#paired")).to_contain_text("撤销")
    left.locator("#refresh").press("Enter")
    left.locator("#body").fill("请整理一份验收报告")
    left.locator("#to").select_option(index=1)
    left.locator("#send button").press("Enter")
    expect(left.locator("#mail")).to_contain_text("已送达")
    right.locator("#refresh").press("Enter")
    right.get_by_role("button", name="接单", exact=True).press("Enter")
    expect(right.locator("#mail")).to_contain_text("查看工单")
    right.locator("#generate").press("Enter")
    right.locator("#offer").wait_for()
    assert right.locator("#offer").get_attribute("type") == "password"
    phone = browser.new_page(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, locale="zh-CN")
    phone.on("dialog", lambda dialog: dialog.accept())
    phone.goto(right_url + "/network")
    phone.locator("#phone-name").fill("移动演示")
    phone.locator("#phone-code").fill(right.locator("#offer").input_value())
    phone.locator("#redeem button").tap()
    phone.wait_for_url(right_url + "/")
    phone.goto(right_url + "/network")
    phone.locator("#mail a").first.tap()
    phone.locator(".approval-card .primary").first.tap()
    with phone.expect_download() as pending:
        phone.locator("a[download]").first.tap()
    assert "合成验收交付" in pending.value.path().read_text(encoding="utf-8")
    phone.goto(right_url + "/network")
    phone.get_by_role("button", name="回传结果", exact=True).tap()
    expect(phone.locator("#mail")).to_contain_text("回传已送达")
    capture(phone, "network-phone")
    left.locator("#refresh").press("Enter")
    expect(left.locator("#mail")).to_contain_text("已收到结果")
    left.locator("#body").fill("请另外交付一份可保存的文字记录")
    left.locator("#send button").press("Enter")
    expect(left.locator("#mail article")).to_have_count(3)
    right.locator("#refresh").press("Enter")
    right.get_by_label("接单后必须交付文件").check()
    right.get_by_role("button", name="接单", exact=True).press("Enter")
    expect(right.locator("#mail a")).to_have_count(2)
    phone.reload()
    phone.locator("#mail a").first.tap()
    phone.locator(".approval-card .primary").first.tap()
    expect(phone.locator(".work-card").first).to_contain_text("文件已核验")
    with phone.expect_download() as original:
        phone.locator(".work-card a[download]").first.tap()
    phone.goto(right_url + "/network")
    phone.get_by_role("button", name=re.compile("核对并回传正文")).tap()
    expect(phone.locator("#send-file-body")).to_contain_text("合成验收交付")
    capture(phone, "return-phone")
    phone.locator("#send-file-confirm").tap()
    expect(phone.locator("#mail article").first).to_contain_text("已送达")
    left.locator("#refresh").press("Enter")
    expect(left.get_by_text("保存回传正文",exact=True)).to_have_count(2)
    with left.expect_download() as delivered:
        left.get_by_text("保存回传正文",exact=True).first.press("Enter")
    assert original.value.path().read_bytes() == delivered.value.path().read_bytes()
    print("PASS verified full text from the original task, byte-identical download")
    left.locator("#pair summary").press("Enter")
    capture(left, "network-desktop")
    # A genuine PNG, carried as a file. The phone returns only the bytes it actually received.
    png=(ROOT/'docs/ui/390-home.png').read_bytes()
    left.locator("#body").fill("复核这张界面图，原样交还附件")
    left.locator('#dispatch-file').set_input_files({'name':'协作（原图）.png','mimeType':'image/png','buffer':png})
    left.locator('#send button').press('Enter')
    expect(left.locator('#mail article').first).to_contain_text('协作（原图）.png')
    phone.reload()
    first=phone.locator('#mail article').first
    expect(first).to_contain_text('等待领取')
    first.get_by_role('button',name='领取文件').tap()
    expect(first).to_contain_text('已核验原件')
    with phone.expect_download() as received:
        first.get_by_role('link',name='下载 协作（原图）.png').tap()
    assert received.value.path().read_bytes()==png
    phone.locator('#inbox-link').tap()
    phone.get_by_label('筛选跨机往来').select_option('pending')
    expect(phone.locator('#mail article')).to_have_count(1)
    capture(phone,'file-incoming')
    phone.get_by_label('筛选跨机往来').select_option('all')
    first.get_by_role('button',name='接单',exact=True).tap()
    first.get_by_role('link',name=re.compile('查看工单')).tap()
    phone.locator('.approval-card .primary').first.tap()
    expect(phone.locator('.work-card').first).to_contain_text('文件已核验')
    phone.goto(right_url+'/network')
    first.get_by_text('另选本机交付件').tap()
    first.get_by_label('选择本机交付件').set_input_files({'name':'复核.png','mimeType':'image/png','buffer':received.value.path().read_bytes()})
    first.get_by_role('button',name='确认交付文件').tap()
    expect(first).to_contain_text('复核.png')
    left.locator('#refresh').press('Enter')
    received_card=left.locator('#mail article').first
    received_card.get_by_role('button',name='领取文件').press('Enter')
    expect(received_card).to_contain_text('已核验原件')
    with left.expect_download() as back:
        received_card.get_by_role('link',name='下载 复核.png').press('Enter')
    assert back.value.path().read_bytes()==png
    left.get_by_label('筛选跨机往来').select_option('result')
    expect(left.locator('#mail article')).to_have_count(3)
    capture(left,'file-returned')
    print('PASS desktop upload, paired phone collection, approval, upload and owner download',len(png))
    # The other return path sends the ledger's original, without re-uploading it.
    left.locator('#body').fill('请另建并交付一个应归档的文件')
    left.locator('#send button').press('Enter')
    expect(left.locator('#mail article').first).to_contain_text('另建并交付')
    phone.reload()
    first.get_by_label('接单后必须交付文件').check()
    first.get_by_role('button',name='接单',exact=True).tap()
    first.get_by_role('link',name=re.compile('查看工单')).tap()
    phone.locator('.approval-card .primary').first.tap()
    ticket=phone.locator('.work-card').first
    expect(ticket).to_contain_text('文件已核验')
    with phone.expect_download() as generated:
        ticket.locator('a[download]').first.tap()
    ticket.get_by_role('link',name='去原来信核对并回传').tap()
    focused=phone.locator('#mail article[aria-current=true]')
    expect(focused).to_contain_text('另建并交付')
    focused.get_by_role('button',name=re.compile('发送已核验文件')).tap()
    expect(first).to_contain_text('已分享')
    left.locator('#refresh').press('Enter')
    received_card.get_by_role('button',name='领取文件').press('Enter')
    with left.expect_download() as signed:
        received_card.get_by_role('link',name=re.compile('^下载 ')).press('Enter')
    assert signed.value.path().read_bytes()==generated.value.path().read_bytes()
    print('PASS return from original task link and download verified artifact')
    right.locator("#reload-devices").press("Enter")
    right.get_by_role("button", name="撤销 移动演示").press("Enter")
    expect(right.locator("#device-status")).to_contain_text("已撤销")
    phone.reload()
    expect(phone.locator("#redeem")).to_be_visible()
    print("PASS two hosts, private offer, mobile viewport, approval, download, checked return, revocation")
