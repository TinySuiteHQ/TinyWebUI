import { renderBlocks } from '../../core/md.ts';

const BLOCK = 'blockquote, br, h1, h2, h3, h4, h5, h6, hr, li, p, pre, td, th';

// Match across inline formatting and links while keeping a word boundary at block and line breaks.
function readText(root: Element) {
  let text = '';
  const nodes: { node: Text; start: number; end: number }[] = [];
  function read(parent: Element) {
    for (const child of parent.childNodes) {
      if (child instanceof Text && child.length) {
        const start = text.length;
        text += child.data;
        nodes.push({ node: child, start, end: text.length });
      } else if (child instanceof Element && !child.classList.contains('reaction-badge')) {
        const boundary = child.matches(BLOCK);
        if (boundary) text += '\n';
        read(child);
        if (boundary) text += '\n';
      }
    }
  }
  read(root);
  return { text, nodes };
}

export function searchableMarkdown(source: string) {
  // Read the same escaped HTML as Markdown.vue, in a detached document.
  const html = renderBlocks(source, new Map()).join('');
  return readText(new DOMParser().parseFromString(html, 'text/html').body).text;
}

export function searchPattern(query: string) {
  return new RegExp(query.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'giu');
}

export function matchRanges(root: Element, pattern: RegExp) {
  const { text, nodes } = readText(root);
  let first = 0;
  return Array.from(text.matchAll(pattern), (match) => {
    const start = match.index;
    const end = start + match[0].length;
    while (nodes[first].end <= start) first++;
    let last = first;
    while (nodes[last].end < end) last++;
    const range = document.createRange();
    range.setStart(nodes[first].node, start - nodes[first].start);
    range.setEnd(nodes[last].node, end - nodes[last].start);
    return range;
  });
}

const QUESTION = '.msg.user > .body';
const NOTE = '[data-part="note"] > .md';
const ANSWER = '[data-part="answer"] > .md';
export const SEARCH_BODIES = `${QUESTION}, .turn:not(.live) > ${NOTE}, .turn:not(.live) > ${ANSWER}`;

/** Index 0 is the question or final answer. Positive indexes are progress messages. */
export function searchBody(row: Element, answer: boolean, note: number) {
  if (note) return row.querySelectorAll(`:scope > ${NOTE}`)[note - 1];
  return row.querySelector(answer ? `:scope > ${ANSWER}` : ':scope > .body');
}
