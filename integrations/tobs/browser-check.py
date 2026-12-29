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
    left.locator("#pair summary").press("Enter")
    capture(left, "network-desktop")
    right.locator("#reload-devices").press("Enter")
    right.get_by_role("button", name="撤销 移动演示").press("Enter")
    expect(right.locator("#device-status")).to_contain_text("已撤销")
    phone.reload()
    expect(phone.locator("#redeem")).to_be_visible()
    print("PASS two hosts, private offer, mobile viewport, approval, download, checked return, revocation")
