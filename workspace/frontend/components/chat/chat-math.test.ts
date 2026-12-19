import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MarkdownContent } from './markdown-content';

vi.mock('./mermaid-block', () => ({ MermaidBlock: () => null }));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string) => key }));

function render(content: string) {
  return renderToStaticMarkup(createElement(MarkdownContent, { content, agentNames: ['lab'] }));
}

it('typesets both inline delimiters and preserves source and mentions', () => {
  for (const text of ['$D=\\frac{1}{2}$', '\\(D=\\frac{1}{2}\\)']) {
    const html = render('@lab ' + text);
    expect(html).toContain('class="mfrac"');
    expect(html).toContain('application/x-tex');
    expect(html).toContain('data-mention="lab"');
    expect(html).not.toContain('class="katex-display"');
  }
});

it('supports display equations, alignment and matrices', () => {
  const body = '\\begin{aligned} A&=\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}\\\\ B&=\\int_0^1x\\,dx\\end{aligned}';
  for (const text of ['$$\n' + body + '\n$$', '$$' + body + '$$', '\\[\n' + body + '\n\\]']) {
    const html = render(text);
    expect(html).toContain('class="katex-display"');
    expect(html).not.toContain('class="katex-error"');
  }
});

it('keeps the paragraph following a multiline backslash display', () => {
  const html = render('\\[\nA=1+\n2\n\\]\n\nAfterwards.');
  expect(html).toContain('class="katex-display"');
  expect(html).not.toContain('class="katex-error"');
  expect(html).toContain('Afterwards.</p>');
});

it('protects code, currency and links', () => {
  for (const text of ['\x60\\(x\\)\x60', '~~~js\n"\\[x\\] $D$"\n~~~', '$5 to $10']) {
    expect(render(text)).not.toContain('class="katex"');
  }
  expect(render('$\\href{https://example.org}{x}$')).not.toContain('<a ');
});

it('tolerates incremental and malformed input', () => {
  const text = '\\[\\frac{V}{k_B T}\\]';
  for (let i = 0; i < text.length; i++) render(text.slice(0, i));
  expect(render('$\\frac{1}{$')).toContain('class="katex-error"');
});

it('renders math in an excerpt and leaves later blocks out', () => {
  const html = renderToStaticMarkup(createElement(MarkdownContent, {
    content: 'See $x^2$.\n\nMore text.', agentNames: [], excerptLimit: 10,
  }));
  expect(html).toContain('class="katex"');
  expect(html).not.toContain('More text.');
});

it('preserves a handle inside math while linking the same handle in prose', () => {
  const html = render('@lab $\\text{@lab}$');
  expect(html.match(/data-mention="lab"/g)).toHaveLength(1);
  expect(html).toContain('\\text{@lab}</annotation>');
});
