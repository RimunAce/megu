import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
const source = await readFile('src/lib/anivexa.ts','utf8');
const js = stripTypeScriptTypes(source);
const {safeEmbedUrl,embedOptions,getEpisodes,getStreams,isValidEpisodeLink,API_BASES,getActiveApiBase}=await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
test('bounds provider requests with a timeout while preserving caller cancellation',async(t)=>{
  const timeout=new AbortController();
  t.mock.method(AbortSignal,'timeout',()=>timeout.signal);
  t.mock.method(globalThis,'fetch',(_url,init)=>new Promise((_resolve,reject)=>{
    init.signal.addEventListener('abort',()=>reject(init.signal.reason??new Error('aborted')),{once:true});
  }));
  const caller=new AbortController();
  const canceled=getEpisodes(195539,'anikoto',caller.signal);
  caller.abort();
  await assert.rejects(canceled,{name:'AbortError'});
  const slow=getEpisodes(195539,'anikoto');
  timeout.abort();
  await assert.rejects(slow,/too long/);
});
test('falls back to the second API base when the first is unreachable',async(t)=>{
  t.mock.method(globalThis,'fetch',async(url)=>{
    if (String(url).startsWith(API_BASES[0])) throw new TypeError('fetch failed');
    return {ok:true,status:200,json:async()=>({anikoto:{episodes:{sub:[{id:'watch/anikoto/16498/sub/anikoto-1',number:1,title:null}]}}})};
  });
  const result=await getEpisodes(16498,'anikoto');
  assert.equal(result.episodes.sub.length,1);
  assert.equal(getActiveApiBase(),API_BASES[1]);
});
test('falls back when the first tried API base returns a server error',async(t)=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{
    calls+=1;
    if (calls===1) return {ok:false,status:503,json:async()=>({})};
    return {ok:true,status:200,json:async()=>({anikoto:{episodes:{sub:[{id:'watch/anikoto/16498/sub/anikoto-1',number:1,title:null}]}}})};
  });
  const result=await getEpisodes(16498,'anikoto');
  assert.equal(result.episodes.sub.length,1);
  assert.ok(calls>=2);
});
test('falls back when the first tried API base returns invalid JSON',async(t)=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{
    calls+=1;
    if (calls===1) return {ok:true,status:200,json:async()=>{throw new SyntaxError('Unexpected token');}};
    return {ok:true,status:200,json:async()=>({anikoto:{episodes:{sub:[{id:'watch/anikoto/16498/sub/anikoto-1',number:1,title:null}]}}})};
  });
  const result=await getEpisodes(16498,'anikoto');
  assert.equal(result.episodes.sub.length,1);
  assert.ok(calls>=2);
});
test('normalizes anikoto download links returned by fallback servers',async(t)=>{
  t.mock.method(globalThis,'fetch',async()=>({ok:true,status:200,json:async()=>({downloads:[{url:'https://pahe.example/OtrUN',label:'Kiwi'}]})}));
  const streams=await getStreams(16498,'anikoto','sub',{id:'download/16498/1/sub',number:1,title:null});
  assert.equal(streams[0].type,'download');
  const options=embedOptions(streams);
  assert.deepEqual(options.map(o=>o.kind),['download']);
  assert.match(options[0].label,/download page/);
  assert.deepEqual(embedOptions([{type:'download',url:'https://cdn.example/file.mp4'}]).map(o=>o.kind),['download']);
});
test('accepts provider embedUrl, embed and explicit embed streams, preferring videojs',()=>{
  const list=embedOptions([{server:'A',embed:'https://flixcloud.cc/e/one'}, {server:'B',embedUrl:'https://megaplay.buzz/videojs/stream/one'}, {server:'C',type:'embed',url:'https://example.com/embed/one'}]);
  assert.deepEqual(list.map(x=>x.label),['B','A','C']);
});
test('rejects local and insecure embed links and deduplicates',()=>{
  assert.equal(safeEmbedUrl('https://127.0.0.1/player'),null);assert.equal(safeEmbedUrl('http://example.com/'),null);
  assert.equal(embedOptions([{embed:'https://example.com/a'},{embedUrl:'https://example.com/a'},{embed:'file:///secret'}]).length,1);
});
test('distinguishes servers returned with duplicate names',()=>{
  const list=embedOptions([{server:'Mirror',embed:'https://example.com/a'},{server:'Mirror',embed:'https://example.com/b'}]);
  assert.deepEqual(list.map(x=>x.label),['Mirror','Mirror #2']);
});
test('prefers direct HLS over embeds and allows cross-host public subtitles',()=>{
  const list=embedOptions([
    {type:'embed',server:'Embed',url:'https://example.org/embed'},
    {type:'hls',server:'Source',url:'https://cdn.example.org/master.m3u8',referer:'https://provider.example.org/',subtitles:[
      {url:'https://cdn.example.org/sub.srt',format:'srt',label:'English',srclang:'en'},
      {url:'https://127.0.0.1/sub.srt',format:'srt'},
      {url:'https://subs.other.example.org/en.vtt',label:'English Alt',srclang:'en'}
    ]},
  ]);
  assert.deepEqual(list.map(x=>x.kind),['hls','embed']);
  assert.equal(list[0].subtitles.length,2);
  assert.equal(list[0].subtitles[1].format,'vtt');
  assert.equal(list[0].referer,'https://provider.example.org/');
});
test('accepts direct mp4 as an in-app player option and not as an embed', () => {
  const list=embedOptions([
    {server:'Mirror',url:'https://cdn.example.org/video/ep1.mp4'},
    {server:'Mirror',type:'mp4',url:'https://cdn.example.org/video/ep1.mp4'},
    {server:'Embed',embed:'https://example.org/e/ep1'},
  ]);
  assert.equal(list.length,2);
  assert.equal(list[0].kind,'mp4');
  assert.equal(list[0].label,'Mirror · Direct MP4');
  assert.equal(list[1].kind,'embed');
});
test('validates episode links against provider, mediaId, audio and download rules',async(t)=>{
  assert.equal(isValidEpisodeLink(16498,'anikoto','sub','watch/anikoto/16498/sub/anikoto-1'),true);
  assert.equal(isValidEpisodeLink(16498,'anikoto','sub','download/16498/1/sub'),true);
  assert.equal(isValidEpisodeLink(16498,'reanime','sub','download/16498/1/sub'),false);
  assert.equal(isValidEpisodeLink(16498,'anikoto','dub','watch/anikoto/16498/sub/anikoto-1'),false);
  assert.equal(isValidEpisodeLink(16499,'anikoto','sub','watch/anikoto/16498/sub/anikoto-1'),false);
  assert.equal(isValidEpisodeLink(16498,'reanime','sub','watch/anikoto/16498/sub/anikoto-1'),false);
  assert.equal(isValidEpisodeLink(16498,'anikoto','sub','watch/anikoto/16498/sub/reanime-1'),false);
  assert.equal(isValidEpisodeLink(16498,'anikoto','sub',null),false);
  assert.equal(isValidEpisodeLink(0,'anikoto','sub','watch/anikoto/0/sub/anikoto-1'),false);
  t.mock.method(globalThis,'fetch',()=>{throw new Error('fetch should not run');});
  await assert.rejects(getStreams(16498,'anikoto','dub',{id:'watch/anikoto/16498/sub/anikoto-1',number:1,title:null}),/invalid episode link/);
});
test('per-base timeout accepts a healthy primary finishing in 1600ms without contacting the mirror',async(t)=>{
  const fresh=await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(`${source}\n// healthy-primary-${Date.now()}`)).toString('base64')}`);
  const [primary,mirror]=fresh.API_BASES;
  assert.equal(fresh.REQUEST_TIMEOUT_MS,2000);
  const calls=[];
  t.mock.method(globalThis,'fetch',(input)=>{
    const url=new URL(String(input));
    calls.push(url.origin);
    if(url.origin===primary) return new Promise((resolve)=>setTimeout(()=>resolve({ok:true,status:200,json:async()=>({anikoto:{episodes:{sub:[{id:'watch/anikoto/1/sub/anikoto-1',number:1,title:'Ep 1'}]}}})}),1600));
    throw new Error('mirror should not be contacted');
  });
  const started=Date.now();
  const episodes=await fresh.getEpisodes(1,'anikoto');
  const elapsed=Date.now()-started;
  assert.equal(episodes.episodes.sub.length,1);
  assert.deepEqual(calls,[primary]);
  assert.ok(!calls.includes(mirror));
  assert.ok(elapsed>=1500,`primary should be allowed to finish at ~1600ms (took ${elapsed}ms)`);
});
test('per-base timeout lets a stalled or failed primary use the healthy mirror within the provider budget',async(t)=>{
  const fresh=async(tag)=>import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(`${source}\n// ${tag}`)).toString('base64')}`);
  let callSeq=0;
  const fresh1=await fresh(`mirror-episodes-${Date.now()}-${callSeq++}`);
  const [primary,mirror]=fresh1.API_BASES;
  let calls=[];
  const stall=({signal})=>new Promise((_resolve,reject)=>{
    // AbortSignal.timeout alone doesn't keep Node 22 alive like a real pending fetch.
    const deadline=setTimeout(()=>reject(new Error('Provider budget expired')),4000);
    signal.addEventListener('abort',()=>{
      clearTimeout(deadline);
      reject(signal.reason);
    },{once:true});
  });
  t.mock.method(globalThis,'fetch',(input,init)=>{
    const url=new URL(String(input));
    calls.push(url.origin);
    if(url.origin===primary) return stall(init);
    if(url.pathname.startsWith('/episodes/')) return {ok:true,status:200,json:async()=>({anikoto:{episodes:{sub:[{id:'watch/anikoto/1/sub/anikoto-1',number:1,title:'Ep 1'}]}}})};
    return {ok:true,status:200,json:async()=>({streams:[{type:'hls',url:'https://cdn.example/master.m3u8'}]})};
  });
  const started=Date.now();
  const episodes=await fresh1.getEpisodes(1,'anikoto');
  const streams=await fresh1.getStreams(1,'anikoto','sub',episodes.episodes.sub[0]);
  const elapsed=Date.now()-started;
  assert.equal(streams.length,1);
  assert.ok(calls.includes(primary)&&calls.includes(mirror));
  assert.ok(elapsed<4000,`episode+stream fallback must fit the provider budget (took ${elapsed}ms)`);

  const fresh2=await fresh(`mirror-streams-${Date.now()}-${callSeq++}`);
  calls=[];
  t.mock.method(globalThis,'fetch',(input)=>{
    const url=new URL(String(input));
    calls.push(url.origin);
    if(url.origin===primary){
      if(url.pathname.startsWith('/episodes/')) return {ok:true,status:200,json:async()=>({anikoto:{episodes:{sub:[{id:'watch/anikoto/1/sub/anikoto-1',number:1,title:'Ep 1'}]}}})};
      return {ok:false,status:503,json:async()=>({})};
    }
    return {ok:true,status:200,json:async()=>({streams:[{type:'hls',url:'https://cdn.example/master.m3u8'}]})};
  });
  const eps=await fresh2.getEpisodes(1,'anikoto');
  const streamStarted=Date.now();
  const fallbackStreams=await fresh2.getStreams(1,'anikoto','sub',eps.episodes.sub[0]);
  const streamElapsed=Date.now()-streamStarted;
  assert.equal(fallbackStreams.length,1);
  assert.ok(calls.includes(primary)&&calls.includes(mirror));
  assert.ok(streamElapsed<4000,`stream fallback must fit the provider budget (took ${streamElapsed}ms)`);
});
