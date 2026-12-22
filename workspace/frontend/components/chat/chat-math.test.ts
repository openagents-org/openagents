import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { expect, it, vi } from 'vitest';
import { MAX_MATH_LENGTH, normalizeChatMath } from './chat-math';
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

/** The characters a reader sees, without markup or spacing. */
function visible(html: string) {
  return html.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
}

/** The same text as it renders without any math support. */
function withoutMath(content: string) {
  return visible(renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, content)));
}

function expectPlainText(text: string) {
  const html = render(text);
  expect(html, text).not.toContain('class="katex');
  expect(html, text).not.toContain('math-display');
  expect(visible(html), text).toBe(withoutMath(text));
}

function expectMath(text: string, display: boolean) {
  const html = render(text);
  expect(html, text).toContain('class="katex"');
  expect(html, text).not.toContain('class="katex-error"');
  expect(html.includes('class="katex-display"'), text).toBe(display);
}

it.each([
  'use $HOME and $PATH here',
  'run $(cmd) then $(other)',
  'export A=$B; export C=$D',
  'regex ^foo$ and ^bar$',
  'vars ${a} and ${b}',
  'I paid $20 for x and $y for z',
  'run echo $HOME && echo $USER',
  'jQuery $("#id") and $(".x")',
  'echo $(date)-$(hostname)',
  'PATH=$PATH:$HOME/bin',
  'it costs $20 and **not** $30',
])('leaves shell and dollar text alone: %s', text => {
  expectPlainText(text);
  expect(normalizeChatMath(text)).toBe(text);
});

it.each([
  '$5 and $10',
  '$5/mo for one seat, $10/mo for two',
  '价格是$5和$10',
  'US$100 and US$200',
  '$1,200 (was $1,500)',
  '| Plan | Price |\n|---|---|\n| Solo | $5 |\n| Team | $10 |',
  '| $5 | $10 |\n|---|---|\n| $1 | $2 |',
  '\\$5',
  '\\$5 and \\$10',
  'run \x60echo $x$\x60 and \x60$HOME$\x60',
  '~~~\necho $x$ $HOME\n~~~',
  '[docs](https://example.org/$a$/b) and https://example.org/$c$/d',
])('keeps prices, code and links as text: %s', expectPlainText);

it('typesets the variable and leaves the price beside it', () => {
  const html = render('A $100 bill and a $x$ var');
  expect(html.match(/class="katex"/g)).toHaveLength(1);
  expect(html).toContain('<annotation encoding="application/x-tex">x</annotation>');
  expect(html).toContain('A $100 bill and a ');
  expect(html).toContain(' var');
});

it.each([
  ['$x$', false],
  ['$E=mc^2$', false],
  ['the value $\\alpha + \\beta$ is', false],
  ['$(a+b)^2$ and $p(x;\\theta)$', false],
  ['\\(a^2+b^2\\)', false],
  ['设$x=1$则', false],
  ['$$\n\\int_0^1 x\\,dx\n$$', true],
  ['$$\\int_0^1 x\\,dx$$', true],
  ['\\[ \\frac{a}{b} \\]', true],
  ['Before\n\\[\nx + y\n\\]\nafter', true],
] as const)('typesets %s', expectMath);

it('keeps the words around inline math', () => {
  expect(visible(render('设$x=1$则'))).toMatch(/^设.*则$/);
  expect(visible(render('the value $\\alpha + \\beta$ is'))).toMatch(/^thevalue.*is$/);
});

it.each([
  'see \\[1\\] and \\[draft\\]',
  '- \\[x\\] done',
  '\\[1\\]',
  '\\[x\\]\n\\[draft\\]',
  'as in \\[ \\frac{a}{b} \\] here',
  'f\\(x\\) = 2',
  'C:\\(x\\)',
  'call \\(12\\) and \\(word\\)',
])('leaves escaped brackets alone: %s', text => {
  expectPlainText(text);
  expect(normalizeChatMath(text)).toBe(text);
});

it('waits for the closing $$ before typesetting a display block', () => {
  const open = 'Result:\n\n$$\nx = 1\n\nThen **more** text';
  const html = render(open);
  expect(html).not.toContain('class="katex');
  expect(html).toContain('<strong');
  expect(visible(html)).toBe('Result:$$x=1Thenmoretext');
  for (const text of ['$$\\int_0^1', '$$', 'a\n$$\nx', '$$\nx\n$$\n\n$$\ny']) {
    expect(visible(render(text)), text).toContain('$$');
  }
  expectMath(open.replace('x = 1', () => 'x = 1\n$$'), true);
  expect(render('$$\nx\n$$\n\n$$\ny').match(/class="katex-display"/g)).toHaveLength(1);
});

it('keeps a formula written on the opening $$ line', () => {
  const html = render('$$ x = 1\ny = 2\n$$');
  expect(html).toContain('x = 1\ny = 2</annotation>');
});

it('leaves an over-long span as source text', () => {
  const fits = 'x+'.repeat(MAX_MATH_LENGTH / 2 - 1) + 'x';
  const long = fits + '+xx';
  expect(render('$' + fits + '$')).toContain('class="katex"');
  for (const text of ['$' + long + '$', '\\(' + long + '^2\\)', '$$' + long + '$$', '$$\n' + long + '\n$$', '\\[\n' + long + '\n\\]']) {
    const html = render(text);
    expect(html, text.slice(0, 4)).not.toContain('class="katex');
    expect(html, text.slice(0, 4)).toContain(long);
  }
});

it('remembers the result for a message it has seen', () => {
  const text = 'Take $a_1$ and \\(b^2\\).';
  const first = normalizeChatMath(text);
  expect(first).not.toBe(text);
  expect(normalizeChatMath(text)).toBe(first);
  const plain = 'No formula here, only $5.';
  expect(normalizeChatMath(plain)).toBe(plain);
});

it('renders every prefix of a streamed reply without error text', () => {
  const text = 'Costs $5 or $x$.\n\n\\[\n\\frac{a}{b}\n\\]\n\n$$\ny^2\n$$\n\nDone \\(z_1\\).';
  for (let i = 0; i <= text.length; i++) {
    expect(render(text.slice(0, i)), String(i)).not.toContain('class="katex-error"');
  }
});
