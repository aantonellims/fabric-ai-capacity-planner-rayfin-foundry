import { describe, expect, it } from 'vitest';

import { scaled } from '@/test/timing';

import { MAX_MARKDOWN_CHARS, parseMarkdown, safeHref, type Block, type Inline } from './markdown';

const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(nodes: Inline[]): string {
  return nodes
    .map((node) => {
      switch (node.t) {
        case 'text':
          return esc(node.v);
        case 'code':
          return `<code>${esc(node.v)}</code>`;
        case 'strong':
          return `<b>${inline(node.c)}</b>`;
        case 'em':
          return `<i>${inline(node.c)}</i>`;
        case 'del':
          return `<s>${inline(node.c)}</s>`;
        case 'link':
          return `<a ${esc(node.href)}>${inline(node.c)}</a>`;
        case 'br':
          return '<br>';
      }
    })
    .join('');
}

function blocks(list: Block[]): string {
  return list
    .map((block) => {
      switch (block.t) {
        case 'p':
          return `<p>${inline(block.c)}</p>`;
        case 'h':
          return `<h${block.level}>${inline(block.c)}</h${block.level}>`;
        case 'code':
          return `<pre${block.lang ? ` ${block.lang}` : ''}>${esc(block.v)}</pre>`;
        case 'list':
          return `<${block.ordered ? `ol${block.start === 1 ? '' : ` ${block.start}`}` : 'ul'}>${block.items
            .map((item) => `<li>${blocks(item.c)}</li>`)
            .join('')}</${block.ordered ? 'ol' : 'ul'}>`;
        case 'quote':
          return `<q>${blocks(block.c)}</q>`;
        case 'hr':
          return '<hr>';
        case 'table':
          return `<table ${block.align.map((a) => a ?? '-').join(',')}>${[block.head, ...block.rows]
            .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`)
            .join('')}</table>`;
      }
    })
    .join('');
}

const html = (source: string) => blocks(parseMarkdown(source));

describe('paragraphs and breaks', () => {
  it('splits paragraphs on blank lines and keeps single line breaks', () => {
    expect(html('One\ntwo\n\nThree')).toBe('<p>One<br>two</p><p>Three</p>');
    expect(html('One  \r\ntwo')).toBe('<p>One<br>two</p>');
    expect(html('')).toBe('');
    expect(html('   \n\n  ')).toBe('');
  });
});

describe('headings', () => {
  it('reads levels one to six and drops closing hashes', () => {
    expect(html('# A\n## B ##\n###### F')).toBe('<h1>A</h1><h2>B</h2><h6>F</h6>');
  });

  it('needs a space after the hashes and stops at seven', () => {
    expect(html('#hashtag')).toBe('<p>#hashtag</p>');
    expect(html('####### seven')).toBe('<p>####### seven</p>');
  });
});

describe('inline formatting', () => {
  it('reads bold, italics, both together and strikethrough', () => {
    expect(html('**bold** and *it* and ***both*** and ~~gone~~')).toBe(
      '<p><b>bold</b> and <i>it</i> and <i><b>both</b></i> and <s>gone</s></p>'
    );
    expect(html('__bold__ and _it_')).toBe('<p><b>bold</b> and <i>it</i></p>');
    expect(html('**bold *nested* more**')).toBe('<p><b>bold <i>nested</i> more</b></p>');
    expect(html('*it **bold** more*')).toBe('<p><i>it <b>bold</b> more</i></p>');
  });

  it('does not treat names with underscores or spaced asterisks as emphasis', () => {
    expect(html('Use snake_case_names and 2 * 3 * 4.')).toBe('<p>Use snake_case_names and 2 * 3 * 4.</p>');
    expect(html('a * b')).toBe('<p>a * b</p>');
    expect(html('unclosed **bold and *it')).toBe('<p>unclosed **bold and *it</p>');
    expect(html('x ****')).toBe('<p>x ****</p>');
  });

  it('honours escapes', () => {
    expect(html('\\*not italic\\* and 1\\. not a list')).toBe('<p>*not italic* and 1. not a list</p>');
    expect(html('back\\\nslash')).toBe('<p>back<br>slash</p>');
    expect(html('a \\ b')).toBe('<p>a \\ b</p>');
  });

  it('reads inline code first and shows its content as it is', () => {
    expect(html('Use `SUM(**x**)` or ``a ` b``.')).toBe('<p>Use <code>SUM(**x**)</code> or <code>a ` b</code>.</p>');
    expect(html('`<b>x</b>`')).toBe('<p><code>&lt;b&gt;x&lt;/b&gt;</code></p>');
    expect(html('stray ` tick')).toBe('<p>stray ` tick</p>');
    expect(html('` padded `')).toBe('<p><code>padded</code></p>');
  });
});

describe('links', () => {
  it('links http and https addresses', () => {
    expect(html('[Docs](https://learn.microsoft.com/fabric) and [plain](http://example.com)')).toBe(
      '<p><a https://learn.microsoft.com/fabric>Docs</a> and <a http://example.com/>plain</a></p>'
    );
    expect(html('[t](https://example.com/a_(b) "A title")')).toBe('<p><a https://example.com/a_(b)>t</a></p>');
    expect(html('[**bold** link](https://example.com)')).toBe('<p><a https://example.com/><b>bold</b> link</a></p>');
  });

  it('shows only the text of links that are not http or https', () => {
    for (const url of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:x',
      'file:///etc/passwd',
      'mailto:a@b.c',
      '//evil.example/x',
      '/relative/path',
      'java\tscript:alert(1)',
      '<https://exa mple.com>',
    ]) {
      expect(html(`[click me](${url})`), url).not.toContain('<a ');
    }
    expect(html('[click me](javascript:alert(1))')).toBe('<p>click me</p>');
  });

  it('turns images into their description, or a link to the picture', () => {
    expect(html('![chart](https://example.com/c.png)')).toBe('<p><a https://example.com/c.png>chart</a></p>');
    expect(html('![chart](javascript:alert(1))')).toBe('<p>chart</p>');
    expect(html('![chart]()')).toBe('<p>chart</p>');
  });

  it('links bare addresses without their trailing punctuation', () => {
    expect(html('See https://learn.microsoft.com/fabric.')).toBe('<p>See <a https://learn.microsoft.com/fabric>https://learn.microsoft.com/fabric</a>.</p>');
    expect(html('(https://example.com/a_(b))')).toBe('<p>(<a https://example.com/a_(b)>https://example.com/a_(b)</a>)</p>');
    expect(html('<https://example.com/x>')).toBe('<p><a https://example.com/x>https://example.com/x</a></p>');
    expect(html('**https://example.com**')).toBe('<p><b><a https://example.com/>https://example.com</a></b></p>');
    expect(html('xhttps://example.com')).toBe('<p>xhttps://example.com</p>');
    expect(html('ftp://example.com and www.example.com')).toBe('<p>ftp://example.com and www.example.com</p>');
  });

  it('keeps brackets that are not links as text', () => {
    expect(html('[just brackets] and [a](b')).toBe('<p>[just brackets] and [a](b</p>');
  });

  it('checks the address itself', () => {
    expect(safeHref('https://Example.com/a b')).toBeNull();
    expect(safeHref('https://example.com')).toBe('https://example.com/');
    expect(safeHref('http://')).toBeNull();
    expect(safeHref(`https://example.com/${'a'.repeat(2_100)}`)).toBeNull();
    expect(safeHref('')).toBeNull();
  });
});

describe('text that looks like markup', () => {
  it('keeps HTML as text', () => {
    expect(html('<script>alert(1)</script>')).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    expect(html('<img src=x onerror=alert(1)>')).toBe('<p>&lt;img src=x onerror=alert(1)&gt;</p>');
    expect(html('<a href="javascript:alert(1)">x</a>')).toBe('<p>&lt;a href=&quot;javascript:alert(1)&quot;&gt;x&lt;/a&gt;</p>');
    expect(html('<!-- c --> <iframe src="https://x.y"></iframe>')).toContain('&lt;iframe');
    expect(html('&lt;script&gt; &amp; &#60;')).toBe('<p>&amp;lt;script&amp;gt; &amp;amp; &amp;#60;</p>');
  });

  it('does not let HTML hide in a link text, a heading or a table', () => {
    expect(html('[<img src=x onerror=1>](https://example.com)')).toBe(
      '<p><a https://example.com/>&lt;img src=x onerror=1&gt;</a></p>'
    );
    expect(html('# <script>x</script>')).toBe('<h1>&lt;script&gt;x&lt;/script&gt;</h1>');
    expect(html('| <b> |\n| --- |\n| <i> |')).toBe('<table -><tr><td>&lt;b&gt;</td></tr><tr><td>&lt;i&gt;</td></tr></table>');
  });
});

describe('code blocks', () => {
  it('keeps the content verbatim and reads the language', () => {
    expect(html('```dax\nEVALUATE\n# not a heading\n- not a list\n**no**\n```\nAfter')).toBe(
      '<pre dax>EVALUATE\n# not a heading\n- not a list\n**no**</pre><p>After</p>'
    );
    expect(html('~~~\n<b>x</b>\n~~~')).toBe('<pre>&lt;b&gt;x&lt;/b&gt;</pre>');
  });

  it('runs an unclosed block to the end and needs a matching fence to close', () => {
    expect(html('```\nline 1\nline 2')).toBe('<pre>line 1\nline 2</pre>');
    expect(html('````\n```\ninner\n```\n````')).toBe('<pre>```\ninner\n```</pre>');
  });

  it('is not triggered by backticks in a sentence', () => {
    expect(html('Use ```code``` inline')).toBe('<p>Use <code>code</code> inline</p>');
  });
});

describe('lists', () => {
  it('reads bullets with any marker and numbered lists with their first number', () => {
    expect(html('- a\n- b\n\ntext\n\n* c\n+ d')).toBe('<ul><li><p>a</p></li><li><p>b</p></li></ul><p>text</p><ul><li><p>c</p></li><li><p>d</p></li></ul>');
    expect(html('3. c\n4. d')).toBe('<ol 3><li><p>c</p></li><li><p>d</p></li></ol>');
    expect(html('1) a\n2) b')).toBe('<ol><li><p>a</p></li><li><p>b</p></li></ol>');
  });

  it('nests lists by indentation', () => {
    expect(html('- a\n  - a1\n  - a2\n    1. deep\n- b')).toBe(
      '<ul><li><p>a</p><ul><li><p>a1</p></li><li><p>a2</p><ol><li><p>deep</p></li></ol></li></ul></li><li><p>b</p></li></ul>'
    );
    expect(html('1. one\n  - sub\n2. two')).toBe('<ol><li><p>one</p><ul><li><p>sub</p></li></ul></li><li><p>two</p></li></ol>');
  });

  it('keeps blank lines between items inside one list and wraps long items', () => {
    expect(html('- a\n\n- b\n\n\n- c')).toBe('<ul><li><p>a</p></li><li><p>b</p></li><li><p>c</p></li></ul>');
    expect(html('- first line\nwrapped\n- second')).toBe('<ul><li><p>first line<br>wrapped</p></li><li><p>second</p></li></ul>');
  });

  it('puts formatting, code and paragraphs inside items', () => {
    expect(html('- **bold**: text\n  ```\n  code\n  ```\n- [x](https://a.b)')).toBe(
      '<ul><li><p><b>bold</b>: text</p><pre>code</pre></li><li><p><a https://a.b/>x</a></p></li></ul>'
    );
  });

  it('does not take a decimal number or a dash without text for a list', () => {
    expect(html('1.5 million')).toBe('<p>1.5 million</p>');
    expect(html('-5 degrees')).toBe('<p>-5 degrees</p>');
  });

  it('interrupts a paragraph', () => {
    expect(html('Intro:\n- a\n- b')).toBe('<p>Intro:</p><ul><li><p>a</p></li><li><p>b</p></li></ul>');
  });
});

describe('quotes and rules', () => {
  it('reads block quotes with content and nesting', () => {
    expect(html('> quoted **text**\n> more\n\nafter')).toBe('<q><p>quoted <b>text</b><br>more</p></q><p>after</p>');
    expect(html('> a\n>> b')).toBe('<q><p>a</p><q><p>b</p></q></q>');
  });

  it('reads rules', () => {
    expect(html('a\n\n---\n\nb\n***\n___')).toBe('<p>a</p><hr><p>b</p><hr><hr>');
  });
});

describe('tables', () => {
  it('reads a table with alignment', () => {
    expect(html('| SKU | Peak | Verdict |\n| :--- | ---: | :---: |\n| F64 | 78% | ok |\n| F128 | 41% | **ok** |')).toBe(
      '<table left,right,center><tr><td>SKU</td><td>Peak</td><td>Verdict</td></tr><tr><td>F64</td><td>78%</td><td>ok</td></tr><tr><td>F128</td><td>41%</td><td><b>ok</b></td></tr></table>'
    );
  });

  it('works without outer pipes, with escaped pipes, and with missing or extra cells', () => {
    expect(html('a | b\n--- | ---\n1 \\| 2 | 3\nonly | \nx | y | extra')).toBe(
      '<table -,-><tr><td>a</td><td>b</td></tr><tr><td>1 | 2</td><td>3</td></tr><tr><td>only</td><td></td></tr><tr><td>x</td><td>y</td></tr></table>'
    );
  });

  it('needs a matching delimiter row', () => {
    expect(html('a | b\n--- | --- | ---')).toBe('<p>a | b<br>--- | --- | ---</p>');
    expect(html('a | b\nplain text')).toBe('<p>a | b<br>plain text</p>');
  });

  it('can follow a paragraph without a blank line, and ends at one', () => {
    expect(html('Results:\n| a |\n| - |\n| 1 |\n\nAfter')).toBe('<p>Results:</p><table -><tr><td>a</td></tr><tr><td>1</td></tr></table><p>After</p>');
  });

  it('limits rows and columns', () => {
    const rows = Array.from({ length: 300 }, (_, i) => `| ${i} |`).join('\n');
    const table = parseMarkdown(`| n |\n| - |\n${rows}`)[0];
    expect(table.t === 'table' && table.rows.length).toBe(200);

    const wide = parseMarkdown(`${Array.from({ length: 30 }, (_, i) => `c${i}`).join('|')}\n${Array(30).fill('-').join('|')}\n${Array(30).fill('x').join('|')}`)[0];
    expect(wide.t === 'table' && wide.head.length).toBe(12);
  });
});

describe('hostile and huge input', () => {
  const timed = (source: string) => {
    const started = performance.now();
    const result = parseMarkdown(source);
    return { ms: performance.now() - started, result };
  };

  it('stays fast on input made to make emphasis, links and nesting expensive', () => {
    const inputs = [
      '*'.repeat(24_000),
      '_'.repeat(24_000),
      '**a '.repeat(6_000),
      '*a '.repeat(8_000),
      '[['.repeat(10_000),
      '[a](b '.repeat(4_000),
      '`'.repeat(24_000),
      '`a '.repeat(8_000),
      '> '.repeat(5_000),
      '- '.repeat(5_000) + 'x',
      '  - a\n'.repeat(3_000),
      '| a '.repeat(5_000),
      '<'.repeat(24_000),
      'http://'.repeat(3_000),
      '~~a '.repeat(6_000),
    ];
    for (const input of inputs) {
      const { ms } = timed(input);
      expect(ms, input.slice(0, 12)).toBeLessThan(scaled(1_500));
    }
  });

  it('cuts very long answers', () => {
    const { result } = timed('word '.repeat(MAX_MARKDOWN_CHARS));
    const text = JSON.stringify(result);
    expect(text.length).toBeLessThan(MAX_MARKDOWN_CHARS * 2);
    expect(text).toContain('…');
  });

  it('keeps nesting bounded', () => {
    const deep = parseMarkdown(`${'> '.repeat(40)}deep`);
    let depth = 0;
    let block: Block | undefined = deep[0];
    while (block && block.t === 'quote') {
      depth += 1;
      block = block.c[0];
    }
    expect(depth).toBeLessThanOrEqual(7);
  });
});
