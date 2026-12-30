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
  'README.md', 'LICENSE', '.github/workflows/crewbot-portable.yml', '.github/workflows/crewbot-android-device.yml', 'Dockerfile', 'compose.yaml', '.dockerignore', '.gitignore',
  'package.json', 'package-lock.json',
  'src', 'public', 'scripts', 'test', 'docs',
  'config/bots.example.json', 'relay', 'mobile', 'windows', 'integrations', 'cordis.patch.yml',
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
for(const name of ['crewbot-windows-x64.zip',`crewbot-${version}.tgz`]){
  let listed;
  try{listed=await readFile(join(dist,name+'.sha256'),'utf8');}
  catch(e){if(e.code==='ENOENT'&&!process.argv.includes('--all'))continue;throw e;}
  if(listed.trim()!==(await sha256(join(dist,name)))+'  '+name)throw Error(name+' 哈希与构建记录不符');
  manifest.push({name});
}
if(process.argv.includes('--all')&&!apkIncluded)throw Error('请先构建 mobile/dist 下的 APK');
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

const packageMd = `# CrewBot 交付包

服务端 ${version}。源码提交 ${head}。请先核对文件大小和 SHA-256，使用本次构建的同一组交付物。

| 文件 | 字节 | SHA-256 |
| --- | --- | --- |
${tableRows}
${missingApk}
## 上手

1. Windows 10/11 x64 用户解压便携包，双击“验证安装.cmd”，再双击“双击启动.cmd”。内含 Node 26.15.1。第一次可离线体验，正式团队请配置自己的模型。验收和停服备份见 docs/WINDOWS.md。
2. Android 10 以上可自装 ${version} 调试签名 APK。先部署私网 HTTPS，Windows 双击“配置手机访问.cmd”，再从工作台生成一次性配对码。手机使用私网 HTTPS 地址与配对码连接。主机不开放公网。见 docs/MOBILE.md。
3. DSH 0.4.0 RC2 用户在 tgz 所在目录运行以下命令，按 docs/DSH.md 登录后打开 /api/crewbot/ui。

       dsh plugin --profile web add ./crewbot-${version}.tgz
       dsh web

4. 源码包建议解压到空目录。使用 Node.js 26 或更高版本，按 README.md 配置。可选跨机、语音等依赖分别见 docs/TOBS.md、docs/VOICE.md。真实测试和已知限制见 docs/DELIVERY.md。

## 安全和恢复

原项目许可见 LICENSE（MITNC-1.0）。源码包保留仓库原始 package.json，历史 MIT 字段与许可正文不一致，请以 LICENSE 的限制为准。发布包不含私人账本、环境变量文件、用户工作区、个人记忆或模型权重。源代码压缩包来自 Git 白名单。测试请先安装中继依赖。

    npm ci --prefix relay
    npm test
    node test/http-smoke.mjs
    node test/restart-acceptance.mjs

备份前停止服务，目标目录必须不存在。另行保管记忆密钥和独立跨机身份。恢复后先核对原任务，再重新启用例程和手机配对。

    node scripts/crewbot-snapshot.mjs backup "<数据目录>" "<备份目录>" --confirm-server-stopped
    node scripts/crewbot-snapshot.mjs restore "<备份目录>" "<恢复目录>" --confirm-server-stopped

## 核验命令

Windows 选 certutil，Linux 选 sha256sum。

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
