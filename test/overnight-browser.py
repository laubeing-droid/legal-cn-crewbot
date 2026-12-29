"""Take a fresh local team from browser setup to downloaded work after SIGKILL. Only a loopback llama.cpp is used."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import subprocess
import tempfile
from urllib.request import urlopen
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DEST = Path(os.environ.get("CREWBOT_CAPTURE", ROOT / "dist" / "overnight"))
DEST.mkdir(exist_ok=True, parents=True)
model = "Qwen3-0.6B"
api = "http://127.0.0.1:19891/v1"
with urlopen(api + "/models", timeout=4) as response:
    assert any(item["id"] == model for item in json.load(response)["data"])
goal = "请新建文件 meeting.txt，内容是：周五下午三点，请到二楼会议室参加例会。"
expected = "周五下午三点，请到二楼会议室参加例会。".encode()


def main(home, browser):
    token = secrets.token_urlsafe(32)
    data = Path(home) / "data"
    env = dict(PATH=os.environ["PATH"], HOME=home, PANGDUN_TOKEN=token, PANGDUN_DATA=str(data), PANGDUN_PORT="0")

    def launch():
        process = subprocess.Popen(["node", "src/cli.mjs"], cwd=ROOT, env=env,
                                   text=True, stdout=subprocess.PIPE)
        url = re.search(r"http://127\.0\.0\.1:\d+", process.stdout.readline())
        assert url, "CrewBot 未启动"
        return process, url.group()

    def audit():
        with sqlite3.connect((data / "pangdun.sqlite").as_uri() + "?mode=ro", uri=True) as db:
            rows = db.execute("SELECT id,state FROM tickets WHERE kind='work'").fetchall()
            assert len(rows) == 1, rows
            job, state = rows[0]
            one = db.execute("SELECT approval_id FROM approvals WHERE ticket_id=?", (job,)).fetchall()
            assert len(one) == 1, one
            calls = db.execute("SELECT count(*) FROM crew_events WHERE task_id=? AND event='tool.call'", (job,)).fetchone()[0]
            return job, one[0][0], state, calls

    proc, url = launch()
    page = browser.new_page(locale="zh-CN", viewport={"width": 1240, "height": 840})
    page.on("dialog", lambda dialog: dialog.accept())
    at = page.locator
    try:
        page.goto(url)
        at("#auth-token").fill(token)
        at("#auth-submit").press("Enter")
        expect(at("#contacts button").first).to_be_visible()
        for bot, name, role in [("reader", "核对员", "只使用中文，回答简洁。"),
                                ("clerk", "文员", "You are an assistant that uses tools to create documents.")]:
            page.goto(url + "/bots?new=1")
            expect(at("#bot-url")).to_have_value("https://api.deepseek.com")
            at("#bot-id").fill(bot)
            at("#bot-name").fill(name)
            at("#bot-role").fill(role)
            at("#bot-url").fill(api)
            expect(at("#bot-key")).to_have_value("")
            at("#bot-model").fill(model)
            at("#bot-limit").fill("512")
            at("#bot-protocol").select_option("chat")
            if bot == "clerk":
                at("[data-tab=tools]").press("Enter")
                at("#tool-create_file").check()
                at("#tool-save").press("Enter")
            else:
                at("#bot-save").press("Enter")
            expect(at("#bot-error")).to_contain_text("已保存")
        page.goto(url)
        at("#new-group").press("Enter")
        at("#group-name").fill("例会准备")
        for name in ["核对员", "文员"]:
            at("#member-picker").get_by_text(name).click()
        at("#create-group").press("Enter")
        at("#recipient").select_option("reader")
        at("#draft").fill("宿舍有5个人，每人都带来了2本书。一共有多少本书？")
        at("#send").press("Enter")
        expect(at("#messages .bubble")).to_have_count(2, timeout=65000)
        expect(at("#messages .bubble").last).to_contain_text(re.compile("10|十"))
        page.screenshot(path=DEST / "group.png")
        at("#room-work").press("Enter")
        at("#worker").select_option("clerk")
        at("#goal").fill(goal)
        at("#require-artifact").check()
        # Drop a real 202 after the server committed. A fresh page must not create a second job.
        def lose_ack(route):
            response = route.fetch()
            assert response.status == 202
            route.abort("connectionreset")
        page.route("**/api/work", lose_ack, times=1)
        at("#work-submit").press("Enter")
        expect(at("#dispatch-status")).to_contain_text("未收到交办回执")
        page.reload()
        at("#worker").select_option("clerk")
        at("#goal").fill(goal)
        at("#require-artifact").check()
        at("#work-submit").press("Enter")
        expect(at("#dispatch-status")).to_contain_text("已交给")
        expect(at(".approval-card")).to_contain_text("meeting.txt", timeout=90000)
        job, approval, state, calls = audit()
        assert state == "awaiting_approval" and calls == 0
        print("PASS browser created two local roles, one group reply, file awaiting approval", job, flush=True)
        proc.kill()
        proc.wait(10)
        page.close()
        env["PANGDUN_PORT"] = url.rsplit(":", 1)[1]
        proc, url = launch()
        page = browser.new_page(locale="zh-CN", viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        at = page.locator
        page.goto(url)
        at("#auth-token").fill(token)
        at("#auth-submit").tap()
        expect(at("#review-count")).to_have_text("1")
        at("#review-count").tap()
        expect(at(".approval-card")).to_contain_text(expected.decode())
        assert audit() == (job, approval, "awaiting_approval", 0)
        at(".approval-card .primary").first.tap()
        at("#work-filter").select_option("all")
        expect(at(".work-badge").first).to_contain_text("文件已核验", timeout=90000)
        assert audit() == (job, approval, "completed", 1)
        target = data / "crewbot-workspaces" / "clerk" / "meeting.txt"
        assert target.read_bytes() == expected
        target.write_text("之后的另一版", encoding="utf-8")
        at("#history-query").fill("meeting.txt")
        at("#history-query").press("Enter")
        expect(at("#filter-count")).to_contain_text("当前页 1 项")
        with page.expect_download() as downloaded:
            at(".work-card a[download]").tap()
        result = downloaded.value.path().read_bytes()
        assert result == expected and target.read_bytes() != expected
        at(".work-card").first.evaluate("n=>n.scrollIntoView({block:'start'})")
        page.screenshot(path=DEST / "received.png")
        (DEST / "meeting.txt").write_bytes(result)
        record = dict(model=model, ticket=job, input="two new API roles", answers=1, stopped="SIGKILL",
                      lostResponseDeduped=True, approvalRestored=True, toolCalls=1, originalAfterOverwrite=True, bytes=len(result),
                      sha256=hashlib.sha256(result).hexdigest())
        (DEST / "result.json").write_text(json.dumps(record, indent=2)+"\n", encoding="utf-8")
        print("PASS", record)
    finally:
        page.close()
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=12)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home, sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.environ.get("CREWBOT_BROWSER") or shutil.which("chromium"),
                                      chromium_sandbox=True)
        try:
            main(home, chromium)
        finally:
            chromium.close()
