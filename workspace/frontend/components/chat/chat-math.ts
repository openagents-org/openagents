import { fromMarkdown } from 'mdast-util-from-markdown';
import { visit } from 'unist-util-visit';
import type { Root } from 'mdast';

// CommonMark consumes \( and \[ before remark-math sees them. Only convert
// complete pairs, and preserve source examples in inline and fenced code.
export function normalizeChatMath(source: string): string {
  if (!source.includes('\\(') && !source.includes('\\[')) return source;
  const ranges: [number, number][] = [];
  visit(fromMarkdown(source), node => {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') {
      const { start, end } = node.position!;
      ranges.push([start.offset!, end.offset!]);
    }
  });
  let range = 0;
  let result = '';
  let last = 0;
  let open = -1;
  let close = '';
  for (const m of source.matchAll(/\\([\\()[\]])/g)) {
    const i = m.index!;
    while (range < ranges.length && ranges[range][1] <= i) {
      range++;
      open = -1;
    }
    if (range < ranges.length && ranges[range][0] <= i) continue;
    if (m[1] === '(' || m[1] === '[') {
      open = i;
      close = m[1] === '(' ? ')' : ']';
    } else if (open >= 0 && m[1] === close) {
      const body = source.slice(open + 2, i).trim();
      if (body && !body.includes('$')) {
        const math = close === ')' ? '$' + body + '$'
          : body.includes('\n') ? '\n\n$$\n' + body + '\n$$\n\n' : '$$' + body + '$$';
        result += source.slice(last, open) + math;
        last = i + 2;
      }
      open = -1;
    }
  }
  return result + source.slice(last);
}

// Double-dollar expressions on a single line are parsed as inline math.
// Keep prices such as "$5 to $10" readable as ordinary text.
export function chatMathLayout() {
  return (tree: Root, file: { toString(): string }) => {
    const source = String(file);
    visit(tree, 'inlineMath', (node, index, parent) => {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      if (source.startsWith('$$', start) && node.data) {
        node.data.hProperties = { className: ['language-math', 'math-display'] };
      } else if (index !== undefined && parent && /^\d/.test(node.value) && /\d/.test(source[end] || '')) {
        parent.children[index] = { type: 'text', value: source.slice(start, end), position: node.position };
      }
    });
  };
}
