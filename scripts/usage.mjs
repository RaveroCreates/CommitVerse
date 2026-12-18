import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const themes = {
  snake: 'Classic Snake', muncher: 'Commit Muncher', knight: 'Commit Knight',
  miner: 'Strip Mine', factory: 'Robot Logistics', garden: 'Commit Garden',
  singularity: 'Commit Singularity',
};
export const queries = [
  'commitverse in:file filename:README.md',
  ...Object.entries(themes).map(([key, name]) =>
    '"' + name + '" "' + key + '.svg" in:file filename:README.md'),
];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// Only public, root profile READMEs. No account identities are published.
export function profileCandidate(item) {
  const repo = item.repository;
  if (!repo || repo.private !== false || repo.owner?.type !== 'User' ||
      !/^README\.md$/i.test(item.path || '')) return null;
  const parts = (repo.full_name || '').split('/');
  if (parts.length !== 2 || !/^[a-z\d][a-z\d-]{0,38}$/i.test(parts[0]) ||
      parts[0].toLowerCase() !== parts[1].toLowerCase()) return null;
  return { repo: repo.full_name, path: item.path, login: parts[0].toLowerCase() };
}

// Only image embeds, not code examples, comments or links to a generator.
export function imagePaths(readme, repo) {
  const body = readme.replace(/<!--[^]*?-->/g, '')
    .replace(/^\s*(?:`{3,}|~{3,})[^\n]*\n[^]*?^\s*(?:`{3,}|~{3,})[^\n]*(?:\n|$)/gm, '')
    .replace(/`[^`\n]*`/g, '');
  const found = new Set();
  const add = value => {
    let path = value.trim().replace(/^<|>$/g, '');
    if (/^https:\/\//i.test(path)) {
      try {
        const u = new URL(path);
        const parts = u.pathname.split('/').filter(Boolean);
        if (parts.slice(0, 2).join('/').toLowerCase() !== repo.toLowerCase()) return;
        if (u.hostname === 'raw.githubusercontent.com') path = parts.slice(3).join('/');
        else if (u.hostname === 'github.com' && parts[2] === 'blob') path = parts.slice(4).join('/');
        else return;
      } catch { return; }
    } else if (/^[\w+.-]+:|^\/\//.test(path)) return;
    try { path = decodeURIComponent(path.split(/[?#]/)[0]); } catch { return; }
    path = path.replace(/^(?:\.\/|\/)+/, '');
    if (!/\.svg$/i.test(path) || /(?:^|\/)\.\.?(?:\/|$)|[\\\u0000-\u001f]/.test(path)) return;
    found.add(path);
  };
  for (const m of body.matchAll(/!\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+["'][^\n]*?["'])?\s*\)/g)) add(m[1]);
  for (const m of body.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) add(m[1]);
  return [...found];
}

export function svgTheme(svg) {
  // Matches current and pinned CommitVerse generators without changing the SVG.
  if (!/<svg\b[^>]*\bdata-duration="[^"]+"[^>]*>/i.test(svg) ||
      !/<desc id="description">[^<]*Animated calendar\.<\/desc>/.test(svg)) return null;
  return Object.keys(themes).find(key =>
    svg.includes('<title id="title">' + themes[key] + ' · ')) || null;
}

export async function scanUsage({ search, readRaw, now = () => new Date().toISOString() }) {
  const candidates = new Map();
  let partial = false;
  for (const q of queries) {
    for (let page = 1; page <= 10; page++) {
      const result = await search(q, page);
      if (!Array.isArray(result.items) || !Number.isFinite(result.total_count)) throw Error('Invalid search response');
      if (result.incomplete_results || result.total_count > 1000) partial = true;
      for (const item of result.items) {
        const profile = profileCandidate(item);
        if (profile) candidates.set(profile.login, profile);
      }
      if (result.items.length < 100 || page * 100 >= result.total_count) break;
    }
  }
  const counts = Object.fromEntries(Object.keys(themes).map(key => [key, 0]));
  let profiles = 0;
  // Limit requests per profile and flag a partial scan if any images are skipped.
  for (const profile of candidates.values()) {
    const readme = await readRaw(profile.repo, profile.path);
    if (readme === null) continue;
    const paths = imagePaths(readme, profile.repo);
    // Prefer familiar output paths when an unusually large profile has many SVGs.
    paths.sort((a, b) => Number(/(?:^|\/)(snake|muncher|knight|miner|factory|garden|singularity)\.svg$/i.test(b))
      - Number(/(?:^|\/)(snake|muncher|knight|miner|factory|garden|singularity)\.svg$/i.test(a)));
    if (paths.length > 60) partial = true;
    const used = new Set();
    for (const path of paths.slice(0, 60)) {
      const svg = await readRaw(profile.repo, path);
      const key = svg === null ? null : svgTheme(svg);
      if (key) used.add(key);
      if (used.size === Object.keys(themes).length) break;
    }
    if (used.size) profiles++;
    for (const key of used) counts[key]++;
  }
  return { schema: 1, status: 'ready', updatedAt: now(), profiles, themes: counts, partial,
    method: 'Public indexed profile READMEs with verified CommitVerse SVG embeds' };
}

export class GitHubRateLimitError extends Error {}

export async function fetchWithRetry(url, options, allowMissing = false,
    { request = fetch, sleep = pause, now = Date.now } = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await request(url, { ...options, signal: AbortSignal.timeout(25000) });
    if (allowMissing && response.status === 404) return null;
    if (response.ok) return response;
    const remaining = response.headers.get('x-ratelimit-remaining');
    const retryAfter = response.headers.get('retry-after');
    const message = response.status === 403 ? await response.text() : '';
    const limited = response.status === 429 || (response.status === 403 &&
      (remaining === '0' || retryAfter !== null || /rate.limit|abuse detection/i.test(message)));
    if (limited) {
      // Honor GitHub's cooldown; a secondary limit without headers needs >=60 seconds.
      const seconds = retryAfter === null ? NaN : Number(retryAfter);
      const retryAt = Number.isFinite(seconds) ? seconds * 1000 :
        retryAfter ? Date.parse(retryAfter) - now() : NaN;
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      const resetWait = remaining === '0' && reset > 0 ? reset * 1000 - now() + 2000 : 0;
      const wait = Math.max(Number.isFinite(retryAt) ? retryAt + 1000 : 60000 * 2 ** attempt,
        resetWait, 1000);
      if (attempt === 3 || wait > 240000) {
        throw new GitHubRateLimitError('GitHub API rate limit (HTTP ' + response.status + '); scan deferred.');
      }
      console.warn('GitHub API rate limited; retrying in ' + Math.ceil(wait / 1000) + ' seconds.');
      await sleep(wait);
      continue;
    }
    if ([502, 503, 504].includes(response.status) && attempt < 3) {
      await sleep(3000 * 2 ** attempt);
      continue;
    }
    throw Error('GitHub request failed: HTTP ' + response.status);
  }
}

// Never publish a partial or zero snapshot just because a request was throttled.
export async function refreshUsage({ search, readRaw, writeSnapshot, warn = console.warn }) {
  try {
    const snapshot = await scanUsage({ search, readRaw });
    await writeSnapshot(snapshot);
    return snapshot;
  } catch (error) {
    if (!(error instanceof GitHubRateLimitError)) throw error;
    warn('::warning::' + error.message +
      ' Keeping the last successful usage.json unchanged. Check COMMITVERSE_SEARCH_TOKEN if this persists.');
    return null;
  }
}

async function main() {
  const token = process.env.COMMITVERSE_SEARCH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw Error('GitHub code search requires an authenticated token');
  let nextSearchAt = 0;
  const search = async (q, page) => {
    // Pace code-search requests to stay below the 10-per-minute search quota.
    await pause(Math.max(0, nextSearchAt - Date.now()));
    const url = new URL('https://api.github.com/search/code');
    url.search = new URLSearchParams({ q, page: String(page), per_page: '100' });
    const response = await fetchWithRetry(url, { headers: {
      Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'CommitVerse-public-usage' } });
    nextSearchAt = Date.now() + 6500;
    const result = await response.json();
    // GitHub allows only a small number of code search requests per minute.
    if (Number(response.headers.get('x-ratelimit-remaining')) === 0 &&
        response.headers.has('x-ratelimit-reset')) {
      const wait = Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now() + 2000;
      if (wait > 0 && wait <= 90000) await pause(wait);
    }
    return result;
  };
  const readRaw = async (repo, path) => {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const response = await fetchWithRetry('https://raw.githubusercontent.com/' + repo + '/HEAD/' + encoded,
      { headers: { 'User-Agent': 'CommitVerse-public-usage' } }, true);
    return response ? response.text() : null;
  };
  const snapshot = await refreshUsage({ search, readRaw, writeSnapshot: data =>
    writeFile(new URL('../usage.json', import.meta.url), JSON.stringify(data, null, 2) + '\n') });
  if (snapshot) console.log('Usage snapshot: ' + snapshot.profiles + ' public profiles, ' + JSON.stringify(snapshot.themes));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
