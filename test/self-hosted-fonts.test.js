import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
const FRONTEND = 'packages/frontend';

// The Fabric tenant setting "Enforce a strict content security policy for static-hosted Fabric Apps" lets a page ask only Fabric, Power BI and the app's own backend for anything, and the
// policy cannot be changed. Without the setting a font from a CDN still makes every user's browser contact a third party from inside a customer's app. So the page and the CSS of the build
// name no host at all, except the XML namespace that an SVG declares.
const WHY = 'the strict content security policy of Fabric Apps blocks every other host, and without it each user\'s browser would still contact a third party: serve it from the app instead';
const NAMESPACE_HOSTS = new Set(['www.w3.org']);
// A host named by an absolute address, or by a protocol-relative one (//host/path) in an attribute, a url() or an @import.
const hostsOf = (text) => [...new Set([...text.matchAll(/(?:https?:|(?<=["'(=\s]))\/\/([A-Za-z0-9.-]+)/gi)].map(([, host]) => host.toLowerCase()))].filter((host) => !NAMESPACE_HOSTS.has(host));
const FONT_CDNS = /fonts\.(?:googleapis|gstatic)\.com/i;

const filesUnder = (dir, keep) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
  const path = `${dir}/${entry.name}`;
  if (entry.isDirectory()) return filesUnder(path, keep);
  return keep(path) ? [path] : [];
});
const appSources = filesUnder(`${FRONTEND}/src`, (file) => /\.(css|tsx?)$/.test(file) && !/\.spec\.tsx?$/.test(file));

// The font packages of the interface and the weights it sets (the same as when the fonts came from a CDN).
const FAMILIES = {
  '@fontsource/ibm-plex-sans': { family: 'IBM Plex Sans', weights: [400, 500, 600] },
  '@fontsource/ibm-plex-sans-condensed': { family: 'IBM Plex Sans Condensed', weights: [500, 600, 700] },
  '@fontsource/ibm-plex-mono': { family: 'IBM Plex Mono', weights: [400, 500, 600] },
};

// The CSS files of the font packages that the app imports, from a script or from its own CSS.
const fontImports = [...new Set(appSources.flatMap((file) => [...read(file).matchAll(/['"](@fontsource\/[^'"]+\.css)['"]/g)].map(([, specifier]) => specifier)))].sort();

function installedFile(specifier) {
  const [scope, name, ...rest] = specifier.split('/');
  for (const base of [`${FRONTEND}/node_modules`, 'node_modules']) {
    const file = join(root, base, scope, name, ...rest);
    if (existsSync(file)) return file;
  }
  return assert.fail(`${specifier} is not installed: run npm ci`);
}

function facesOf(file) {
  const css = readFileSync(file, 'utf8');
  return [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body]) => {
    const value = (property) => new RegExp(`(?:^|[;{\\s])${property}\\s*:\\s*([^;]+)`).exec(body)?.[1].trim();
    return {
      file,
      family: value('font-family')?.replace(/^['"]|['"]$/g, ''),
      weight: Number(value('font-weight')),
      style: value('font-style'),
      display: value('font-display'),
      range: value('unicode-range') ?? '',
      urls: [...(value('src') ?? '').matchAll(/url\(\s*['"]?([^'")\s]+)['"]?\s*\)/g)].map(([, url]) => url),
    };
  });
}

test('the page asks no other host for anything: no CDN for fonts, and an icon that is a file of the app, not a data address', () => {
  const html = read(`${FRONTEND}/index.html`);
  assert.deepEqual(hostsOf(html), [], `index.html names a host: ${WHY}`);
  assert.doesNotMatch(html, FONT_CDNS, `index.html loads fonts from a CDN: ${WHY}`);
  assert.doesNotMatch(html, /data:/i, 'index.html holds a data: address, which a policy that does not allow data: for images drops');
  const icon = /<link\s[^>]*\brel="icon"[^>]*>/.exec(html)?.[0];
  assert.ok(icon, 'index.html has no <link rel="icon">');
  const href = /\bhref="([^"]+)"/.exec(icon)?.[1] ?? '';
  assert.match(href, /^\/[^/]/, `the icon (${href}) is not a file of the app`);
  assert.match(icon, /\btype="image\/svg\+xml"/);
  const file = `${FRONTEND}/public${href}`;
  assert.ok(existsSync(join(root, file)), `${file} does not exist: Vite copies public/ to the root of the build`);
  const svg = read(file);
  assert.match(svg, /<svg\s[^>]*\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/, 'an SVG used as an image needs its namespace');
  assert.deepEqual(hostsOf(svg), []);
  assert.doesNotMatch(svg, /<script|<image|href=/i);
  assert.equal(svg.match(/<rect\b/g)?.length, 4, 'the icon is the four bars of the app');
});

test('no CSS of the build names a host or holds a data address, no source of the app reaches for a font CDN, and what the font packages point at is a file next to their CSS', () => {
  const found = [];
  for (const file of appSources) {
    const text = read(file);
    if (/\.css$/.test(file)) {
      for (const host of hostsOf(text.replace(/\/\*[\s\S]*?\*\//g, ''))) found.push(`${file}: ${host}`);
      if (/url\(\s*['"]?data:/i.test(text)) found.push(`${file}: a data: address`);
    }
    if (FONT_CDNS.test(text)) found.push(`${file}: a font CDN`);
  }
  assert.deepEqual(found, [], WHY);
  for (const specifier of fontImports) {
    const css = readFileSync(installedFile(specifier), 'utf8');
    assert.deepEqual(hostsOf(css), [], `${specifier} names a host: ${WHY}`);
    assert.doesNotMatch(css, /url\(\s*['"]?(?:data:|https?:|\/)/i, `${specifier} points at something that is not a file next to it`);
  }
});

test('the three families of the interface are declared by their packages in the weights the interface sets, with font-display swap, and each font stack of global.css leads with one of them', () => {
  const declared = {};
  const faces = fontImports.map(installedFile).flatMap(facesOf);
  assert.ok(faces.length >= 9, `the app imports ${fontImports.length} CSS files of font packages that declare ${faces.length} faces`);
  for (const face of faces) {
    const where = `${face.family} ${face.weight}`;
    assert.equal(face.style, 'normal', where);
    assert.equal(face.display, 'swap', `${where} must show the fallback font until the font is there`);
    assert.ok(face.urls.some((url) => /\.woff2$/.test(url)), `${where} has no woff2 file`);
    for (const url of face.urls) assert.ok(existsSync(resolve(dirname(face.file), url)), `${where}: ${url} is not in the package`);
    // A subset file of Fontsource (latin-400.css) has no unicode-range of its own: the subset is in the name of the font file.
    const latin = /\bU\+0000-00FF\b/i.test(face.range) || face.urls.some((url) => /-latin-\d+-normal\.woff2$/.test(url));
    (declared[face.family] ??= {})[face.weight] ||= latin;
  }
  assert.deepEqual(Object.keys(declared).sort(), Object.values(FAMILIES).map(({ family }) => family).sort(), 'the families the app imports');
  for (const { family, weights } of Object.values(FAMILIES)) {
    assert.deepEqual(Object.keys(declared[family]).map(Number).sort((a, b) => a - b), weights, `the weights of ${family} that the app imports`);
    for (const weight of weights) assert.equal(declared[family][weight], true, `${family} ${weight}: the latin subset (the English text of the interface) is not imported`);
  }

  const css = read(`${FRONTEND}/src/global.css`);
  const stacks = [...css.matchAll(/--font-(?:heading|base|monospace|numeric):\s*([^;]+);/g)].map(([, stack]) => stack.split(',')[0].trim().replace(/^['"]|['"]$/g, ''));
  assert.equal(stacks.length, 4, 'global.css has the four font stacks');
  assert.deepEqual([...new Set(stacks)].sort(), Object.keys(declared).sort(), 'the first family of the stacks and the families that are declared are not the same names');

  // The Tailwind licence banner is kept in the built CSS only at the very start of the file, so global.css must be the first CSS that main.tsx imports.
  const main = read(`${FRONTEND}/src/main.tsx`);
  const firstFont = main.indexOf("'@fontsource/");
  assert.ok(firstFont < 0 || (main.includes("'./global.css'") && main.indexOf("'./global.css'") < firstFont), 'main.tsx imports a font package before global.css');
});

test('each font package is pinned to one exact version, and the lockfile holds it from registry.npmjs.org with a sha512, under the open font licence that the build copies into THIRD_PARTY_NOTICES.txt', () => {
  const dependencies = JSON.parse(read(`${FRONTEND}/package.json`)).dependencies;
  const lock = JSON.parse(read('package-lock.json')).packages;
  for (const name of Object.keys(FAMILIES)) {
    assert.match(dependencies[name] ?? '', /^\d+\.\d+\.\d+$/, `${name} is not pinned to an exact version in packages/frontend/package.json`);
    const entry = lock[`node_modules/${name}`];
    assert.equal(entry?.version, dependencies[name], `package-lock.json holds another version of ${name}`);
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\/@fontsource\//, `${name} is not resolved from registry.npmjs.org`);
    assert.match(entry.integrity, /^sha512-/, `${name} has no sha512 integrity`);
    assert.match(readFileSync(installedFile(`${name}/LICENSE`), 'utf8'), /SIL OPEN FONT LICENSE/i, `${name} ships no licence text for THIRD_PARTY_NOTICES.txt`);
  }
});
