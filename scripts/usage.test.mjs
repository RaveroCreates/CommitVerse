import test from 'node:test';
import assert from 'node:assert/strict';
import { scanUsage, profileCandidate, imagePaths, svgTheme, themes, fetchWithRetry, GitHubRateLimitError, refreshUsage } from './usage.mjs';
import { renderSVG, sampleData } from '../src/engine.mjs';
const hit = (login, options = {}) => ({path:'README.md', repository:{private:false, owner:{type:'User'}, full_name:login+'/'+login}, ...options});
test('recognizes all seven real generator outputs and rejects arbitrary SVGs', () => {
  for (const key of Object.keys(themes)) assert.equal(svgTheme(renderSVG(sampleData(),{theme:key,username:'test'})), key);
  assert.equal(svgTheme('<svg><title>Commit Garden</title></svg>'),null);
});
test('only public root profile README candidates qualify', () => {
  assert.ok(profileCandidate(hit('example')));
  assert.equal(profileCandidate(hit('example',{path:'docs/README.md'})),null);
  assert.equal(profileCandidate(hit('example',{repository:{private:true,owner:{type:'User'},full_name:'example/example'}})),null);
  assert.equal(profileCandidate(hit('example',{repository:{private:false,owner:{type:'User'},full_name:'example/project'}})),null);
});
test('extracts actual embeds, ignores comments, fenced examples and external images', () => {
  const readme = '![x](./assets/commitverse/garden.svg)\n<img src="snake.svg">\n<!-- ![x](hidden.svg) -->\n' +
    '```md\n![x](example.svg)\n```\n![x](https://other.example/a.svg)\n![x](../outside.svg)';
  assert.deepEqual(imagePaths(readme,'example/example'),['assets/commitverse/garden.svg','snake.svg']);
});
test('deduplicates profiles and themes, verifies SVG content, excludes missing files', async () => {
  const files = {'one/one/README.md':'![x](garden.svg) ![x](same.svg) ![x](snake.svg) ![x](missing.svg)',
    'one/one/garden.svg':renderSVG(sampleData(),{theme:'garden',username:'one'}),
    'one/one/same.svg':renderSVG(sampleData(),{theme:'garden',username:'one'}),
    'one/one/snake.svg':'<svg>unrelated</svg>',
    'two/two/README.md':'![x](snake.svg)', 'two/two/snake.svg':renderSVG(sampleData(),{theme:'snake',username:'two'})};
  const snapshot=await scanUsage({search:async()=>({items:[hit('one'),hit('two'),hit('one')],total_count:3,incomplete_results:false}),
    readRaw:async(repo,path)=>files[repo+'/'+path]??null, now:()=> '2026-12-02T00:00:00Z'});
  assert.equal(snapshot.profiles,2); assert.equal(snapshot.themes.garden,1); assert.equal(snapshot.themes.snake,1);
  assert.equal(snapshot.themes.factory,0); assert.equal(snapshot.partial,false);
});

test('waits at least a minute on headerless 429 and recovers', async () => {
  const waits = []; let calls = 0;
  const response = await fetchWithRetry('https://example.invalid', {}, false, {
    request: async () => ++calls === 1 ? new Response('', {status:429}) : new Response('ok'),
    sleep: async ms => waits.push(ms),
  });
  assert.equal(await response.text(), 'ok');
  assert.deepEqual(waits, [60000]);
});

test('honors Retry-After and primary reset time', async () => {
  const waits = []; let calls = 0;
  await fetchWithRetry('https://example.invalid', {}, false, {
    request: async () => ++calls === 1 ? new Response('', {status:403, headers:{
      'retry-after':'15', 'x-ratelimit-remaining':'0', 'x-ratelimit-reset':'1050'
    }}) : new Response('ok'),
    sleep: async ms => waits.push(ms), now: () => 1000000,
  });
  assert.deepEqual(waits, [52000]);
});

test('persistent limits defer after bounded retries and preserve existing snapshot', async () => {
  const waits = [], warnings = []; let writes = 0;
  const result = await refreshUsage({
    search: () => fetchWithRetry('https://example.invalid', {}, false, {
      request: async () => new Response('', {status:429}),
      sleep: async ms => waits.push(ms),
    }),
    readRaw: async () => null, writeSnapshot: async () => writes++,
    warn: message => warnings.push(message),
  });
  assert.equal(result, null);
  assert.equal(writes, 0);
  assert.deepEqual(waits, [60000,120000,240000]);
  assert.match(warnings[0], /Keeping the last successful usage.json unchanged/);
});

test('ordinary permission failures are not disguised as rate limits', async () => {
  await assert.rejects(() => refreshUsage({
    search: () => fetchWithRetry('https://example.invalid', {}, false, {
      request: async () => new Response('Forbidden', {status:403}),
      sleep: async () => assert.fail('unexpected retry'),
    }),
    readRaw: async () => null, writeSnapshot: async () => assert.fail('unexpected write'),
  }), /HTTP 403/);
});

test('a successful scan publishes its verified snapshot', async () => {
  const written = [];
  const result = await refreshUsage({search:async()=>({items:[],total_count:0}),
    readRaw:async()=>null, writeSnapshot:async snapshot=>written.push(snapshot)});
  assert.equal(result.profiles,0);
  assert.deepEqual(written,[result]);
});
