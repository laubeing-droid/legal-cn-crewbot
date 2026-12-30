"""Reproducible Windows x64 portable packaging from a committed Git revision."""
from pathlib import Path
from tempfile import TemporaryDirectory
import base64, hashlib, json, shutil, subprocess, tarfile, zipfile

root = Path(__file__).resolve().parents[1]
dist = root / "dist"
dist.mkdir(exist_ok=True)
version = "26.15.1"
archive = dist / "crewbot-windows-x64.zip"
node_sha256 = "b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e"
license_sha256 = "1566d3e45ef9276ddbf693d9eb7e4fa60d25261c13f9feebb800158294d88cc8"
# npm integrity for this exact distribution. Also check the extracted .exe
# against https://nodejs.org/dist/v26.15.1/SHASUMS256.txt (win-x64/node.exe).
integrity = "6LRQYrFVRuNSFdNJWoHHZDFSAQKW1uJdmuVAj72hYoYvHp3Uh8hXfGy7PMZYGZI6TSpEdFTny20np5iFT33eXw=="
npm = shutil.which("npm")
if not npm:
    raise SystemExit("Install npm before building the Windows distribution")


def verify(data, digest):
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("Incorrect runtime or license checksum")


def batch(action):
    args = "verify.mjs" if action == "verify" else "launcher.mjs " + action
    return "\r\n".join([
        "@echo off", "setlocal", "chcp 65001 >nul",
        'cd /d "%~dp0" || exit /b 1',
        'set "NODE_OPTIONS="', 'set "NODE_PATH="', 'set "PATH=%~dp0runtime;%PATH%"',
        '"runtime\\node.exe" windows\\' + args,
        'set "status=%errorlevel%"',
        "pause" if action in ("stop","verify","backup","restore","status","startup-on","startup-off",
                              "network-on","network-off","phone-on","phone-off") else 'if not "%status%"=="0" pause',
        "exit /b %status%", "",
    ])


launchers = {"双击启动":"start", "离线体验":"demo", "配置密钥":"configure",
             "重启正式团队":"restart", "停止服务":"stop", "验证安装":"verify",
             "备份正式团队":"backup", "恢复正式团队":"restore", "查看服务状态":"status",
             "启用登录启动":"startup-on", "取消登录启动":"startup-off",
             "配置手机访问":"phone-on", "关闭手机访问":"phone-off",
             "配置跨机协作":"network-on", "关闭跨机协作":"network-off"}
with TemporaryDirectory(prefix="crewbot-win-") as tmp:
    base = Path(tmp)
    app = base / "CrewBot"
    commit = subprocess.check_output(["git","rev-parse","HEAD"], cwd=root, text=True).strip()
    # Never scan the working directory or copy its local configuration.
    subprocess.run(["git","archive","--format=zip","-o",str(base/"tree.zip"),commit,
                    "src","public","windows","docs","relay","integrations/tobs","integrations/voice",
                    "config/bots.example.json","scripts/crewbot-snapshot.mjs","scripts/backup.mjs",
                    "LICENSE","README.md","package.json","package-lock.json","cordis.patch.yml"],
                   cwd=root, check=True)
    with zipfile.ZipFile(base/"tree.zip") as tree:
        tree.extractall(app)
    if not (app/"docs/WINDOWS.md").exists():
        raise ValueError("Commit the Windows files before packaging")
    (app/"使用说明.txt").write_text((app/"docs/WINDOWS.md").read_text(encoding="utf-8"),encoding="utf-8-sig")
    # Keep the source manifest intact. Match the DSH distribution's reference
    # to the actual repository license in this staged portable copy.
    manifest = app / "package.json"
    package_meta = json.loads(manifest.read_text(encoding="utf-8"))
    package_meta["license"] = "SEE LICENSE IN LICENSE"
    manifest.write_text(json.dumps(package_meta,indent=2)+"\n",encoding="utf-8")
    for title,action in launchers.items():
        (app/(title+".cmd")).write_bytes(batch(action).encode("ascii"))
    (app/"VERSION.txt").write_text(f"CrewBot {commit}\nNode.js v{version} win-x64\nSHA-256 {node_sha256}\n",encoding="ascii")
    runtime = app/"runtime"
    runtime.mkdir()
    subprocess.run([npm,"pack","--ignore-scripts","--silent",f"node-win-x64@{version}"],cwd=base,check=True)
    tgz = base/f"node-win-x64-{version}.tgz"
    if hashlib.sha512(tgz.read_bytes()).digest() != base64.b64decode(integrity):
        raise ValueError("npm runtime checksum mismatch")
    with tarfile.open(tgz) as package:
        exe = package.extractfile("package/bin/node.exe").read()
    verify(exe,node_sha256)
    (runtime/"node.exe").write_bytes(exe)
    # The npm Windows shim omits Node's bundled third-party notices.
    license_file = runtime/"LICENSE"
    subprocess.run([shutil.which("curl"),"--fail","--silent","--show-error","--proto","=https",
                    "-o",str(license_file),f"https://raw.githubusercontent.com/nodejs/node/v{version}/LICENSE"],
                   check=True)
    verify(license_file.read_bytes(),license_sha256)
    for component in ("relay","integrations/tobs"):
        subprocess.run([npm,"ci","--omit=dev","--ignore-scripts","--no-audit","--no-fund"],
                       cwd=app/component,check=True)
    # Exercise the actual staged app with the host runtime before compressing.
    subprocess.run(["node","windows/verify.mjs"],cwd=app,check=True)
    package_path = dist / (archive.name+".pending")
    with zipfile.ZipFile(package_path,"w",compression=zipfile.ZIP_DEFLATED,compresslevel=6) as out:
        for path in sorted(app.rglob("*")):
            if path.is_symlink():
                raise ValueError("Unexpected symlink in package")
            if path.is_file():
                name = path.relative_to(base).as_posix()
                if path.name.startswith(".env") or path.name.endswith((".sqlite",".dpapi",".private.json",".local.json")):
                    raise ValueError("Private file in package")
                out.writestr(zipfile.ZipInfo(name,date_time=(2026,1,1,0,0,0)),path.read_bytes(),
                             compress_type=zipfile.ZIP_DEFLATED,compresslevel=6)
    with zipfile.ZipFile(package_path) as out:
        if out.testzip() is not None:
            raise ValueError("ZIP integrity check failed")
        verify(out.read("CrewBot/runtime/node.exe"),node_sha256)
        for title,action in launchers.items():
            if out.read(f"CrewBot/{title}.cmd") != batch(action).encode("ascii"):
                raise ValueError("Malformed launcher")
    package_path.replace(archive)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n",encoding="ascii")
    print(f"PASS {archive.name} {archive.stat().st_size} bytes SHA-256 {digest} {commit}")
