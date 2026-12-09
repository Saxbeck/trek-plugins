#!/usr/bin/env node
// Rebuilds this registry from the GitHub releases of the plugins listed in plugins.json.
//
//   plugins.json                  which repos are ours, and which registry to mirror
//   registry/plugins/<id>.json    one entry per plugin: its details and released versions
//   dist/index.json               the single file TREK reads (TREK_PLUGIN_REGISTRY_URL)
//
// For every release of a listed repo that has a plugin.zip attached and is not in the
// entry yet, it records the version with the zip's download address, size and sha256,
// and the commit the tag points at. TREK refuses a zip whose sha256 differs from the one
// recorded here, so a version that is already in an entry is never recomputed.
//
// No dependencies. Needs Node 20 or newer. Set GITHUB_TOKEN to avoid GitHub's low
// anonymous rate limit (the workflow does).

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRIES_DIR = join(ROOT, 'registry', 'plugins');
const INDEX_FILE = join(ROOT, 'dist', 'index.json');
const ASSET_NAME = 'plugin.zip';
const MAX_ZIP_BYTES = 50 * 1024 * 1024; // TREK's own limit for a plugin
const ID_PATTERN = /^[a-z][a-z0-9-]{2,39}$/;
const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};

async function get(url, extra = {}) {
  const headers = { 'User-Agent': 'trek-plugins-registry', ...extra };
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res;
}

// The token goes to the API only. Files and release zips are fetched the way TREK fetches
// them, anonymously: that proves they are public, and GitHub's file host answers 404 to a
// token that was issued for another repository.
const api = async (path) => {
  const extra = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) extra.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return (await get(`https://api.github.com${path}`, extra)).json();
};
const raw = (repo, sha, file) => `https://raw.githubusercontent.com/${repo}/${sha}/${file}`;

/** Newest first. Tags are plain vX.Y.Z, so three numbers are the whole comparison. */
function byVersionDescending(a, b) {
  const pa = a.version.split('.').map(Number);
  const pb = b.version.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
  return 0;
}

/** One released version, as TREK's registry format wants it. */
async function describeVersion(repo, release, asset) {
  const tag = release.tag_name;
  const { sha } = await api(`/repos/${repo}/commits/${encodeURIComponent(tag)}`);
  const manifest = await (await get(raw(repo, sha, 'trek-plugin.json'))).json();

  if (!ID_PATTERN.test(String(manifest.id))) throw new Error(`${repo} ${tag}: "${manifest.id}" is not a valid plugin id`);
  if (`v${manifest.version}` !== tag) {
    throw new Error(`${repo} ${tag}: trek-plugin.json at that tag says version ${manifest.version}`);
  }
  if (!manifest.trek) throw new Error(`${repo} ${tag}: trek-plugin.json declares no "trek" version range`);
  if (asset.size > MAX_ZIP_BYTES) throw new Error(`${repo} ${tag}: ${ASSET_NAME} is larger than 50 MB`);

  const bytes = Buffer.from(await (await get(asset.browser_download_url)).arrayBuffer());
  if (bytes.length !== asset.size) throw new Error(`${repo} ${tag}: downloaded ${bytes.length} bytes, GitHub lists ${asset.size}`);

  const version = {
    version: manifest.version,
    gitTag: tag,
    commitSha: sha,
    downloadUrl: asset.browser_download_url,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    trek: manifest.trek,
    size: bytes.length,
    apiVersion: manifest.apiVersion ?? 1,
    nativeModules: manifest.nativeModules === true,
    publishedAt: release.published_at,
  };
  if (Array.isArray(manifest.requiredAddons) && manifest.requiredAddons.length) version.requiredAddons = manifest.requiredAddons;
  if (Array.isArray(manifest.pluginDependencies) && manifest.pluginDependencies.length) {
    version.pluginDependencies = manifest.pluginDependencies;
  }
  return { version, manifest };
}

/** The entry for one of our repos, with any newly released versions added. */
async function syncRepo(repo, existingByRepo) {
  const existing = existingByRepo.get(repo.toLowerCase()) ?? null;
  const known = new Set((existing?.versions ?? []).map((v) => v.gitTag));
  const releases = await api(`/repos/${repo}/releases?per_page=100`);

  const versions = [...(existing?.versions ?? [])];
  const manifests = new Map(); // version -> manifest, for the ones read in this run
  for (const release of releases) {
    if (release.draft || release.prerelease || !TAG_PATTERN.test(release.tag_name) || known.has(release.tag_name)) continue;
    const asset = (release.assets ?? []).find((a) => a.name === ASSET_NAME);
    if (!asset) continue;
    const { version, manifest } = await describeVersion(repo, release, asset);
    versions.push(version);
    manifests.set(version.version, manifest);
    console.log(`  + ${manifest.id} ${version.version}`);
  }
  if (versions.length === 0) {
    console.log(`  ${repo}: no release with a ${ASSET_NAME} yet, skipped`);
    return null;
  }
  versions.sort(byVersionDescending);

  // The card on the Discover tab describes the newest version. If that one was already
  // in the entry, the entry's own details are current.
  const latest = versions[0];
  const manifest = manifests.get(latest.version);
  const entry = manifest
    ? {
        id: manifest.id,
        name: manifest.name,
        author: manifest.author,
        description: manifest.description,
        repo,
        type: manifest.type,
        ...(manifest.icon ? { icon: manifest.icon } : {}),
        homepage: `https://github.com/${repo}`,
        screenshotUrl: raw(repo, latest.commitSha, 'docs/screenshot.png'),
      }
    : { ...existing, versions: undefined };

  if (existing && existing.id !== entry.id) {
    throw new Error(`${repo}: the plugin id changed from "${existing.id}" to "${entry.id}". An id is permanent.`);
  }
  return { ...entry, versions };
}

function loadEntries() {
  const byRepo = new Map();
  if (!existsSync(ENTRIES_DIR)) return byRepo;
  for (const file of readdirSync(ENTRIES_DIR).filter((f) => f.endsWith('.json'))) {
    const entry = readJson(join(ENTRIES_DIR, file));
    byRepo.set(String(entry.repo).toLowerCase(), entry);
  }
  return byRepo;
}

/** TREK only downloads from GitHub's own hosts; anything else would fail at install time. */
function assertInstallable(entry) {
  for (const field of ['id', 'name', 'author', 'description', 'repo', 'type']) {
    if (!entry[field]) throw new Error(`${entry.id ?? entry.repo}: the entry has no "${field}"`);
  }
  for (const v of entry.versions) {
    const host = new URL(v.downloadUrl).hostname.toLowerCase();
    const allowed = host === 'github.com' || host === 'codeload.github.com' || host.endsWith('.githubusercontent.com');
    if (!v.downloadUrl.startsWith('https://') || !allowed) throw new Error(`${entry.id} ${v.version}: TREK will not download from ${host}`);
    if (!/^[0-9a-f]{64}$/.test(v.sha256)) throw new Error(`${entry.id} ${v.version}: bad sha256`);
  }
}

/** The other registry's plugins, so Discover keeps showing them. Ours win on the same id. */
async function mirrored(url, ownIds) {
  if (!url) return [];
  try {
    const upstream = await (await get(url)).json();
    if (!Array.isArray(upstream.plugins)) throw new Error('it has no "plugins" list');
    return upstream.plugins.filter((p) => p && !ownIds.has(p.id));
  } catch (err) {
    // Keep what the last run mirrored: an outage upstream must not empty the Discover tab.
    console.warn(`  mirror not refreshed (${err.message}); keeping the previous copy`);
    if (!existsSync(INDEX_FILE)) return [];
    return readJson(INDEX_FILE).plugins.filter((p) => !ownIds.has(p.id) && p.registry !== 'own');
  }
}

async function main() {
  const config = readJson(join(ROOT, 'plugins.json'));
  const repos = config.plugins ?? [];
  for (const repo of repos) if (!REPO_PATTERN.test(repo)) throw new Error(`plugins.json: "${repo}" is not an owner/name repository`);

  const existingByRepo = loadEntries();
  const own = [];
  console.log('Our plugins:');
  for (const repo of repos) {
    const entry = await syncRepo(repo, existingByRepo);
    if (!entry) continue;
    if (own.some((e) => e.id === entry.id)) throw new Error(`two repositories publish the plugin id "${entry.id}"`);
    assertInstallable(entry);
    writeJson(join(ENTRIES_DIR, `${entry.id}.json`), entry);
    own.push(entry);
  }

  const ownIds = new Set(own.map((e) => e.id));
  console.log(config.mirror ? `Mirroring ${config.mirror}` : 'No mirror configured.');
  const others = await mirrored(config.mirror, ownIds);

  // `registry: 'own'` is our marker (TREK ignores fields it does not know).
  const plugins = [...own.map((e) => ({ ...e, registry: 'own' })), ...others].sort((a, b) => a.id.localeCompare(b.id));

  // Only touch the file when the plugins changed, so a run with nothing new commits nothing.
  const previous = existsSync(INDEX_FILE) ? readJson(INDEX_FILE) : null;
  if (previous && JSON.stringify(previous.plugins) === JSON.stringify(plugins)) {
    console.log(`dist/index.json is up to date: ${own.length} of ours, ${others.length} mirrored.`);
    return;
  }
  writeJson(INDEX_FILE, { schemaVersion: 1, generatedAt: new Date().toISOString(), plugins });
  console.log(`Wrote dist/index.json: ${own.length} of ours, ${others.length} mirrored.`);
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
