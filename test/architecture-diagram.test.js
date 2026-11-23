import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, facts, ICON_DIR, OUTPUT, usedIcons, widthOf, wrap } from '../scripts/build-architecture-diagram.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');
const DOCS = ['README.md', ...readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)];
const svg = () => readFileSync(OUTPUT, 'utf8').replace(/\r\n/g, '\n');

const unescapeXml = (value) => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

// The pictures of a document, in Markdown or as an img tag, outside code blocks.
function imagesOf(markdown) {
  const text = markdown.replace(/^```[\s\S]*?^```/gm, '');
  const found = [...text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((match) => ({ src: match[2], alt: match[1] }));
  for (const [tag] of text.matchAll(/<img\b[^>]*>/gi)) found.push({ src: /\ssrc="([^"]*)"/i.exec(tag)?.[1], alt: /\salt="([^"]*)"/i.exec(tag)?.[1] });
  return found;
}

test('the committed architecture diagram is what its generator produces from the agent, the functions and the default model, and --check says so', () => {
  assert.equal(svg(), build(), 'run: node scripts/build-architecture-diagram.mjs');
  const check = spawnSync(process.execPath, [join(root, 'scripts', 'build-architecture-diagram.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(spawnSync(process.execPath, [join(root, 'scripts', 'build-architecture-diagram.mjs'), '--help'], { encoding: 'utf8' }).status, 0);
});

test('the diagram is a well-formed, self-contained image: balanced tags, unique ids that every reference finds, no script, no external file', () => {
  const picture = svg();
  const open = [];
  for (const [, closing, name, , selfClosing] of picture.matchAll(/<(\/?)([A-Za-z][\w:.-]*)((?:\s[^<>]*?)?)(\/?)>/g)) {
    if (selfClosing) continue;
    if (closing) assert.equal(open.pop(), name, `</${name}> does not close the element that is open`);
    else open.push(name);
  }
  assert.deepEqual(open, [], 'elements left open');

  const ids = [...picture.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, `an id is used twice: ${ids.filter((id, index) => ids.indexOf(id) !== index).join(', ')}`);
  const references = [
    ...[...picture.matchAll(/url\(#([^)]+)\)/g)].map((match) => match[1]),
    ...[...picture.matchAll(/\shref="#([^"]+)"/g)].map((match) => match[1]),
    ...[...picture.matchAll(/aria-labelledby="([^"]+)"/g)].flatMap((match) => match[1].split(/\s+/)),
  ];
  assert.ok(references.length > 10, 'the diagram references its gradients and markers');
  assert.deepEqual(references.filter((id) => !ids.includes(id)), [], 'a reference points at an id that does not exist');

  assert.doesNotMatch(picture, /<(script|foreignObject|image|use|style|a|iframe|object|embed)\b/i, 'only vector shapes and text');
  assert.doesNotMatch(picture, /\son[a-z]+\s*=|javascript:|xlink:href|\shref="(?!#)/i, 'no event handler, no link to anything outside the image');
  assert.match(picture, /^<svg [^>]*viewBox="0 0 \d+ \d+"[^>]*role="img"/, 'a viewBox, so that it scales, and a role');
  assert.match(picture, /<title id="architecture-title">[^<]+<\/title>\s*<desc id="architecture-description">[^<]{80,}<\/desc>/, 'a title and a description for a screen reader');
});

test('the diagram says what the repository says: the agent, its Skills and tools, the functions, the default model and its capacity', () => {
  const { agent, skills, tools, functions, model, capacity } = facts();
  const texts = [...svg().matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map((match) => unescapeXml(match[1])).join(' ');
  assert.ok(functions.length >= 5 && functions.includes('agentTurn'), `the functions of the app are listed: ${functions.join(', ')}`);
  assert.ok(skills.length === 3 && tools >= 9);
  for (const expected of [`${functions.length} functions`, model, `${capacity}K TPM`, `${skills.length} Skills`, `${tools} function tools`, ...skills]) {
    assert.ok(texts.replace(/\s+/g, ' ').includes(expected), `the diagram does not say "${expected}"`);
  }
  assert.match(texts, new RegExp(agent));
});

test('every number of the legend is on a part of the picture, and every number of the picture is in the legend', () => {
  const badges = [...svg().matchAll(/<circle [^>]*r="11"[^>]*\/><text [^>]*>(\d)<\/text>/g)].map((match) => Number(match[1]));
  const counts = new Map();
  for (const number of badges) counts.set(number, (counts.get(number) ?? 0) + 1);
  assert.deepEqual([...counts.keys()].sort(), [1, 2, 3, 4, 5, 6]);
  for (const [number, count] of counts) assert.ok(count >= 2, `number ${number} is only drawn ${count} time(s): it needs a place in the picture and a line in the legend`);
});

test('every icon is used by the diagram or the README, is named in the notice, and is plain vector art; the diagram embeds only icons that exist', () => {
  build();
  const used = usedIcons();
  const files = readdirSync(ICON_DIR).filter((name) => name.endsWith('.svg'));
  const notice = read('docs/img/icons/NOTICE.md');
  const readme = read('README.md');
  const problems = [];
  for (const name of used) if (!files.includes(`${name}.svg`)) problems.push(`the diagram embeds ${name}.svg, which is not in docs/img/icons`);
  for (const file of files) {
    if (!used.includes(file.replace(/\.svg$/, '')) && !readme.includes(`docs/img/icons/${file}`)) problems.push(`${file} is used by neither the diagram nor the README`);
    if (!notice.includes(`\`${file}\``)) problems.push(`${file} is not named in docs/img/icons/NOTICE.md`);
    if (/<script|<style|<image|<foreignObject|\son[a-z]+\s*=|\shref="(?!#)|xlink:href/i.test(read(`docs/img/icons/${file}`))) problems.push(`${file} holds more than vector art`);
  }
  for (const name of notice.matchAll(/`([a-z-]+\.svg)`/g)) if (!files.includes(name[1])) problems.push(`the notice names ${name[1]}, which is not in docs/img/icons`);
  assert.deepEqual(problems, []);
});

test('every picture that the README and the guides show exists and says what it shows (only an icon next to a name may have an empty description)', () => {
  const problems = [];
  let count = 0;
  for (const doc of DOCS) {
    for (const { src, alt } of imagesOf(read(doc))) {
      if (/^https?:/i.test(src ?? '')) continue;
      count += 1;
      if (!src) problems.push(`${doc}: an img without a src`);
      else if (!existsSync(resolve(root, dirname(doc), src))) problems.push(`${doc}: ${src} does not exist`);
      if (alt === undefined) problems.push(`${doc}: ${src} has no alt attribute`);
      else if (!alt.trim() && !/(^|\/)img\/icons\//.test(src ?? '')) problems.push(`${doc}: ${src} has an empty alt`);
    }
  }
  assert.ok(count >= 5, `found only ${count} pictures`);
  assert.deepEqual(problems, []);
});

test('the README shows the architecture diagram, described by the diagram\'s own description, so that the two cannot drift apart', () => {
  const picture = imagesOf(read('README.md')).find(({ src }) => src === 'docs/img/architecture.svg');
  assert.ok(picture, 'the README does not show docs/img/architecture.svg');
  const description = unescapeXml(/<desc id="architecture-description">([^<]*)<\/desc>/.exec(svg())[1]);
  assert.ok(description.length >= 80, 'the description of the diagram is too short to say what it shows');
  assert.equal(picture.alt, description, 'the alt text of the diagram in the README is not the <desc> of docs/img/architecture.svg: copy it from there');
});

test('the generator refuses a text that does not fit its box and a card that is too small for its rows', () => {
  const data = facts();
  assert.doesNotThrow(() => build(data));
  assert.throws(() => build({ ...data, model: 'a-model-with-an-absurdly-long-name-that-cannot-fit-the-card' }), /does not fit/);
  assert.throws(() => build({ ...data, agent: `${data.agent}-with-a-very-long-description `.repeat(20) }), /rows need/);
});

test('wrap keeps every word in order and no row wider than the box', () => {
  const content = 'Versioned Skills of the project: fabric-ai-cu-forecast, fabric-capacity-insights, semantic-model-complexity';
  const rows = wrap(content, 12, 174);
  assert.ok(rows.length > 2);
  assert.equal(rows.join(' '), content);
  for (const row of rows) assert.ok(widthOf(row, 12, 400) <= 174, `"${row}" is wider than the box`);
  assert.deepEqual(wrap('', 12, 100), []);
});
