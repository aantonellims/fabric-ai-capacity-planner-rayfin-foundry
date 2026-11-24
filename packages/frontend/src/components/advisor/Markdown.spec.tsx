import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { scaled } from '@/test/timing';

import { Markdown } from './Markdown';

const FORBIDDEN = 'script, iframe, img, object, embed, form, input, textarea, select, button, style, link, meta, svg, math, base, video, audio';

function renderMarkdown(text: string) {
  return render(<Markdown text={text} />);
}

describe('Markdown', () => {
  it('renders paragraphs, emphasis and code', () => {
    const { container } = renderMarkdown('First **bold**, *italic*, ~~gone~~ and `code`.\n\nSecond paragraph.');
    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(container.querySelector('strong')).toHaveTextContent('bold');
    expect(container.querySelector('em')).toHaveTextContent('italic');
    expect(container.querySelector('del')).toHaveTextContent('gone');
    expect(container.querySelector('code')).toHaveTextContent('code');
  });

  it('renders headings below the panel title', () => {
    renderMarkdown('# One\n## Two\n### Three\n#### Four');
    expect(screen.getAllByRole('heading').map((h) => h.tagName)).toEqual(['H3', 'H3', 'H3', 'H4']);
  });

  it('renders bullet, numbered and nested lists with their semantics', () => {
    renderMarkdown('- a\n- b\n  - b1\n\n3. c\n4. d');
    const lists = screen.getAllByRole('list');
    expect(lists.map((l) => l.tagName)).toEqual(['UL', 'UL', 'OL']);
    expect(within(lists[0]).getAllByRole('listitem')).toHaveLength(3);
    expect(lists[2]).toHaveAttribute('start', '3');
    expect(screen.getByText('b1')).toBeInTheDocument();
  });

  it('renders a table with headers, cells and alignment', () => {
    renderMarkdown('| SKU | Peak |\n| :-- | --: |\n| F64 | 78% |\n| F128 | 41% |');
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['SKU', 'Peak']);
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(screen.getByText('78%')).toHaveClass('text-right');
    expect(screen.getByText('F64')).toHaveClass('text-left');
  });

  it('shows a fenced block verbatim in a keyboard reachable box', () => {
    const { container } = renderMarkdown('```dax\nEVALUATE <b>x</b>\n# not a heading\n```');
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toBe('EVALUATE <b>x</b>\n# not a heading');
    expect(pre).toHaveAttribute('tabindex', '0');
    expect(container.querySelector('b')).toBeNull();
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('renders quotes and rules', () => {
    const { container } = renderMarkdown('> quoted\n\n---\n\nafter');
    expect(container.querySelector('blockquote')).toHaveTextContent('quoted');
    expect(container.querySelector('hr')).not.toBeNull();
  });

  describe('links', () => {
    it('opens http and https links safely in a new tab', () => {
      renderMarkdown('[Docs](https://learn.microsoft.com/fabric) and https://example.com/a.');
      const links = screen.getAllByRole('link');
      expect(links.map((l) => l.getAttribute('href'))).toEqual(['https://learn.microsoft.com/fabric', 'https://example.com/a']);
      for (const link of links) {
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noreferrer noopener');
      }
    });

    it('does not make links out of anything else', () => {
      const { container } = renderMarkdown(
        [
          '[a](javascript:alert(1))',
          '[b](JaVaScRiPt:alert(1))',
          '[c](data:text/html,<script>alert(1)</script>)',
          '[d](vbscript:x)',
          '[e](file:///etc/passwd)',
          '[f](//evil.example)',
          '[g](/relative)',
          '<a href="javascript:alert(1)">h</a>',
        ].join('\n\n')
      );
      expect(container.querySelectorAll('a')).toHaveLength(0);
      expect(container.textContent).toContain('a');
      expect(container.querySelector('[href]')).toBeNull();
    });
  });

  describe('text that looks like markup', () => {
    const attacks = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '<iframe src="https://evil.example"></iframe>',
      '<svg onload=alert(1)></svg>',
      '<a href="javascript:alert(1)" onclick="alert(2)">x</a>',
      '<style>body{display:none}</style>',
      '<form action="https://evil.example"><input name=x></form>',
      '<math><mi xlink:href="javascript:alert(1)">x</mi></math>',
      '<!-- comment --><b onmouseover=alert(1)>bold?</b>',
      '[<img src=x onerror=alert(1)>](https://example.com)',
      '# <script>alert(1)</script>',
      '| <img src=x onerror=alert(1)> |\n| --- |\n| <script>alert(2)</script> |',
      '- <script>alert(1)</script>\n  - <img src=x onerror=alert(2)>',
      '> <iframe src=x></iframe>',
      '**<script>alert(1)</script>**',
      '`<script>alert(1)</script>`',
      '&lt;script&gt;alert(1)&lt;/script&gt;',
      '\\<script>alert(1)\\</script>',
      '![x](https://evil.example/pixel.gif)',
      '![x](javascript:alert(1))',
    ];

    it.each(attacks)('renders %j as text only', (attack) => {
      const { container } = renderMarkdown(attack);
      expect(container.querySelectorAll(FORBIDDEN)).toHaveLength(0);
      expect(container.querySelectorAll('[onclick], [onerror], [onload], [onmouseover], [style], [srcdoc], [src]')).toHaveLength(0);
      for (const link of container.querySelectorAll('a')) {
        expect(link.getAttribute('href')).toMatch(/^https?:\/\//);
        expect(link).toHaveAttribute('rel', 'noreferrer noopener');
      }
    });

    it('shows the markup characters the model wrote', () => {
      renderMarkdown('<script>alert(1)</script>');
      expect(screen.getByText('<script>alert(1)</script>')).toBeInTheDocument();
      expect(document.querySelectorAll('script[src], script:not([type])').length).toBe(0);
    });

    it('does not decode entities into markup', () => {
      const { container } = renderMarkdown('&lt;b&gt;not bold&lt;/b&gt;');
      expect(container.querySelector('b')).toBeNull();
      expect(container.textContent).toBe('&lt;b&gt;not bold&lt;/b&gt;');
    });
  });

  it('copes with hostile input without freezing or throwing', () => {
    const started = performance.now();
    const { container } = renderMarkdown(`${'*'.repeat(5_000)}\n\n${'[['.repeat(2_000)}\n\n${'> '.repeat(500)}x\n\n${'`'.repeat(3_000)}`);
    expect(container.textContent?.length).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(scaled(3_000));
  });

  it('keeps long unbroken text inside its box', () => {
    const { container } = renderMarkdown('x'.repeat(500));
    expect(container.firstElementChild?.className).toContain('[overflow-wrap:anywhere]');
  });
});
