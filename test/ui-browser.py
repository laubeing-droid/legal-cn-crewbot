"""可选离线界面验收。需要 Chromium 和 Python Playwright，不安装项目依赖。"""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sqlite3
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright, expect


def verify(browser, url, credential, output, width, height, ledger):
    page = browser.new_page(viewport={"width": width, "height": height},
                            locale="zh-CN", has_touch=width < 760, is_mobile=width < 760)
    page.set_default_timeout(6500)
    errors, checks = [], []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" and "404" not in m.text else None)
    accept = True
    page.on("dialog", lambda d: d.accept() if accept else d.dismiss())
    el = page.locator
    keys = page.keyboard.press
    cdp = page.context.new_cdp_session(page)

    def visit(path):
        page.goto(url + path, wait_until="domcontentloaded")

    def capture(name):
        page.evaluate("document.fonts.ready")
        page.wait_for_timeout(150)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), name
        tree = cdp.send("Accessibility.getFullAXTree")["nodes"]
        roles = {"button", "link", "textbox", "searchbox", "combobox", "spinbutton", "checkbox", "tab", "DisclosureTriangle"}
        controls = [item for item in tree if not item["ignored"] and item["role"]["value"] in roles]
        unnamed = [item["role"]["value"] for item in controls if not item.get("name", {}).get("value", "").strip()]
        assert controls and not unnamed, (name, unnamed)
        assert not errors, errors
        screenshot = f"{width}-{name}.png"
        page.screenshot(path=output / screenshot)
        checks.append({"view": name, "width": width, "height": height, "controls": len(controls),
                       "roles": dict(Counter(item["role"]["value"] for item in controls)),
                       "unnamed": len(unnamed), "horizontalOverflow": False, "screenshot": screenshot})
        print(width, name, "controls", len(controls), flush=True)

    visit("/")
    expect(el("#auth-token")).to_be_focused()
    expect(el("#auth-token")).to_have_attribute("type", "password")
    capture("login")
    keys("Tab")
    expect(el("#auth-submit")).to_be_focused()
    keys("Shift+Tab")
    expect(el("#auth-token")).to_be_focused()
    el("#auth-token").fill(credential)
    keys("Enter")
    expect(el("#contacts .room-link")).to_have_count(3)
    expect(el("#review-count")).to_have_text("0")
    capture("home")
    keys("Control+k")
    expect(el(".commands input")).to_be_focused()
    el(".commands input").fill("审批")
    keys("ArrowDown")
    expect(el(".results a").first).to_be_focused()
    capture("commands")
    keys("Escape")
    el("#contacts button").first.press("Enter")
    el("#draft").fill("我想整理项目周报，请先帮我列出需要的材料。")
    send_position = el("#send").bounding_box()
    accept = False
    keys("Control+Enter")
    expect(el("#draft")).not_to_have_value("")
    expect(el(".msg")).to_have_count(0)
    accept = True
    keys("Control+Enter")
    expect(el("#messages .bubble")).to_have_count(2)
    assert send_position == el("#send").bounding_box(), "收到回复后发送按钮移动"
    capture("chat")
    el(".reply-go").last.select_option("reply")
    el("#composer input[type=file]").set_input_files({"name": "周报（修订稿）.txt", "mimeType": "text/plain", "buffer": b"synthetic"})
    expect(el(".attach-name")).to_contain_text("已暂存")
    el("#draft").fill("这是本周的资料。")
    keys("Meta+Enter")
    expect(el(".quote-block").first).to_be_visible()
    with page.expect_download() as attachment:
        el(".attachment-list a").first.press("Enter")
    assert attachment.value.path().read_bytes() == b"synthetic"
    # 模拟壳传入内存凭据和下载桥。设备凭据不会出现在下载 URL 中。
    page.evaluate("""() => {
        window.crewbotDeviceToken = localStorage.getItem("pangdun-token");
        localStorage.removeItem("pangdun-token");
        window.CrewDownloads = {postMessage: url => {window.requestedFile = url}};
    }""")
    assert page.evaluate("Boolean(CrewUI.token())")
    el(".attachment-list a").first.press("Enter")
    assert page.evaluate("""() => {
        const file = new URL(window.requestedFile);
        return file.origin === location.origin && file.pathname.startsWith('/api/attachments/') &&
            !file.href.includes(CrewUI.token()) && !localStorage.getItem("pangdun-token");
    }""")
    page.evaluate("localStorage.setItem('pangdun-token', window.crewbotDeviceToken)")
    page.reload()
    expect(el(".attachment-list a").first).to_be_visible()
    expect(el(".quote-block").first).to_be_visible()
    capture("attachment")
    el("#room-work").press("Enter")
    expect(el("#worker")).to_have_value("chief")
    el("#goal").fill("生成项目周报文档")
    expect(el("#require-artifact")).not_to_be_checked()
    el("#require-artifact").press("Space")
    expect(el("#require-artifact")).to_be_checked()
    keys("Tab")
    expect(el("#work-submit")).to_be_focused()
    dispatch_position = el("#work-submit").bounding_box()
    capture("dispatch")
    keys("Enter")
    allow = page.get_by_role("button", name="允许一次", exact=True).first
    expect(allow).to_be_visible()
    expect(el("#require-artifact")).not_to_be_checked()
    expect(el("#work-tasks")).to_contain_text("必须交付文件")
    assert dispatch_position == el("#work-submit").bounding_box(), "交办后提交按钮移动"
    allow.focus()
    el(".approval-card").evaluate("card => card.scrollIntoView({block:'start'})")
    capture("approval")
    # 仅回拨临时团队的这张测试审批，模拟次日上午打开任务。
    with sqlite3.connect(ledger) as db:
        assert db.execute("UPDATE approvals SET expires_at='2000-01-01T00:00:00.000Z' WHERE decision='pending'").rowcount == 1
    db.close()
    page.reload()
    renew = page.get_by_role("button", name="重新提审原操作")
    renew.focus()
    expect(allow).not_to_be_visible()
    el(".approval-card").evaluate("card => card.scrollIntoView({block:'start'})")
    capture("renew")
    renew.press("Enter")
    expect(allow).to_be_visible()
    allow.press("Enter")
    with page.expect_download() as artifact:
        el(".work-card a[download]").first.press("Enter")
    assert "合成验收" in artifact.value.path().read_text()
    expect(el("#work-tasks .work-badge").first).to_have_text("已交付 · 文件已核验")
    el("#work-tasks article").first.evaluate("card => card.scrollIntoView({block:'start'})")
    capture("delivery")
    el("#history-query").fill("不存在的目标")
    el("#history-query").press("Enter")
    expect(el("#filter-count")).to_contain_text("当前页 0 项")
    el("#history-query").fill("sample-result-")
    el("#history-query").press("Enter")
    expect(el("#filter-count")).to_contain_text("当前页 1 项")
    el("#history-reset").focus()
    capture("task-search")
    el("#history-reset").press("Enter")
    expect(el("#filter-count")).to_have_text("当前 1 项")
    el("#work-filter").select_option("review")
    expect(el("#filter-count")).to_have_text("当前 0 项")
    el("#work-filter").select_option("done")
    expect(el("#filter-count")).to_have_text("当前 1 项")
    el("#work-filter").select_option("text")
    expect(el("#filter-count")).to_have_text("当前 0 项")
    el("#work-filter").select_option("files")
    expect(el("#filter-count")).to_have_text("当前 1 项")
    el("#ticket-goal").fill("核对合成样例的文件清单")
    el("#ticket-submit").press("Enter")
    expect(el("#tickets h3")).to_have_text("核对合成样例的文件清单")
    read = el("#tickets .work-evidence summary").first
    for _ in range(20):
        if read.is_visible():
            break
        page.wait_for_timeout(150)
        el("#ticket-refresh").press("Enter")
    read.press("Enter")
    expect(el("#tickets .work-preview").last).to_contain_text("fixture.mjs")
    el("#tickets").get_by_role("button", name="置顶", exact=True).press("Enter")
    expect(el(".ticket-pinned")).to_have_text("置顶")
    el("input[aria-label=新标签]").fill("项目")
    el("#tickets").get_by_role("button", name="加标签", exact=True).press("Enter")
    expect(el(".tag-chip")).to_have_text("项目")
    el("#tickets").get_by_role("button", name="按现有证据结案", exact=True).press("Enter")
    expect(el("#tickets")).to_contain_text("已结案")
    el(".tag-chip").focus()
    capture("ticket")
    el("#tickets").get_by_role("button", name="归档", exact=True).press("Enter")
    expect(el("#tickets article")).to_have_count(0)
    el("#ticket-view").select_option("only")
    expect(el(".ticket-archived-badge")).to_have_text("已归档")
    expect(el(".tag-chip")).to_have_text("项目")
    capture("archive")
    el("#tickets").get_by_role("button", name="取消归档").press("Enter")
    expect(el("#tickets article")).to_have_count(0)
    el("#ticket-view").select_option("excluded")
    expect(el(".tag-chip")).to_have_text("项目")
    el("#work-back").press("Enter")
    if width < 760:
        el("#back").press("Enter")
    el("#new-group").press("Enter")
    el("#group-name").fill("项目周报")
    el("#member-picker input").nth(0).check()
    el("#member-picker input").nth(1).check()
    capture("group")
    el("#create-group").press("Enter")
    expect(el("#team-work")).to_be_visible()
    el("#draft").fill("请一起核对资料")
    el("#mention-all").press("Enter")
    el("#composer input[type=file]").set_input_files({"name":"input.txt","mimeType":"text/plain","buffer":b"synthetic"})
    expect(el(".attach-name")).to_contain_text("已暂存")
    el("#send").press("Enter")
    expect(el("#compose-error")).to_contain_text("只选一位")
    expect(el(".msg")).to_have_count(0)
    capture("group-check")
    el(".attach-row button").press("Enter")
    expect(el(".attach-row")).to_have_count(0)
    el("#draft").fill("")
    el("#team-work").press("Enter")
    expect(el("#team-steps fieldset")).to_have_count(2)
    el("#step-add").press("Enter")
    el("#team-steps button:visible").press("Enter")
    expect(el("#team-steps fieldset")).to_have_count(2)
    el("#team-steps textarea").first.fill("列出任务进度")
    el("#team-steps textarea").last.fill("核对数据")
    capture("team")
    el("#team-submit").press("Enter")
    expect(el("#team-items article").first).to_be_visible()
    visit("/overview")
    expect(el(".person")).to_have_count(3)
    el(".person summary").first.press("Enter")
    expect(el("#team-summary")).to_contain_text("生成项目周报文档")
    expect(el("#team-summary")).to_contain_text("待审批")
    capture("overview")
    visit("/bots")
    expect(el("#bot-list")).to_have_value("chief")
    capture("profile")
    el("#select-profile").press("ArrowRight")
    expect(el("#select-tools")).to_be_focused()
    capture("tools")
    keys("ArrowRight")
    el("#skill-name").fill("项目整理")
    el("#skill-save").press("Enter")
    expect(el("#skill-list")).to_contain_text("项目整理")
    capture("skills")
    el("#select-skills").press("ArrowRight")
    el("#memory-text").fill("每周五汇报")
    el("#memory-source").fill("我的安排")
    el("#memory-add").press("Enter")
    el(".memory-row > button").first.press("Enter")
    el("#edit-text").fill("改为每周三汇报")
    el("#edit-source").fill("调整例会时间")
    capture("correct")
    el("#save-edit").press("Enter")
    expect(el("#memory-list")).to_contain_text("第 2 版")
    el(".memory-row summary").first.press("Enter")
    expect(el(".memory-row details")).to_contain_text("每周五汇报")
    capture("history")
    el(".memory-row details button").first.press("Enter")
    expect(el("#edit-send")).not_to_be_checked()
    expect(el("#edit-text")).to_have_value("每周五汇报")
    el("#edit-source").fill("恢复原计划")
    el("#save-edit").press("Enter")
    expect(el("#memory-list")).to_contain_text("第 3 版")
    el("#bot-list").select_option("math")
    expect(el("#memory-status")).to_contain_text("还没有记忆")
    expect(el(".memory-row")).to_have_count(0)
    el("#select-memory").press("ArrowRight")
    capture("automation")
    keys("End")
    expect(el("#tab-analyze")).to_be_visible()
    expect(el("#analyze-list")).to_contain_text("核对合成样例的文件清单")
    capture("analysis")
    el("#new-bot").press("Enter")
    expect(el("#bot-key")).to_have_attribute("type", "password")
    expect(el("#bot-url")).to_have_value("https://api.deepseek.com")
    el("#bot-url").fill("https://API.DeepSeek.com:443/v1")
    expect(el("#bot-key")).to_have_value("DEEPSEEK_API_KEY")
    el("#bot-url").fill("http://127.0.0.1:11434/v1")
    expect(el("#bot-key")).to_have_value("")
    expect(el("#credential-note")).to_be_visible()
    expect(el("#credential-note")).to_contain_text("已清空原密钥引用")
    el("#bot-key").fill("LOCAL_INFERENCE_KEY")
    el("#bot-url").fill("http://127.0.0.1:11434/v2")
    expect(el("#bot-key")).to_have_value("LOCAL_INFERENCE_KEY")
    el("#bot-id").fill("helper")
    el("#bot-name").fill("项目助理")
    el("#bot-voice").check()
    el("#bot-limit").fill("300")
    el("#bot-reasoning").select_option("medium")
    el("#bot-save").press("Enter")
    expect(el("#bot-error")).to_contain_text("已保存")
    page.reload()
    el("#bot-list").select_option("helper")
    expect(el("#bot-voice")).to_be_checked()
    expect(el("#bot-key")).to_have_value("LOCAL_INFERENCE_KEY")
    el("#bot-voice").focus()
    capture("voice")
    el("#bot-advanced summary").press("Enter")
    el("#bot-url").fill("http://127.0.0.1:12000/v2")
    expect(el("#bot-key")).to_have_value("")
    expect(el("#credential-note")).to_be_visible()
    el("#bot-key").fill("ANOTHER_LOCAL_KEY")
    # 表单值被自动填充但未触发输入事件时，保存前必须停下让用户核对。
    el("#bot-url").evaluate("field => field.value='http://127.0.0.1:11434/v1'")
    el("#bot-save").press("Enter")
    expect(el("#bot-key")).to_be_focused()
    expect(el("#bot-key")).to_have_value("")
    expect(el("#credential-note")).to_be_visible()
    el("#bot-voice").uncheck()
    el("#bot-save").press("Enter")
    expect(el("#bot-error")).to_contain_text("已保存")
    page.reload()
    el("#bot-list").select_option("helper")
    expect(el("#bot-voice")).not_to_be_checked()
    expect(el("#bot-key")).to_have_value("")
    el("#bot-advanced summary").press("Enter")
    expect(el("#bot-reasoning")).to_have_value("medium")
    expect(el("#bot-limit")).to_have_value("300")
    el("#bot-limit").focus()
    capture("connection")
    el("#bot-maintenance summary").press("Enter")
    delete = page.get_by_role("button",name="删除同事 项目助理")
    accept = False
    delete.press("Enter")
    expect(delete).to_be_visible()
    accept = True
    delete.press("Enter")
    expect(delete).to_have_count(0)
    visit("/routines")
    el("#routine-title").fill("整理工作清单")
    el("#routine-goal").fill("按优先级列出当日工作")
    el("#routine-interval").fill("1440")
    el("#routine-create").press("Enter")
    expect(el("#routine-list")).to_contain_text("已暂停")
    capture("routines")
    accept = False
    el("#routine-list button").first.press("Enter")
    expect(el("#routine-list")).to_contain_text("已暂停")
    accept = True
    el("#routine-list button").first.press("Enter")
    expect(el("#routine-list")).to_contain_text("启用中")
    el("#routine-list button").first.press("Enter")
    expect(el("#routine-list")).to_contain_text("已暂停")
    visit("/network")
    expect(el("#generate")).to_be_visible()
    el("#reload-devices").press("Enter")
    capture("devices")
    visit("/")
    expect(el("#review-count")).to_have_text("1")
    if width < 760:
        el("#back").press("Enter")
    el("#sign-out").press("Enter")
    expect(el("#auth-token")).to_be_focused()
    assert not page.evaluate("Boolean(localStorage.getItem('pangdun-token'))")
    assert not errors, errors
    page.close()
    return checks


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("output", type=Path)
    cli.add_argument("--browser", default=shutil.which("chromium"))
    args = cli.parse_args()
    args.output.mkdir(exist_ok=True, parents=True)
    checks = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=args.browser, chromium_sandbox=True)
        try:
            for width,height in [(1300,820), (390,844), (320,640)]:
                with TemporaryDirectory() as home:
                    credential = secrets.token_urlsafe(32)
                    samples = Path(home) / "samples"
                    samples.mkdir()
                    (samples / "fixture.mjs").write_text("export const demo=true;\n")
                    settings = dict(PATH=os.environ["PATH"], HOME=home, PANGDUN_DATA=home+"/ui", PANGDUN_PORT="0",
                                    CREWBOT_ANALYSIS_SOURCES=json.dumps({"example": str(samples)}),
                                    PANGDUN_TOKEN=credential, CREWBOT_MEMORY_KEY=secrets.token_urlsafe(32), PANGDUN_SYNTHETIC="1")
                    proc = subprocess.Popen(["node","src/cli.mjs"],cwd=Path(__file__).resolve().parents[1],
                                            env=settings,stdout=subprocess.PIPE,text=True)
                    try:
                        url = re.search(r"http://127\.0\.0\.1:\d+", proc.stdout.readline()).group(0)
                        checks.extend(verify(browser, url, credential, args.output, width, height, Path(home)/"ui"/"pangdun.sqlite"))
                    finally:
                        proc.terminate()
                        proc.wait(8)
            report = {"chromium":browser.version,"checks":checks}
            (args.output / "audit.json").write_text(json.dumps(report, indent=2)+"\n")
        finally:
            browser.close()


if __name__ == "__main__":
    main()
