import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../',import.meta.url));
const stage = mkdtempSync(join(tmpdir(),'crewbot-pack-'));
const dist = join(root,'dist');
const docs=['docs/evidence/isolated-files.txt','docs/evidence/isolated-model.txt',
  'docs/evidence/file-incoming.png','docs/evidence/file-returned.png',
  'docs/evidence/file-incoming.txt','docs/evidence/file-returned.txt','docs/TOBS.md','docs/IM.md','docs/MOBILE.md','docs/evidence/dsh-entrance.png','docs/evidence/dsh-team.png',
  'docs/evidence/voice-mobile.png','docs/evidence/voice-file.png','docs/evidence/voice-review.png','docs/evidence/voice-paired.png',
  'docs/evidence/return-phone.png','docs/evidence/return-phone.txt',
  'docs/evidence/network-desktop.png','docs/evidence/network-phone.png',
  'docs/evidence/network-desktop.txt','docs/evidence/network-phone.txt'];
try {
  mkdirSync(dist,{recursive:true});
  const files=execFileSync('git',['ls-files','-z','--','src','public',...docs,'integrations/tobs','integrations/voice','docs/VOICE.md','LICENSE','README.md','docs/DSH.md','cordis.patch.yml','package.json'],{cwd:root,encoding:'utf8'}).split('\0').filter(Boolean);
  for(const file of files){
    if(!lstatSync(join(root,file)).isFile())throw Error('打包仅接受普通文件');
    mkdirSync(dirname(join(stage,file)),{recursive:true});
    cpSync(join(root,file),join(stage,file));
  }
  const pkg=JSON.parse(readFileSync(join(stage,'package.json')));
  // Retain the exact repository license in the archive and avoid publishing
  // stale SPDX metadata in the generated artifact.
  pkg.license='SEE LICENSE IN LICENSE';
  delete pkg.scripts;
  pkg.files.push('integrations/tobs','integrations/voice','docs/VOICE.md',...docs);
  pkg.optionalDependencies=JSON.parse(readFileSync(join(stage,'integrations/tobs/package.json'))).dependencies;
  writeFileSync(join(stage,'package.json'),JSON.stringify(pkg,null,2)+'\n');
  const [record]=JSON.parse(execFileSync(process.execPath,[process.env.npm_execpath,'pack','--json','--ignore-scripts','--pack-destination',dist],{cwd:stage,encoding:'utf8'}));
  for(const file of ['LICENSE','cordis.patch.yml','src/dsh-rc2.mjs','src/dsh-component.mjs','public/index.html'])
    if(!record.files.some(row=>row.path===file))throw Error('插件包缺少 '+file);
  const digest=createHash('sha256').update(readFileSync(join(dist,record.filename))).digest('hex');
  writeFileSync(join(dist,record.filename+'.sha256'),digest+'  '+record.filename+'\n');
  console.log('DSH 0.4.0 RC2 • dist/'+record.filename+' • SHA-256 '+digest);
} finally { rmSync(stage,{recursive:true,force:true}); }
