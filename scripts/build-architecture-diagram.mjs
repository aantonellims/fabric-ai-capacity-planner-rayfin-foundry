#!/usr/bin/env node
// Generates docs/img/architecture.svg, the architecture diagram of the README, from what the repository itself says: the agent of agent/agent.json (its Skills and its tools), the
// functions of packages/functions/src/function_app.ts and the default model of scripts/lib/model.mjs, so that the diagram cannot drift from them.
// The official Microsoft icons of docs/img/icons are embedded in it (a picture that GitHub shows cannot load another file), each next to the name of what it stands for.
//   node scripts/build-architecture-diagram.mjs            writes docs/img/architecture.svg
//   node scripts/build-architecture-diagram.mjs --check    changes nothing; fails when the committed diagram is not what this script produces
// Edit the layout here, build, and commit both. `npm run test:deploy` runs the same check.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CAPACITY, DEFAULT_MODEL } from './lib/model.mjs';
import { isMain } from './lib/cli.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUTPUT = path.join(root, 'docs', 'img', 'architecture.svg');
export const ICON_DIR = path.join(root, 'docs', 'img', 'icons');

const W = 1280;
const H = 830;
const FONT = 'Segoe UI, Helvetica, Arial, sans-serif';
const INK = '#1b1b1b';
const MUTED = '#555555';
const COLOR = { line: '#444444', blue: '#0f6cbd', purple: '#7a3e9d', green: '#0b6a5a', grey: '#6b6b6b' };

// A text that is wider than its box is a mistake of this layout, found when the diagram is built and not by a reader. The widths are those of Arial, the widest of the fonts
// that the diagram falls back on, with a margin. Every such text is collected, so that one build lists them all.
const CHAR_WIDTH = 0.56;
export const widthOf = (content, size, weight) => String(content).length * size * CHAR_WIDTH * (weight >= 600 ? 1.07 : 1);
let overflows = [];

const esc = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (value) => Math.round(value * 100) / 100;

// ---------- what the repository says ----------
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

export function facts() {
  const agent = JSON.parse(read('agent', 'agent.json'));
  const functions = [...read('packages', 'functions', 'src', 'function_app.ts').matchAll(/udf\.func\(\s*'([A-Za-z]+)'/g)].map((match) => match[1]);
  return {
    agent: agent.name, skills: agent.skills, tools: agent.tools.filter((tool) => tool.type === 'function').length, functions,
    model: DEFAULT_MODEL, capacity: DEFAULT_CAPACITY,
  };
}

// ---------- drawing ----------
let iconCount = 0;
let usedIconNames = new Set();

// The icons that the last diagram embedded.
export const usedIcons = () => [...usedIconNames].sort();

// An icon of docs/img/icons as a nested svg. The ids of its gradients are made unique, so that the same icon can be used twice and no two icons share one.
function icon(name, x, y, size) {
  usedIconNames.add(name);
  const raw = fs.readFileSync(path.join(ICON_DIR, `${name}.svg`), 'utf8');
  const match = /<svg\b([^>]*)>([\s\S]*)<\/svg>\s*$/.exec(raw);
  if (!match) throw new Error(`${name}.svg is not an svg`);
  const [, attributes, body] = match;
  if (/<style|<script|<image|<use|href="https?:/i.test(body)) throw new Error(`${name}.svg holds something that cannot be embedded safely`);
  const width = Number(/\swidth="([\d.]+)"/.exec(attributes)?.[1]);
  const height = Number(/\sheight="([\d.]+)"/.exec(attributes)?.[1]);
  const viewBox = /\sviewBox="([^"]+)"/.exec(attributes)?.[1] ?? (Number.isFinite(width) && Number.isFinite(height) ? `0 0 ${width} ${height}` : undefined);
  if (!viewBox) throw new Error(`${name}.svg has neither a viewBox nor a size`);
  const prefix = `i${++iconCount}-`;
  let inner = body.replace(/<title>[\s\S]*?<\/title>/g, '');
  for (const id of [...inner.matchAll(/(?<=\s)id="([^"]+)"/g)].map((found) => found[1])) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    inner = inner.replace(new RegExp(`(?<=\\s)id="${escaped}"`, 'g'), `id="${prefix}${id}"`)
      .replace(new RegExp(`url\\(#${escaped}\\)`, 'g'), `url(#${prefix}${id})`)
      .replace(new RegExp(`href="#${escaped}"`, 'g'), `href="#${prefix}${id}"`);
  }
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${viewBox}">${inner}</svg>`;
}

function text(x, y, content, { size = 13, weight = 400, fill = INK, anchor = 'start', max } = {}) {
  if (max !== undefined && widthOf(content, size, weight) > max) {
    overflows.push(`"${content}" (${size}px) does not fit in ${max}px: it needs about ${Math.round(widthOf(content, size, weight))}px.`);
  }
  return `<text x="${num(x)}" y="${num(y)}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(content)}</text>`;
}

function lines(x, y, rows, { size = 12.5, gap = 17, fill = MUTED, max } = {}) {
  return rows.map((row, index) => text(x, y + index * gap, row, { size, fill, max })).join('\n');
}

// The words of a text, in rows that each fit the width.
export function wrap(content, size, max) {
  const rows = [];
  let row = '';
  for (const word of String(content).split(/\s+/)) {
    const next = row ? `${row} ${word}` : word;
    if (row && widthOf(next, size, 400) > max) {
      rows.push(row);
      row = word;
    } else row = next;
  }
  return row ? [...rows, row] : rows;
}

function box(x, y, w, h, { fill = '#ffffff', stroke = '#bdbdbd', sw = 1.5, dash, rx = 10 } = {}) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash ? ` stroke-dasharray="${dash}"` : ''}/>`;
}

// A card: an optional icon, a title and a few lines of detail (given as rows, or as a body that is wrapped to the card), all inside the box.
function card(x, y, w, h, { iconName, iconSize = 34, title, rows = [], body, rowSize = 12.5, rowGap = 17, box: style }) {
  const textX = x + (iconName ? iconSize + 20 : 14);
  const room = x + w - textX - 10;
  const shown = body ? wrap(body, rowSize, room) : rows;
  if (shown.length && 47 + (shown.length - 1) * rowGap + 6 > h) overflows.push(`The card "${title}" is ${h}px high, and its ${shown.length} rows need ${47 + (shown.length - 1) * rowGap + 6}px.`);
  const parts = [box(x, y, w, h, style)];
  if (iconName) parts.push(icon(iconName, x + 11, y + 11, iconSize));
  parts.push(text(textX, y + 28, title, { size: 15, weight: 700, max: room }));
  parts.push(lines(textX, y + 47, shown, { size: rowSize, gap: rowGap, max: room }));
  return parts.join('\n');
}

const markerId = (color) => color.replace('#', '');

function arrow(points, { color = COLOR.line, dash, start = false, end = true, width = 2 }) {
  const d = points.map(([x, y], index) => `${index ? 'L' : 'M'}${x} ${y}`).join(' ');
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}"${dash ? ` stroke-dasharray="${dash}"` : ''}`
    + `${start ? ` marker-start="url(#arrow-${markerId(color)})"` : ''}${end ? ` marker-end="url(#arrow-${markerId(color)})"` : ''}/>`;
}

function badge(n, x, y, color) {
  return `<circle cx="${x}" cy="${y}" r="11" fill="${color}" stroke="#ffffff" stroke-width="2"/>`
    + `<text x="${x}" y="${y + 4.6}" font-family="${FONT}" font-size="13" font-weight="700" fill="#ffffff" text-anchor="middle">${n}</text>`;
}

// One arrowhead per colour: with auto-start-reverse it points away from the line at both ends.
function markers() {
  return Object.values(COLOR).map((color) => `<marker id="arrow-${markerId(color)}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="${color}"/></marker>`).join('');
}

// ---------- the diagram ----------
export function build(data = facts()) {
  const { agent, skills, tools, functions, model, capacity } = data;
  iconCount = 0;
  usedIconNames = new Set();
  overflows = [];
  const out = [];
  const add = (...parts) => out.push(...parts);

  const title = 'AI Capacity Planner: architecture';
  const subtitle = 'In your tenant: a Fabric workspace (the app), a Microsoft Foundry project (the Advisor agent) and the monitoring data it reads. Nothing else to host.';
  add(text(40, 42, title, { size: 26, weight: 700 }), text(40, 68, subtitle, { size: 14, fill: MUTED, max: W - 80 }));

  // The deployment notebook, across the top, with dashed arrows to what it creates.
  add(box(40, 88, 1200, 70, { stroke: COLOR.grey }), icon('notebook', 56, 100, 44));
  add(text(116, 113, 'Deployment notebook', { size: 17, weight: 700 }));
  add(lines(116, 133, ['Deploy_AI_Capacity_Planner, run in Fabric. It creates the Azure resources (the Foundry project, its model, the Azure AI User role),', 'the Skills and the agent, then the Rayfin app, its connector to FUAM and its secrets. The same scripts run from a terminal.'], { size: 13.5, gap: 17, max: 1100 }));
  add(arrow([[630, 158], [630, 188]], { color: COLOR.grey, dash: '6 5' }), arrow([[1115, 158], [1115, 188]], { color: COLOR.grey, dash: '6 5' }), badge(6, 630, 173, COLOR.grey));

  // Left column: the people, Microsoft Entra, and the reader of the accelerator.
  add(card(30, 262, 250, 82, { iconName: 'users', title: 'Capacity admins', rows: ['open the app in Fabric', 'with their own account'] }));
  add(card(30, 360, 250, 112, { iconName: 'entra-app-registrations', iconSize: 36, title: 'Microsoft Entra ID', rows: ['the sign-in of Fabric;', 'reads of FUAM run as', 'the signed-in person'] }));
  add(card(30, 492, 250, 112, { iconName: 'entra-app-registrations', iconSize: 36, title: 'Events reader', body: "Optional: a service principal that can only read the accelerator's database.", box: { stroke: COLOR.grey, dash: '6 5' } }));

  // Centre: the Fabric workspace and the app, and under it what the planner reads.
  add(box(340, 190, 580, 330, { fill: '#eef8f5', stroke: COLOR.green, sw: 2.5, rx: 14 }), icon('fabric', 358, 202, 42));
  add(text(412, 228, 'Microsoft Fabric workspace', { size: 20, weight: 700, fill: COLOR.green, max: 440 }), text(412, 247, 'on an Active capacity', { size: 12.5, fill: MUTED, max: 440 }));
  add(box(362, 262, 536, 184, { stroke: COLOR.green, sw: 2 }), icon('rayfin-app', 376, 272, 34));
  add(text(420, 296, 'AI Capacity Planner app (a Rayfin item)', { size: 17, weight: 700, max: 460 }));
  const tiles = [
    ['Web site', ['Plan, Calibrate and', 'Method tabs; the', 'forecast engine runs', 'in the browser']],
    ['Connectors', ['read FUAM, and the', 'Capacity Metrics', 'model if you add', 'it, as the user']],
    ['Functions', [`${functions.length} functions, run as`, 'the app owner:', 'advisor, Fabric IQ,', 'capacities, events']],
  ];
  tiles.forEach(([name, rows], index) => {
    const x = 372 + index * 176;
    add(box(x, 312, 164, 124, { fill: '#fafafa', stroke: '#d0d0d0', rx: 8 }), text(x + 12, 336, name, { size: 15, weight: 700, max: 140 }), lines(x + 12, 356, rows, { size: 12.5, gap: 17, max: 140 }));
  });
  add(icon('user-data-function', 840, 316, 28));
  add(lines(362, 470, ['Secrets stay in the Rayfin item and', 'are never printed: the Foundry', 'project, agent and events reader.'], { size: 12.5, gap: 17, max: 260 }));

  add(box(340, 566, 580, 140, { fill: '#f3f8fd', stroke: COLOR.blue, dash: '7 5' }));
  add(text(354, 692, 'Your Fabric tenant: everything here is read only', { size: 14, weight: 700, fill: COLOR.blue, max: 540 }));
  add(card(354, 580, 176, 72, { iconName: 'semantic-model', iconSize: 26, title: 'Your models', rows: ['profiled and', 'probed, read-only'], rowSize: 12, rowGap: 16 }));
  add(card(538, 580, 176, 72, { iconName: 'semantic-model', iconSize: 26, title: 'FUAM', rows: ['FUAM_Core_SM,', 'default source'], rowSize: 12, rowGap: 16 }));
  add(card(722, 580, 176, 72, { iconName: 'eventhouse', iconSize: 26, title: 'Accelerator', rows: ['Capacity Events,', 'test query costs'], rowSize: 12, rowGap: 16, box: { dash: '6 5' } }));

  // Right column: the Foundry project.
  add(box(980, 190, 270, 516, { fill: '#f6f1fa', stroke: COLOR.purple, sw: 2.5, rx: 14 }), icon('foundry', 996, 202, 42));
  add(text(1048, 226, 'Microsoft Foundry', { size: 18, weight: 700, fill: COLOR.purple, max: 190 }), text(1048, 245, 'in your Azure subscription', { size: 12.5, fill: MUTED, max: 190 }));
  add(card(996, 262, 238, 86, { iconName: 'foundry-models', title: 'Model deployment', rows: [model, `GlobalStandard, ${capacity}K TPM`] }));
  add(card(996, 364, 238, 170, { iconName: 'foundry-agent-service', title: 'Advisor agent', body: `${agent} on the Microsoft Copilot harness. It has no tools of its own: it asks the browser to run ${tools} function tools, so every figure comes from the forecast engine.`, rowSize: 12, rowGap: 16 }));
  add(card(996, 550, 238, 140, { title: `${skills.length} Skills`, body: `Versioned Skills of the project: ${skills.join(', ')}.`, rowSize: 12, rowGap: 16 }));

  // The flows. Each one starts at the part that does it: the web site meets the people, the connectors read FUAM, the functions read the models, the accelerator and run the agent.
  add(arrow([[280, 300], [362, 300]], { color: COLOR.line }), badge(1, 321, 300, COLOR.line));
  add(arrow([[280, 416], [362, 416]], { color: COLOR.line, start: true }), badge(1, 321, 416, COLOR.line));
  add(arrow([[630, 436], [630, 580]], { color: COLOR.blue, width: 2.5 }), badge(2, 630, 515, COLOR.blue));
  add(arrow([[780, 436], [780, 545], [442, 545], [442, 580]], { color: COLOR.blue, width: 2.5 }), badge(3, 780, 495, COLOR.blue));
  add(arrow([[850, 436], [850, 580]], { color: COLOR.grey, dash: '6 5', width: 2.5 }), badge(5, 850, 515, COLOR.grey));
  add(arrow([[888, 374], [996, 374]], { color: COLOR.purple, start: true, width: 2.5 }), badge(4, 942, 374, COLOR.purple));

  // What each arrow is.
  const legend = [
    [1, COLOR.line, 'People sign in to Fabric with their own Microsoft Entra account.'],
    [2, COLOR.blue, 'The web site reads FUAM through a connector, as the signed-in person.'],
    [3, COLOR.blue, 'The functions read the model a person picks (Fabric IQ), as the app owner.'],
    [4, COLOR.purple, `The functions call the Advisor agent as the app owner (Azure AI User).`],
    [5, COLOR.grey, "The functions read the accelerator's events as a read-only principal."],
    [6, COLOR.grey, 'The notebook creates all of it, and runs again to update it.'],
  ];
  legend.forEach(([n, color, content], index) => {
    const x = index < 3 ? 40 : 660;
    const y = 734 + (index % 3) * 26;
    add(badge(n, x + 11, y, color), text(x + 30, y + 4.6, content, { size: 13.5, max: index < 3 ? 590 : 560 }));
  });
  add(text(40, H - 14, "Icons: Microsoft Fabric and Azure architecture icons (Microsoft Foundry, Microsoft Entra), used under Microsoft's icon terms.", { size: 11.5, fill: MUTED, max: W - 80 }));

  const description = `Capacity admins sign in to Fabric with their own Microsoft Entra account and open the AI Capacity Planner, a Rayfin item in a Fabric workspace (a web site, ${functions.length} functions and connectors). The web site reads FUAM through a connector as the signed-in person. The functions, which run as the app owner, read the semantic models a person picks through Fabric IQ, optionally read the Capacity Events accelerator with a read-only service principal, and call the ${agent} agent in a Microsoft Foundry project, which has a ${model} model deployment and ${skills.length} Skills and asks the browser to run its tools. A deployment notebook creates all of it.`;
  if (overflows.length) throw new Error(`Some texts of the diagram do not fit their box:\n  ${overflows.join('\n  ')}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="architecture-title architecture-description">\n`
    + `<title id="architecture-title">${esc(title)}</title>\n<desc id="architecture-description">${esc(description)}</desc>\n`
    + `<defs>${markers()}</defs>\n<rect width="${W}" height="${H}" fill="#ffffff"/>\n${out.join('\n')}\n</svg>\n`;
}

const USAGE = `Usage: node scripts/build-architecture-diagram.mjs [--check]

Writes docs/img/architecture.svg, the architecture diagram of the README, from agent/agent.json, packages/functions/src/function_app.ts and scripts/lib/model.mjs.

  --check   Write nothing; exit with an error when the committed diagram is not what this script produces (npm run test:deploy runs this check).
  --help    Show this text.`;

function main(argv) {
  for (const arg of argv) if (!['--check', '--help'].includes(arg)) throw new Error(`Unknown option: ${arg}`);
  if (argv.includes('--help')) { console.log(USAGE); return; }
  const svg = build();
  const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, 'utf8').replace(/\r\n/g, '\n') : undefined;
  if (argv.includes('--check')) {
    if (current !== svg) {
      console.error(`${path.relative(root, OUTPUT)} is not what scripts/build-architecture-diagram.mjs produces. Run: node scripts/build-architecture-diagram.mjs`);
      process.exitCode = 1;
    } else console.log(`${path.relative(root, OUTPUT)} is up to date.`);
    return;
  }
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, svg);
  console.log(`Wrote ${path.relative(root, OUTPUT)} (${svg.length} characters).`);
}

if (isMain(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : 'Building the diagram failed.'); process.exitCode = 1; }
}
