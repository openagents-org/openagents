import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi } from 'vitest';
vi.mock('./mermaid-block', () => ({ MermaidBlock: () => null }));
import { MarkdownContent } from './markdown-content';

function render(content: string) {
  return renderToStaticMarkup(
    createElement(MarkdownContent, {
      content,
      agentNames: ['research', 'research-agent'],
      agentLabels: { 'research-agent': 'Research agent' },
      humanNames: { 'alice@example.com': 'Alice', 'human:guest-1': 'Guest' },
    }),
  );
}
describe('mentions in Markdown', () => {
  it('renders persisted human and agent identities as display names', () => {
    const html = render('@alice@example.com please ask @research-agent.');
    expect(html).toContain('data-mention="alice@example.com"');
    expect(html).toContain('@Alice');
    expect(html).toContain('@Research agent');
  });
  it('avoids emails, longer names, code, and link destinations', () => {
    const html = render(
      'someone@research-agent.com @research-agent-extra `@research-agent` [link](https://example.com/@research-agent)',
    );
    expect(html).not.toContain('data-mention');
  });
  it('highlights mentions with CJK text right next to them', () => {
    for (const content of ['你好@research请看', '@research看一下', '看一下这个@research-agent。']) {
      expect(render(content)).toContain('data-mention="research');
    }
    expect(render('你好@research请看')).toContain('data-mention="research"');
    expect(render('请看a@research 和 x.@research')).not.toContain('data-mention');
  });
  it('renders mentions in emphasis and list items', () => {
    const html = render('**@human:guest-1**\n\n- @research-agent');
    expect(html).toContain('@Guest');
    expect(html).toContain('@Research agent');
  });
});

describe('self mentions', () => {
  it('highlights mentions of the viewer more strongly', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: 'hey @alice@example.com and @bob@example.com',
        agentNames: [],
        humanNames: { 'alice@example.com': 'Alice', 'bob@example.com': 'Bob' },
        selfMention: 'alice@example.com',
      }),
    );
    expect(html).toContain('data-self-mention="true"');
    expect(html.match(/data-self-mention/g)?.length).toBe(1);
    expect(html).toContain('@Alice');
    expect(html).toContain('@Bob');
  });
});

it('highlights @all in prose, including mixed case, without highlighting code or emails', () => {
  expect(render('@All hello')).toContain('data-mention="All"');
  expect(render('`@all` test@all.com @allison')).not.toContain('data-mention');
});

describe('file references', () => {
  it('turns inline code naming a known file into a button, and leaves other code alone', () => {
    const html = renderToStaticMarkup(createElement(MarkdownContent, {
      content: 'See `report.md` and `other.md`.',
      agentNames: [],
      fileRefs: { 'report.md': () => {} },
    }));
    expect(html).toContain('<button type="button" data-file-ref="report.md"');
    expect(html.match(/data-file-ref/g)).toHaveLength(1);
    expect(html).toContain('<code class="text-sm px-1.5 py-0.5 rounded bg-muted font-mono">other.md</code>');
  });
  it('keeps a table inside a list item a table', () => {
    const html = render('- **Numbers:**\n\n  | | Before | After |\n  |---|---|---|\n  | Naturalness | 4.11 | 4.41 |\n  | Asked by @research | 4.12 | 4.41 |\n\n- next item');
    // Nothing but table parts between the table and its cells: a span there
    // makes the browser lay every cell out on one line.
    expect(html).not.toMatch(/<(table|thead|tbody|tr)[^>]*><span/);
    expect(html.match(/<tr[\s>]/g)?.length).toBe(3);
    expect(html).toMatch(/<tbody[^>]*><tr/);
    expect(html).toContain('data-mention="research"');
  });
});
