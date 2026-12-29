// Reproduce the MIT-licensed Tobs network/IM subset without importing DSH, UI or avatars.
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';
const root=resolve(process.argv[2]);
const rev='4e5310f518647bb5f82009b66d7cf8cd973e151f';
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
assert.equal(git('rev-parse','HEAD'),rev);
assert.equal(git('status','--porcelain','--','packages/core/src','packages/host-protocol/src','LICENSE'),'');
process.chdir(fileURLToPath(new URL('.',import.meta.url)));
assert.deepEqual(readFileSync('BOT-HARNESS-LICENSE'),readFileSync(resolve(root,'LICENSE')));
const result=await build({
  stdin:{contents:`
export {isChannelAttachmentRef} from './attachments/ref.ts';
export {parseRange,clampRange} from './attachments/http.ts';
export {createLanBotBridge} from './devices/bot-lan-bridge.ts';
export {createLanBotMembership} from './devices/bot-lan-membership.ts';
export {createLanBotDiscovery} from './devices/bot-lan-discovery.ts';
export {createTailnetBotBridge} from './devices/bot-tailnet-bridge.ts';
export {createConnectBotNetwork} from './devices/connect-bot-network.ts';
export {createConnectBotBridge} from './devices/bot-connect-bridge.ts';
export {BOT_CONNECT_PATH} from './devices/bot-connect-channel.ts';
export {createBotNetworkRoutes} from './devices/bot-network-routes.ts';
export {noisePublicKey,noiseFingerprint} from '@botharness/host-protocol/noise/xk';
export {isLanAddress} from '@botharness/host-protocol/lan-address';
export {createDshImProvider} from './messaging/dsh-im.ts';
export {messagingPlatformIds} from './kernel/messaging-platform-ids.ts';
`,resolveDir:resolve(root,'packages/core/src')},
  format:'esm',target:'node26',platform:'node',outfile:'upstream.mjs',write:false,bundle:true,
  external:['@noble/*','zod'],alias:{'@botharness/host-protocol':resolve(root,'packages/host-protocol/src')},
  banner:{js:'// Generated from BotHarness/DeepSeekBot '+rev+' (MIT, see BOT-HARNESS-LICENSE). Run npm run vendor -- /path/to/checkout.'},
  plugins:[{name:'standalone',setup(b){
    // The original channel is responsible for authentication, admission epochs, encryption,
    // frame size and timeouts. The LAN adapter carries one optional Tobs attachment reference
    // and exposes read-only ranges on this same authenticated channel, only to upgraded peers.
    b.onLoad({filter:/bot-lan-bridge\.ts$/},({path})=>{
      let source=readFileSync(path,'utf8');
      function adapt(anchor,replacement){
        assert.equal(source.split(anchor).length,2,anchor);
        source=source.replace(anchor,replacement);
      }
      adapt('const inputSchema =', "import {isChannelAttachmentRef} from '../attachments/ref.ts';\nconst inputSchema =");
      adapt("sender: contactSchema, message: messageSchema }).strict(),",`
        sender: contactSchema,
        message: messageSchema.extend({attachment:z.custom(isChannelAttachmentRef).optional()})
      }).strict(),
      z.object({kind:z.literal('attachment'),messageId:z.string().max(64),hash:z.string().max(71),range:z.string().max(48)}).strict(),`);
      adapt("if (input.kind === 'contacts') {",`if(input.kind === 'attachment'){
          if(!options.readAttachment)throw denied();
          return options.readAttachment(peer,input);
        }
        if (input.kind === 'contacts') {`);
      adapt('handle: channel.handle,',`handle: channel.handle,
        async readAttachment(host,scope,input){
          const route=routes.get(host);
          if(!route || route.peer.membership.localAdmissionId!==scope.local ||
             route.peer.membership.remoteAdmissionId!==scope.remote)throw denied();
          current(route.peer);
          return channel.request(route.peer,inputSchema.parse({...input,kind:'attachment'}));
        },`);
      return {contents:source,loader:'ts'};
    });
    // Only the two HTTP Range helpers are needed from Tobs's much larger channel store.
    b.onLoad({filter:/attachments\/http\.ts$/},({path})=>{
      const source=readFileSync(path,'utf8');
      const ranges=source.slice(source.indexOf('function parseRange('),source.indexOf('const IMMUTABLE'));
      assert(ranges.includes('function clampRange('));
      return {contents:ranges+'\nexport {parseRange,clampRange};',loader:'ts'};
    });
    // Resolve botNetworkScopes at its definition, avoiding an unrelated channel barrel.
    b.onResolve({filter:/channels\/channel\.js$/},()=>({path:resolve(root,'packages/core/src/channels/channel-record.ts')}));
    // The standalone transport needs just the error code/message from HarnessError.
    b.onResolve({filter:/^@deepseek-ai\/dsh-llm$/},()=>({path:'errors',namespace:'standalone'}));
    b.onLoad({filter:/.*/,namespace:'standalone'},()=>({contents:'export class HarnessError extends Error { constructor(code,message){ super(message);this.code=code } }'}));
  }}],
});
const code=result.outputFiles[0].text.replace(/^\/\/ .*?\/packages\//gm,'// packages/');
writeFileSync('upstream.mjs',code);
console.log(createHash('sha256').update(code).digest('hex'));

// Plain HTTPS pairing is independent of the optional Bot Network. Exclude private-relay
// token derivation; none of its third-party dependencies are needed by a local install.
const pairingSource=resolve(root,'packages/core/src/devices/pairing.ts');
const ts=readFileSync(pairingSource,'utf8').replace(
  /import \{ storedDeviceRelayToken \} [^;]+;/,''
).replace(/    relayTokens\(origin\) \{[\s\S]*?(?=    unpair\(deviceId, close\))/,'');
assert(!ts.includes('storedDeviceRelayToken'));
const pairing=await build({
  stdin:{contents:ts,loader:'ts',sourcefile:'pairing.ts',resolveDir:resolve(root,'packages/core/src/devices')},
  format:'esm',target:'node26',platform:'node',write:false,bundle:true,
  banner:{js:'// Adapted for CrewBot from BotHarness/DeepSeekBot '+rev+' pairing.ts. Regenerate in integrations/tobs.\n/*\n'+readFileSync('BOT-HARNESS-LICENSE','utf8')+'*/'},
});
const deviceCode=pairing.outputFiles[0].text.replace(/^\/\/ .*?\/packages\//gm,'// packages/');
writeFileSync('../../src/tobs-pairing.mjs',deviceCode);
console.log(createHash('sha256').update(deviceCode).digest('hex'));
