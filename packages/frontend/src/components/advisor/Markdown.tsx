import { Fragment, useMemo, type ReactNode } from 'react';

import { parseMarkdown, type Align, type Block, type Inline } from '@/lib/advisor/markdown';
import { cn } from '@/lib/utils';

function Inlines({ nodes }: { nodes: Inline[] }): ReactNode {
  return nodes.map((node, index) => {
    switch (node.t) {
      case 'text':
        return <Fragment key={index}>{node.v}</Fragment>;
      case 'code':
        return (
          <code key={index} className="rounded-sm bg-muted px-100 font-monospace text-200">
            {node.v}
          </code>
        );
      case 'strong':
        return (
          <strong key={index} className="font-semibold">
            <Inlines nodes={node.c} />
          </strong>
        );
      case 'em':
        return (
          <em key={index}>
            <Inlines nodes={node.c} />
          </em>
        );
      case 'del':
        return (
          <del key={index}>
            <Inlines nodes={node.c} />
          </del>
        );
      case 'link':
        return (
          <a
            key={index}
            href={node.href}
            target="_blank"
            rel="noreferrer noopener"
            className="text-primary underline underline-offset-2 hover:no-underline dark:text-brand-foreground"
          >
            <Inlines nodes={node.c} />
          </a>
        );
      case 'br':
        return <br key={index} />;
    }
  });
}

const ALIGN: Record<Exclude<Align, null>, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

function Blocks({ blocks }: { blocks: Block[] }): ReactNode {
  return blocks.map((block, index) => {
    switch (block.t) {
      case 'p':
        return (
          <p key={index}>
            <Inlines nodes={block.c} />
          </p>
        );
      case 'h':
        return block.level <= 3 ? (
          <h3 key={index} className="font-heading text-400 leading-400 font-semibold">
            <Inlines nodes={block.c} />
          </h3>
        ) : (
          <h4 key={index} className="font-heading text-300 leading-300 font-semibold">
            <Inlines nodes={block.c} />
          </h4>
        );
      case 'code':
        return (
          <pre
            key={index}
            // Scrollable code has to be reachable with the keyboard.
            tabIndex={0}
            className="overflow-x-auto rounded-lg border border-border bg-muted p-300 font-monospace text-200 leading-300"
          >
            <code>{block.v}</code>
          </pre>
        );
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul';
        return (
          <Tag
            key={index}
            {...(block.ordered ? { start: block.start } : {})}
            className={cn('flex flex-col gap-100 pl-500', block.ordered ? 'list-decimal' : 'list-disc')}
          >
            {block.items.map((item, itemIndex) => {
              const [first, ...rest] = item.c;
              return (
                <li key={itemIndex} className="pl-100">
                  {first?.t === 'p' ? <Inlines nodes={first.c} /> : first ? <Blocks blocks={[first]} /> : null}
                  {rest.length > 0 ? (
                    <div className="mt-100 flex flex-col gap-100">
                      <Blocks blocks={rest} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </Tag>
        );
      }
      case 'quote':
        return (
          <blockquote key={index} className="flex flex-col gap-100 border-l-2 border-border pl-300 text-muted-foreground">
            <Blocks blocks={block.c} />
          </blockquote>
        );
      case 'hr':
        return <hr key={index} className="border-border" />;
      case 'table':
        return (
          <div key={index} className="overflow-x-auto" tabIndex={0}>
            <table className="w-full min-w-max border-collapse text-200 leading-300">
              <thead>
                <tr>
                  {block.head.map((cell, column) => (
                    <th
                      key={column}
                      scope="col"
                      className={cn(
                        'border-b border-border px-200 py-100 font-semibold',
                        ALIGN[block.align[column] ?? 'left']
                      )}
                    >
                      <Inlines nodes={cell} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, column) => (
                      <td
                        key={column}
                        className={cn(
                          'border-b border-border px-200 py-100 align-top',
                          ALIGN[block.align[column] ?? 'left']
                        )}
                      >
                        <Inlines nodes={cell} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

/** The advisor's answer as formatted text. Everything is rendered as React elements, never as HTML. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className={cn('flex min-w-0 flex-col gap-200 text-300 leading-400 [overflow-wrap:anywhere]', className)}>
      <Blocks blocks={blocks} />
    </div>
  );
}
