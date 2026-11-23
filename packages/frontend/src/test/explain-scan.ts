/**
 * Finds the figures on screen that explain nothing about themselves. A number counts as explained when it sits
 * inside a figure that explains itself (`Explain`), in the same sentence, cell or card header as an “i”
 * (`InfoTip`), or inside an element that says it explains the figures it holds (`data-explains`: the “i” that
 * explains them is in it, or beside it).
 *
 * What is not a figure: a name that holds a digit (a capacity size such as F64, a capacity or a region, the id of a
 * question such as q3), the name of a percentile (P95) or of an evidence level (L1), the number of a step, and the text of a button, which is a
 * command and not a reading.
 */
const NUMBER = /\d/;
const BLOCK = 'p, li, dd, dt, td, th, label, legend, summary, h1, h2, h3, h4';
const SKIPPED = 'script, style, svg, option, textarea, pre, code, button:not([data-explained])';
const NAMES = /\b[Ss]tep \d+\b|\bF\d+(?: \(P\d\))?\b|\bP\d{2}\b|\bL[0-3]\b|\bq\d{1,2}\b|capacity\d+|\b(?:West|East|North|South|Central) (?:US|Europe|Asia)(?: \d)?\b/g;

export interface Unexplained {
  text: string;
  /** The element that holds it, as a short path, to find it on the page. */
  where: string;
}

const pathOf = (element: Element): string => {
  const parts: string[] = [];
  for (let node: Element | null = element; node && parts.length < 4 && node !== document.body; node = node.parentElement) {
    const label = node.getAttribute('aria-label') ?? node.getAttribute('id') ?? node.getAttribute('data-explained');
    parts.unshift(`${node.tagName.toLowerCase()}${label ? `[${label.slice(0, 30)}]` : ''}`);
  }
  return parts.join(' > ');
};

export function unexplainedFigures(root: HTMLElement): Unexplained[] {
  const found: Unexplained[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? '').trim();
    const parent = node.parentElement;
    if (!parent || !NUMBER.test(text.replace(NAMES, '')) || parent.closest(SKIPPED)) continue;
    // Hidden from everyone (an icon's label, a template) or only decoration.
    if (parent.closest('[hidden], [aria-hidden="true"], .sr-only')) continue;
    if (parent.closest('[data-explained], [data-explains]')) continue;
    const block = parent.closest(BLOCK) ?? parent;
    if (block.querySelector('[data-explained="icon"]')) continue;
    // A card whose header has an “i” explains the figures of its description.
    if (parent.closest('header')?.querySelector('[data-explained="icon"]')) continue;
    found.push({ text, where: pathOf(block) });
  }
  return found;
}
