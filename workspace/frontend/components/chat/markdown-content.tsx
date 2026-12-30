'use client';

import { memo, type ComponentProps, type ReactNode, useMemo, isValidElement, cloneElement, Fragment } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import type { Root } from 'mdast';
import { toast } from 'sonner';
import { getAgentColor } from '@/lib/helpers';
import { desktopHost } from '@/lib/desktop-host';
import { inAppLinkPath, opensInBrowser } from '@/lib/resource-link';
import { shareOrigin } from '@/lib/share-origin';
import { translateActive } from '@/lib/i18n/active-locale';
import { cn } from '@/lib/utils';
import { normalizeChatMath, chatMathLayout, remarkMathOptions } from './chat-math';
import { MarkdownCodeBlock } from './markdown-code-block';
import { MermaidBlock } from './mermaid-block';
import { getMermaidSource, hasOpenMermaidFence } from './mermaid-utils';
import { MarkdownImage } from './markdown-image';
import { Separator } from '@/components/ui/separator';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

// Stable plugin arrays — avoids re-creating on every render
const remarkPlugins: ComponentProps<typeof ReactMarkdown>['remarkPlugins'] = [
  remarkGfm, [remarkMath, remarkMathOptions], chatMathLayout,
];
const rehypePlugins: ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [
  [rehypeKatex, { trust: false, maxSize: 20, maxExpand: 1000 }],
];

/** Parse the full Markdown first so shortening it never breaks a fence or link. */
function remarkExcerpt({ limit }: { limit: number }) {
  return (tree: Root) => {
    const firstHidden = tree.children.findIndex(node => (node.position?.end.offset ?? 0) > limit);
    if (firstHidden === -1) return;
    const block = tree.children[firstHidden];
    let visible = Math.max(1, firstHidden);
    if (block.type === 'paragraph' && (block.position?.start.offset ?? 0) < limit) {
      const boundary = block.children.findIndex(child => (child.position?.end.offset ?? 0) > limit);
      if (boundary !== -1) {
        const inline = block.children[boundary];
        const start = inline.position?.start.offset ?? limit;
        const children = block.children.slice(0, boundary);
        if (inline.type === 'text' && start < limit) {
          const excerpt = inline.value.slice(0, limit - start).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
          children.push({ type: 'text', value: `${excerpt}…` });
        } else if (inline.type === 'inlineMath' && start < limit) {
          // A formula is kept whole: half of one cannot be typeset.
          children.push(inline);
        }
        if (children.length) {
          block.children = children;
          visible = firstHidden + 1;
        }
      }
    }
    tree.children = [
      ...tree.children.slice(0, visible),
      ...tree.children.slice(visible).filter(node => node.type === 'definition'),
    ];
  };
}

interface MarkdownContentProps {
  content: string;
  agentNames: string[];
  excerptLimit?: number;
  textOnlyImages?: boolean;
  /** agentName → display label; mentions render as @<label> (Slack-style)
   * while the underlying text keeps the ASCII agent name. */
  agentLabels?: Record<string, string>;
  /** Stable human mention handles mapped to display names. */
  humanNames?: Record<string, string>;
  /** The viewer's own mention handle (their email). Mentions of it render
   * with a stronger, Slack-style highlight. */
  selfMention?: string;
  /** Inline code naming one of these files opens it, e.g. `report.md`. */
  fileRefs?: Record<string, () => void>;
}

/** Render human and agent handles in prose, preserving code and links. */
function renderMentions(children: ReactNode, agentNames: string[], agentLabels?: Record<string, string>, humanNames: Record<string, string> = {}, selfMention?: string): ReactNode {
  const self = selfMention && !humanNames[selfMention] ? { [selfMention]: selfMention } : {};
  humanNames = { ...humanNames, ...self };
  const names = [...agentNames, ...Object.keys(humanNames)].sort((a, b) => b.length - a.length);
  if (!children) return children;

  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  escaped.push('[aA][lL][lL]');
  // ASCII-only boundaries, matching the backend's mention parser: CJK text
  // need not put spaces around a mention ("你好@codex请看"), while ASCII
  // letters/digits/`.` before the `@` (emails) or after it (longer handles) block it.
  const mentionRegex = new RegExp(`(?<![A-Za-z0-9_@.+-])(@(?:${escaped.join('|')}))(?![A-Za-z0-9_@+-]|\\.[A-Za-z0-9_])`, 'gu');

  let keyCounter = 0;

  const processNode = (node: ReactNode): ReactNode => {
    if (typeof node === 'string') {
      const parts = node.split(mentionRegex);
      if (parts.length === 1) return node;
      return parts.map((part) => {
        keyCounter++;
        if (part.startsWith('@') && (names.includes(part.slice(1)) || part.toLowerCase() === '@all')) {
          const name = part.slice(1);
          const color = getAgentColor(name, agentNames);
          return (
            <span
              key={`mention-${keyCounter}`}
              title={name}
              data-mention={name}
              data-self-mention={selfMention && name === selfMention ? 'true' : undefined}
              className={cn(
                'font-medium rounded px-0.5',
                selfMention && name === selfMention
                  ? 'bg-warning/20 text-warning'
                  : (humanNames[name] || name.toLowerCase() === 'all') ? 'bg-muted text-foreground' : color.text,
              )}
            >
              @{humanNames[name] || agentLabels?.[name] || name}
            </span>
          );
        }
        return part;
      });
    }
    if (Array.isArray(node)) {
      const parts: ReactNode[] = [];
      for (let i = 0; i < node.length; i++) {
        const child = node[i];
        const next = node[i + 1];
        // GFM parses the email portion of @alice@example.com as an autolink.
        // Rejoin only known mentions; ordinary email links stay untouched.
        if (typeof child === 'string' && child.endsWith('@') && isValidElement<{ href?: string; children?: ReactNode }>(next)) {
          const email = next.props.href?.startsWith('mailto:') ? next.props.href.slice(7) : undefined;
          if (email && humanNames[email] && next.props.children === email && (child + email).match(mentionRegex)?.includes('@' + email)) {
            parts.push(<Fragment key={`node-${++keyCounter}`}>{processNode(child + email)}</Fragment>);
            i++;
            continue;
          }
        }
        // A fragment, not a span: inside a list item the children can be a table's
        // rows and cells, and a span between them breaks the table apart.
        parts.push(<Fragment key={`node-${++keyCounter}`}>{processNode(child)}</Fragment>);
      }
      return parts;
    }
    if (isValidElement<{ children?: ReactNode; className?: string; node?: { tagName?: string } }>(node)) {
      if (['code', 'pre', 'a'].includes(node.props.node?.tagName || String(node.type))) return node;
      // Keep KaTeX layout, MathML and the original TeX annotation intact.
      if (/(?:^|\s)katex(?:-display|-error)?(?:\s|$)/.test(node.props.className ?? '')) return node;
      return cloneElement(node, {}, processNode(node.props.children));
    }
    return node;
  };

  return processNode(children);
}

export const MarkdownContent = memo(function MarkdownContent({ content, agentNames, agentLabels, humanNames, selfMention, excerptLimit, textOnlyImages, fileRefs }: MarkdownContentProps) {
  const hasStreamingMermaidFence = hasOpenMermaidFence(content);
  // Finding the math needs a parse of its own; do it once per message text.
  const markdown = useMemo(() => normalizeChatMath(content), [content]);

  const components: Components = useMemo(() => ({
    // Block elements
    h1: ({ children }) => (
      <h1 className="text-lg font-bold mt-4 mb-2 first:mt-0">{renderMentions(children, agentNames, agentLabels, humanNames, selfMention)}</h1>
    ),
    h2: ({ children }) => (
      <h2 className="text-base font-bold mt-3 mb-1.5 first:mt-0">{renderMentions(children, agentNames, agentLabels, humanNames, selfMention)}</h2>
    ),
    h3: ({ children }) => (
      <h3 className="font-semibold text-sm mt-3 mb-1 first:mt-0">{renderMentions(children, agentNames, agentLabels, humanNames, selfMention)}</h3>
    ),
    p: ({ children }) => (
      <p className="leading-relaxed mb-2 last:mb-0">{renderMentions(children, agentNames, agentLabels, humanNames, selfMention)}</p>
    ),
    blockquote: ({ children }) => (
      <blockquote className="border-l-2 border-border pl-3 my-2 text-muted-foreground italic">
        {children}
      </blockquote>
    ),
    hr: () => <Separator className="my-3" />,

    // Lists
    ul: ({ children }) => (
      <ul className="my-2 ml-4 flex flex-col gap-0.5 list-disc">{children}</ul>
    ),
    ol: ({ children }) => (
      <ol className="my-2 ml-4 flex flex-col gap-0.5 list-decimal">{children}</ol>
    ),
    li: ({ children }) => (
      <li className="leading-relaxed">{renderMentions(children, agentNames, agentLabels, humanNames, selfMention)}</li>
    ),

    // Tables
    table: ({ children }) => (
      <div className="my-3 overflow-hidden rounded-md border border-border">
        <Table>{children}</Table>
      </div>
    ),
    thead: ({ children }) => <TableHeader className="bg-muted">{children}</TableHeader>,
    tbody: ({ children }) => <TableBody>{children}</TableBody>,
    tr: ({ children }) => <TableRow className="hover:bg-transparent">{children}</TableRow>,
    // Prose cells wrap; the component's nowrap is for data grids.
    th: ({ children }) => (
      <TableHead className="h-auto px-3 py-1.5 text-xs font-semibold whitespace-normal text-muted-foreground">
        {children}
      </TableHead>
    ),
    td: ({ children }) => (
      <TableCell className="px-3 py-1.5 whitespace-normal">{renderMentions(children, agentNames, agentLabels, humanNames, selfMention)}</TableCell>
    ),

    // Code
    code: ({ className, children, ...props }) => {
      // Fenced blocks render through `pre` below; this branch only keeps the
      // language class on the element it reads.
      if (className?.startsWith('language-')) {
        return (
          <code className={cn('text-sm', className)} {...props}>
            {children}
          </code>
        );
      }
      const text = typeof children === 'string' ? children : Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : null;
      // Exact match only: a fenced block's text ends in a newline, so it never turns into a link.
      const open = text && fileRefs ? fileRefs[text] : undefined;
      if (open) {
        return (
          <button type="button" onClick={open} data-file-ref={text!}
            className="inline rounded bg-muted px-1.5 py-0.5 font-mono text-sm text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none">
            {children}
          </button>
        );
      }
      return (
        <code className="text-sm px-1.5 py-0.5 rounded bg-muted font-mono">
          {children}
        </code>
      );
    },
    pre: ({ children }) => {
      const mermaidSource = getMermaidSource(children);
      if (mermaidSource !== null) {
        return (
          <MermaidBlock
            chart={mermaidSource}
            deferErrors={hasStreamingMermaidFence}
          />
        );
      }
      return <MarkdownCodeBlock>{children}</MarkdownCodeBlock>;
    },

    // Links
    a: ({ href, children }) => {
      // The desktop app serves the workspace itself, so a workspace link sent
      // to a new window went nowhere; it opens in place through the app's
      // router instead. The web keeps opening links in a new tab.
      const desktop = !!desktopHost();
      const appPath = desktop ? inAppLinkPath(href, shareOrigin()) : null;
      const refused = desktop && !appPath && !!href && !href.startsWith('#') && !opensInBrowser(href);
      return (
        <a
          href={appPath ?? href}
          target={appPath ? undefined : '_blank'}
          rel="noopener noreferrer"
          onClick={refused ? (event) => { event.preventDefault(); toast.error(translateActive('chat.linkUnsupported', { link: href })); } : undefined}
          className="text-primary underline underline-offset-2 hover:text-primary/80"
        >
          {children}
        </a>
      );
    },

    // Inline
    img: ({ src, alt, title }) => (
      textOnlyImages ? (alt || null) : <MarkdownImage src={src} alt={alt} title={title} className="max-w-full h-auto rounded-md" />
    ),
    strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
    del: ({ children }) => <del className="text-muted-foreground">{children}</del>,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [agentNames, agentLabels, hasStreamingMermaidFence, humanNames, selfMention, textOnlyImages, fileRefs]);

  return (
    <div className="markdown-content [&_.katex-display]:overflow-x-auto [&_.katex-display]:py-1 [&_.katex-display>.katex]:min-w-max">
      <ReactMarkdown
        remarkPlugins={excerptLimit ? [...(remarkPlugins ?? []), [remarkExcerpt, { limit: excerptLimit }]] : remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}, arePropsEqual);

// Compare props by VALUE, not identity. The `agentNames` array is rebuilt on
// every discovery poll (every ~5s while an agent is active) even when the set
// of names is unchanged; the default shallow memo would then re-render and make
// ReactMarkdown re-parse and re-highlight every code block,
// which reads as a flash. Skipping the re-render when content and names are
// value-equal keeps rendered messages static between polls.
function arePropsEqual(prev: MarkdownContentProps, next: MarkdownContentProps): boolean {
  return (
    prev.content === next.content &&
    prev.excerptLimit === next.excerptLimit &&
    prev.textOnlyImages === next.textOnlyImages &&
    prev.agentNames.length === next.agentNames.length &&
    prev.agentNames.every((name, i) => name === next.agentNames[i]) &&
    prev.agentNames.every((name) => prev.agentLabels?.[name] === next.agentLabels?.[name]) &&
    JSON.stringify(prev.humanNames || {}) === JSON.stringify(next.humanNames || {}) &&
    prev.selfMention === next.selfMention &&
    // Callbacks are recreated with the file list; compare the names they link.
    Object.keys(prev.fileRefs || {}).join('\n') === Object.keys(next.fileRefs || {}).join('\n')
  );
}
