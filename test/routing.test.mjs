import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveLeadingMentions as route} from '../src/routing.mjs';
const bots=[{id:'chief',name:'胖蹲'},{id:'math',name:'数学研究员'},{id:'review',name:'复核'},{id:'history',name:'文史'}];
test('群聊只路由明确出现在开头的群内点名',()=>{
  const group=['chief','math','review'];
  assert.deepEqual(route('@数学研究员，@复核：各答一个反例',group,bots),['math','review']);
  assert.deepEqual(route('@math @math：一次',group,bots),['math']);
  assert.deepEqual(route('引用 @数学研究员：不当成触发',group,bots),[]);
  assert.deepEqual(route('@history 不是群成员',group,bots),[]);
  assert.deepEqual(route('@mathx',group,bots),[]);
  assert.deepEqual(route('@胖蹲：过一遍',group,bots),['chief']);
});
