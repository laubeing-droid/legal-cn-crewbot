// Exact mentions only. Do not turn a quoted, mid-sentence or ambiguous name into a model invocation.
export function resolveLeadingMentions(text, members, bots) {
  if(typeof text!=='string'||!text.startsWith('@')) return [];
  const byId=new Map(bots.map(bot=>[bot.id,bot]));
  const aliases=new Map();
  for(const id of members){
    const bot=byId.get(id); if(!bot)continue;
    for(const key of new Set([id,bot.name])){
      const bucket=aliases.get(key)||[];
      bucket.push(id); aliases.set(key,bucket);
    }
  }
  const keys=[...aliases.keys()].sort((a,b)=>b.length-a.length);
  let tail=text, picked=[];
  while(tail.startsWith('@')){
    const alias=keys.find(k=>tail.startsWith('@'+k)&&(!tail[k.length+1]||/[\s:：,，、]/u.test(tail[k.length+1])));
    if(!alias||aliases.get(alias).length!==1)break;
    picked.push(aliases.get(alias)[0]);
    tail=tail.slice(alias.length+1).replace(/^[\s,，、]+/u,'');
  }
  return [...new Set(picked)];
}
