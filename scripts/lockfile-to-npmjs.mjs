#!/usr/bin/env node
// Rewrites package-lock.json so that every package is resolved from registry.npmjs.org with a sha512 integrity, and keeps each version.
//
// Why: a lockfile that resolves through one private feed only works for people who can reach that feed. npm rewrites the host of a registry.npmjs.org URL to the
// registry or mirror a person has configured (replace-registry-host), and `npm ci` checks the sha512 of every tarball, so this form works behind a corporate mirror too.
//
// How: for every entry whose `resolved` is not on registry.npmjs.org, ask registry.npmjs.org for that exact name and version. The tarball must be the same bytes:
// the integrity the lockfile already holds (sha1 or sha512) must equal what the registry publishes for that version, otherwise nothing is written and the run fails.
// Then the entry gets the registry.npmjs.org URL and the sha512 integrity. Versions never change.
//
//   node scripts/lockfile-to-npmjs.mjs                              rewrite package-lock.json in place
//   node scripts/lockfile-to-npmjs.mjs --check                      exit 1 when the lockfile is not all registry.npmjs.org with sha512 (writes nothing)
//   node scripts/lockfile-to-npmjs.mjs --same-versions-as <file>    exit 1 when the lockfile pins other versions than <file> (writes nothing)
//   --lockfile <file>                                                works on <file> instead of package-lock.json
import fs from 'node:fs';
import path from 'node:path';
import { isMain, root } from './lib/cli.mjs';

export const NPMJS = 'https://registry.npmjs.org';

// The package a lockfile key stands for: the `name` of an alias entry, otherwise the last node_modules/ segment of the key.
export function packageName(key, entry) {
  if (entry?.name) return entry.name;
  const at = key.lastIndexOf('node_modules/');
  return at < 0 ? key : key.slice(at + 'node_modules/'.length);
}

// registry.npmjs.org writes a tarball URL as <registry>/<name>/-/<file>.tgz (a scoped name keeps its slash).
export function npmjsTarball(name, resolved) {
  const file = decodeURIComponent(new URL(resolved).pathname.split('/').pop());
  return `${NPMJS}/${name}/-/${file}`;
}

const hex = (base64) => Buffer.from(base64, 'base64').toString('hex');

// Whether the integrity a lockfile holds describes the same bytes as the registry's `dist` of that version.
export function sameBytes(integrity, dist) {
  for (const part of String(integrity ?? '').split(/\s+/).filter(Boolean)) {
    const [algorithm, digest] = [part.slice(0, part.indexOf('-')), part.slice(part.indexOf('-') + 1)];
    if (algorithm === 'sha1' && dist?.shasum) return hex(digest) === String(dist.shasum).toLowerCase();
    if (algorithm === 'sha512' && dist?.integrity) return String(dist.integrity).split(/\s+/).includes(part);
  }
  return false;
}

// The sha512 integrity to write: the registry's, or null when it publishes none (very old packages).
export const sha512Of = (dist) => String(dist?.integrity ?? '').split(/\s+/).find((part) => part.startsWith('sha512-')) ?? null;

export const isOnNpmjs = (resolved) => typeof resolved === 'string' && resolved.startsWith(`${NPMJS}/`);
const isRegistryUrl = (resolved) => typeof resolved === 'string' && /^https?:\/\//.test(resolved);

// What is wrong with a lockfile, as a list of messages: entries that are not on registry.npmjs.org, and entries without a sha512 integrity.
export function lockfileProblems(lock) {
  const problems = [];
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!key || !isRegistryUrl(entry.resolved)) continue;
    if (!isOnNpmjs(entry.resolved)) problems.push(`${key}: resolved from ${new URL(entry.resolved).host}`);
    if (!String(entry.integrity ?? '').startsWith('sha512-')) problems.push(`${key}: integrity is ${String(entry.integrity ?? '').split('-')[0] || 'missing'}, not sha512`);
  }
  return problems;
}

// Rewrites `lock` (a parsed package-lock.json) and returns { lock, converted, kept } or throws with every package whose bytes differ.
// `fetchDist(name, version)` returns the registry's `dist` object of that version.
export async function convertLockfile(lock, { fetchDist, concurrency = 12 }) {
  const work = Object.entries(lock.packages ?? {}).filter(([key, entry]) => key && isRegistryUrl(entry.resolved) && (!isOnNpmjs(entry.resolved) || !String(entry.integrity ?? '').startsWith('sha512-')));
  const differing = [];
  const missing = [];
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= work.length) return;
      const [key, entry] = work[index];
      const name = packageName(key, entry);
      const dist = await fetchDist(name, entry.version);
      if (!dist) { missing.push(`${name}@${entry.version}`); continue; }
      if (entry.integrity && !sameBytes(entry.integrity, dist)) { differing.push(`${name}@${entry.version}`); continue; }
      entry.resolved = npmjsTarball(name, entry.resolved);
      const sha512 = sha512Of(dist);
      if (sha512) entry.integrity = sha512;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(work.length, 1)) }, worker));
  if (missing.length || differing.length) {
    throw new Error([
      missing.length ? `registry.npmjs.org does not publish: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ` and ${missing.length - 20} more` : ''}` : '',
      differing.length ? `different bytes on registry.npmjs.org (integrity does not match): ${differing.slice(0, 20).join(', ')}${differing.length > 20 ? ` and ${differing.length - 20} more` : ''}` : '',
    ].filter(Boolean).join('\n'));
  }
  return { lock, converted: work.length };
}

async function fetchDistFromRegistry(name, version) {
  const url = `${NPMJS}/${name.replace('/', '%2f')}/${encodeURIComponent(version)}`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(60_000) });
      if (response.status === 404) return null;
      if (response.ok) return (await response.json()).dist ?? null;
      if (response.status < 500 && response.status !== 429) throw new Error(`HTTP ${response.status} for ${name}@${version}`);
    } catch (error) {
      if (attempt === 4) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
  throw new Error(`could not read ${name}@${version} from ${NPMJS}`);
}

// The version each lockfile key pins (a workspace link has no version: its target stands for it).
export const versionsOf = (lock) => Object.fromEntries(Object.entries(lock.packages ?? {}).filter(([key]) => key).map(([key, entry]) => [key, entry.version ?? entry.resolved ?? '']));

// Every key whose pinned version differs between two lockfiles, added or removed ones included.
export function versionDifferences(before, after) {
  const [was, now] = [versionsOf(before), versionsOf(after)];
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()
    .filter((key) => was[key] !== now[key])
    .map((key) => `${key}: ${was[key] ?? 'absent'} -> ${now[key] ?? 'absent'}`);
}

const optionOf = (argv, name) => {
  const at = argv.indexOf(name);
  return at < 0 ? null : argv[at + 1] ?? null;
};

export async function main(argv = process.argv.slice(2)) {
  const file = path.resolve(optionOf(argv, '--lockfile') ?? path.join(root, 'package-lock.json'));
  const raw = fs.readFileSync(file, 'utf8');
  const lock = JSON.parse(raw);
  const before = optionOf(argv, '--same-versions-as');
  if (argv.includes('--check') || before) {
    let failed = false;
    const problems = argv.includes('--check') || !before ? lockfileProblems(lock) : [];
    if (problems.length) {
      console.error(`${path.basename(file)} is not all registry.npmjs.org with sha512 integrity (${problems.length} problem${problems.length > 1 ? 's' : ''}):\n  ${problems.slice(0, 20).join('\n  ')}`);
      failed = true;
    } else if (argv.includes('--check')) {
      console.log(`${path.basename(file)}: every package resolves from registry.npmjs.org with a sha512 integrity.`);
    }
    if (before) {
      const differences = versionDifferences(JSON.parse(fs.readFileSync(path.resolve(before), 'utf8')), lock);
      if (differences.length) {
        console.error(`${path.basename(file)} pins other versions than ${path.basename(before)} (${differences.length}):\n  ${differences.slice(0, 20).join('\n  ')}`);
        failed = true;
      } else {
        console.log(`${path.basename(file)} pins the same ${Object.keys(versionsOf(lock)).length} versions as ${path.basename(before)}.`);
      }
    }
    return failed ? 1 : 0;
  }
  const { converted } = await convertLockfile(lock, { fetchDist: fetchDistFromRegistry });
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  fs.writeFileSync(file, `${JSON.stringify(lock, null, 2).replace(/\n/g, eol)}${eol}`);
  const problems = lockfileProblems(lock);
  console.log(`${path.basename(file)}: ${converted} entries now resolve from registry.npmjs.org; ${problems.length} left to look at.`);
  if (problems.length) console.log(`  ${problems.slice(0, 20).join('\n  ')}`);
  return problems.length ? 1 : 0;
}

if (isMain(import.meta.url)) {
  main().then((code) => process.exit(code), (error) => { console.error(error.message); process.exit(1); });
}
