#!/usr/bin/env node
// W7 打包清单（node scripts/package.mjs 直跑，不改 package.json）。
// 产出：
//   dist/crewbot-src-<版本>.zip  —— git archive 白名单导出的源码包
//   dist/crewbot-shell-debug.apk —— W4 构建产物拷入（缺失时 PACKAGE.md 明列并给构建指引）
//   dist/PACKAGE.md              —— 内容清单 + 每包 SHA-256 + 安装/启动/备份恢复步骤
// 末尾自断言：清单列出的每个文件存在且校验值重算一致，否则 exit 1。
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(repo, 'dist');

const { version } = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

// 导出白名单（顶层条目）。git archive 只含已跟踪文件，且只导出这里列出的路径：
// 数据目录（data/、logs/、backups/、*.sqlite，见 .gitignore）、dist/、config/bots.local.json、
// config/*.private.json、.env、node_modules、测试临时物、原始竞品材料均不在白名单 → 不入包。
const WHITELIST = [
  'README.md', 'LICENSE', 'Dockerfile', 'compose.yaml', '.dockerignore', '.gitignore',
  'package.json', 'package-lock.json',
  'src', 'public', 'scripts', 'test', 'docs',
  'config/bots.example.json', 'relay', 'mobile',
];

await mkdir(dist, { recursive: true });

const zipName = `crewbot-src-${version}.zip`;
const zipPath = join(dist, zipName);
console.error(`导出源码包：${zipName}`);
execFileSync('git', ['archive', '--format=zip', '-o', zipPath, head, ...WHITELIST], { cwd: repo });

// W4 APK：存在则拷入 dist/；缺失则清掉旧拷贝，PACKAGE.md 明列缺失与构建指引。
const APK_NAME = 'crewbot-shell-debug.apk';
let apkIncluded = true;
try {
  await copyFile(join(repo, 'mobile', 'dist', APK_NAME), join(dist, APK_NAME));
  console.error(`拷入 APK：${APK_NAME}`);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  apkIncluded = false;
  await rm(join(dist, APK_NAME), { force: true });
  console.error(`APK 缺失（mobile/dist/${APK_NAME}）：清单明列缺失与构建指引`);
}

async function sha256(path) {
  const hash = createHash('sha256');
  hash.update(await readFile(path));
  return hash.digest('hex');
}

const manifest = [{ name: zipName }];
if (apkIncluded) manifest.push({ name: APK_NAME });
for (const item of manifest) {
  const path = join(dist, item.name);
  item.bytes = (await stat(path)).size;
  item.sha256 = await sha256(path);
}

const tableRows = manifest.map(i => `| ${i.name} | ${i.bytes} | ${i.sha256} |`).join('\n');
const verifyLines = manifest.map(i => `    certutil -hashfile ${i.name} SHA256\n    sha256sum ${i.name}`).join('\n');
const missingApk = apkIncluded ? '' : `
**缺失项：crewbot-shell-debug.apk 本包未收**（源码仓 mobile/dist/ 下没有构建产物）。
构建指引：见源码包 mobile/BUILD.md（工具链来源、镜像与实际构建命令均已留档）。
构建完成后重跑 node scripts/package.mjs，脚本会自动拷入并更新本清单。
`;

const packageMd = `# CrewBot 交付包清单（PACKAGE.md）

本清单由 scripts/package.mjs 生成，并在生成后自校验（每个包存在且 SHA-256 重算一致，否则脚本以 exit 1 失败）。

- 服务端版本：${version}（package.json）
- 源码 commit：${head}
- 手机壳：app.crewbot.shell v0.1.0，debug 签名（mobile/BUILD.md 有构建记录）

## 适用系统

- 服务端：Node.js 24 及以上（Windows / Linux / macOS，见 package.json engines）；可选 Docker Engine 28+ 与 Compose 2.30+（compose.yaml）。
- 手机端：Android 10 及以上（minSdk 29 / targetSdk 34）。APK 是 debug 签名的 WebView 薄壳（仅 INTERNET 权限），仅供自装试用。

## 内容清单

dist/ 交付物：

| 文件 | 大小（字节） | SHA-256 |
| --- | --- | --- |
${tableRows}

PACKAGE.md 是清单本体，不列自身校验值。
${missingApk}
### 源码包内含（${zipName}）

- 构建与启动说明：README.md；许可：LICENSE（MIT）；APK 构建见 mobile/BUILD.md；部署与全量恢复见 docs/CREWBOT-DEPLOY.md。
- 依赖锁：package-lock.json（根，零运行时依赖）、relay/package-lock.json。
- 配置样例：config/bots.example.json。
- 源码与测试：src/、public/、scripts/、relay/、mobile/、test/、docs/。
- 数据迁移说明：src/ledger.mjs 迁移段（见下）。
- 测试与验收证据：docs/ACCEPTANCE.md、test/ 全套。

### 不入包（导出白名单保证）

原始竞品材料、私有运行数据（data/、logs/、backups/、*.sqlite）、密钥与私密配置（.env、config/bots.local.json、config/*.private.json）、node_modules、dist/ 构建产物、测试临时物均不在白名单，不入任何包。源码包由 git archive 只导出白名单内的已跟踪文件。

## 安装与启动

Windows 直跑（Node.js ≥ 24，无需 npm install）：把 zip 解包到一个新建目录（压缩包内没有顶层文件夹），在该目录打开 PowerShell。

    # 合成试用（不联网、不用密钥）
    .\\scripts\\pangdun-start.ps1 -Synthetic

    # 接自己的模型 API：先从 config/bots.example.json 另存 config/bots.local.json
    # （keyEnv 只填环境变量名，绝不填密钥正文），并在同一终端设置对应环境变量
    $env:PANGDUN_BOTS = (Resolve-Path .\\config\\bots.local.json).Path
    .\\scripts\\pangdun-start.ps1

数据目录默认 %LOCALAPPDATA%\\Pangdun\\data\\pangdun.sqlite，可用 PANGDUN_DATA / PANGDUN_PORT / PANGDUN_TOKEN 调整。始终从新数据目录启动，不要复用其他机器人的数据目录。

Docker（可选）：docker compose up -d --build --wait，默认 127.0.0.1:8765；env 文件格式与安全边界见 docs/CREWBOT-DEPLOY.md。

手机：先在电脑上验证 http://127.0.0.1:<端口> 可用，再安装 crewbot-shell-debug.apk；壳首启配置页选直连模式（地址＋控制口令）或中继模式（中继页面地址＋配对信息）。远程使用须经你自有的私网 HTTPS 反代并精确设置 PANGDUN_ALLOWED_ORIGINS，不要把端口直接暴露公网。

## 备份与恢复

全实例（先停服；目标目录必须不存在，脚本拒绝覆盖）：

    node scripts/crewbot-snapshot.mjs backup "<数据目录>" "<备份目录>" --confirm-server-stopped
    node scripts/crewbot-snapshot.mjs restore "<备份目录>" "<恢复目录>" --confirm-server-stopped

仅聊天账本（不能当全实例备份）：

    node scripts/backup.mjs backup "<pangdun.sqlite 路径>" "<备份目录>"
    node scripts/backup.mjs restore "<备份目录>" "<恢复目标 sqlite>"

恢复后用恢复目录启动（PANGDUN_DATA 指向恢复目录），未完成任务默认冻结待核，不自动补发请求。快照标记 CREWBOT-SNAPSHOT.json、恢复回执 .crewbot-restore-complete.json 与逐文件 SHA-256 校验的说明见 docs/CREWBOT-DEPLOY.md「停服备份与无覆盖恢复」。

## 数据迁移说明

旧版单库结构（tasks / messages / handoffs / dispatch_batches 与旧分析 tickets）在打开数据库时由统一账本自动做幂等迁移：实现与行内注释见源码包 src/ledger.mjs 迁移段 migrateLegacy（src/ledger.mjs:143-267）。旧库文件改名 *.imported 保留可查，行 id 保留以维持哈希链与加密记忆 AAD 绑定。README 明确建议从新数据目录启动、不默认接管旧库；需要迁移旧数据前先做全实例快照。

## 测试与验收证据

- 验收记录：docs/ACCEPTANCE.md（合成验收附表 + 尚须在现场完成的项）。
- 复跑全套测试：node --test；HTTP 冒烟：node test/http-smoke.mjs（任一失败 exit 1）。
- 合成验收不等于真实供应商、真实手机、Windows 启动器或本机 DSH 验收，以 docs/ACCEPTANCE.md 为准。

## 校验方法

对下列每个包重算 SHA-256 并与上表逐字符比对；不一致说明包损坏或被改动，不要使用。

${verifyLines}
`;

const packageMdPath = join(dist, 'PACKAGE.md');
console.error(`写清单：dist/PACKAGE.md`);
await writeFile(packageMdPath, packageMd);

// —— 自断言：重读清单，逐项核对文件存在性与 SHA-256 重算一致；任一不符 exit 1。
const written = await readFile(packageMdPath, 'utf8');
const rows = [...written.matchAll(/^\| ([^|\n]+) \| (\d+) \| ([0-9a-f]{64}) \|\r?$/gm)];
let failed = rows.length !== manifest.length;
if (failed) console.error(`清单校验行数 ${rows.length} ≠ 期望 ${manifest.length}`);
for (const [, name, bytes, listed] of rows) {
  const path = join(dist, name);
  let digest, size;
  try {
    size = (await stat(path)).size;
    digest = await sha256(path);
  } catch {
    console.error(`清单项缺失：${name}`);
    failed = true;
    continue;
  }
  if (digest !== listed || size !== Number(bytes)) {
    console.error(`校验不一致：${name} 清单(${listed}/${bytes}) 实算(${digest}/${size})`);
    failed = true;
  }
}
if (failed) process.exit(1);
console.log(`打包完成：${manifest.map(i => `${i.name}（${i.bytes} 字节）`).join('、')}；清单自洽：${rows.length} 项存在且 SHA-256 重算一致。`);
