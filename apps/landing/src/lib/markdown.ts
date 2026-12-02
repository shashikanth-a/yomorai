/**
 * A deliberately small Markdown renderer for the comment produced by
 * `renderComment` (@yomorai/reporting). It understands exactly what that
 * function emits — headings, paragraphs, nested lists, bold, inline code,
 * backslash escapes, links, the production/preview crop table with its
 * site-relative images (GH-008) and the fixed <details>/<summary> wrapper —
 * and escapes everything else. No raw HTML from the input reaches the page
 * except those two fixed tags.
 */
const ENTITY = /&(?:lt|gt|amp|quot|#39|#\d+);/y;
function escapeText(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '&') {
      ENTITY.lastIndex = i;
      const m = ENTITY.exec(s);
      if (m) {
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
      out += '&amp;';
    } else if (c === '<') out += '&lt;';
    else if (c === '>') out += '&gt;';
    else if (c === '"') out += '&quot;';
    else out += c;
  }
  return out;
}
const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export interface InlineOptions {
  code?: (text: string) => string | null;
}

/** Inline spans: `code`, **bold**, [text](url), backslash escapes. */
export function inline(src: string, opts: InlineOptions = {}): string {
  let out = '';
  let i = 0;
  let bold = false;
  let text = '';
  const flush = () => {
    out += escapeText(text);
    text = '';
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!|<>~"&]/.test(src[i + 1]!)) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    if (c === '`') {
      const end = src.indexOf('`', i + 1);
      if (end > i) {
        flush();
        const body = src.slice(i + 1, end);
        out += opts.code?.(body) ?? `<code>${escapeText(body)}</code>`;
        i = end + 1;
        continue;
      }
    }
    if (c === '*' && src[i + 1] === '*') {
      flush();
      out += bold ? '</strong>' : '<strong>';
      bold = !bold;
      i += 2;
      continue;
    }
    // ![alt](url): only the comment's evidence crops, which the export makes site-relative.
    if (c === '!' && src[i + 1] === '[') {
      const close = src.indexOf('](', i);
      const end = close > 0 ? src.indexOf(')', close) : -1;
      if (close > 0 && end > close) {
        const url = src.slice(close + 2, end);
        if (/^\/evidence\/[\w-]+\.png$/.test(url)) {
          flush();
          out += `<img src="${escAttr(url)}" alt="${escAttr(src.slice(i + 2, close).replace(/\\(.)/g, '$1'))}" loading="lazy" decoding="async" />`;
          i = end + 1;
          continue;
        }
      }
    }
    if (c === '[') {
      const close = src.indexOf('](', i);
      const end = close > 0 ? src.indexOf(')', close) : -1;
      if (close > 0 && end > close) {
        const url = src.slice(close + 2, end);
        if (/^(https?:\/\/|\/)[^\s"'<>]*$/.test(url)) {
          flush();
          out += `<a href="${escAttr(url)}">${inline(src.slice(i + 1, close), opts)}</a>`;
          i = end + 1;
          continue;
        }
      }
    }
    text += c;
    i++;
  }
  flush();
  if (bold) out += '</strong>';
  return out;
}

export function markdownToHtml(md: string, opts: InlineOptions = {}): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];
  let para: string[] = [];
  const stack: number[] = []; // indentation of each open <ul>
  let tableOpen = false;
  const endPara = () => {
    if (para.length) {
      html.push(`<p>${inline(para.join(' '), opts)}</p>`);
      para = [];
    }
  };
  const closeLists = (to = -1) => {
    while (stack.length && stack[stack.length - 1]! > to) {
      html.push('</li></ul>');
      stack.pop();
    }
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (line === '') {
      endPara();
      tableOpen = false;
      continue;
    }
    if (line === '<details>' || line === '</details>') {
      endPara();
      closeLists();
      html.push(line);
      continue;
    }
    const sum = /^<summary>(.*)<\/summary>$/.exec(line);
    if (sum) {
      endPara();
      closeLists();
      html.push(`<summary>${inline(sum[1]!, opts)}</summary>`);
      continue;
    }
    // A pipe table: header row, separator row, body rows. Cells are inline Markdown.
    if (/^\|.*\|$/.test(line)) {
      endPara();
      closeLists();
      const cells = line
        .slice(1, -1)
        .split('|')
        .map((x) => x.trim());
      if (cells.every((x) => /^:?-+:?$/.test(x))) continue;
      if (!tableOpen) {
        html.push(`<table><thead><tr>${cells.map((x) => `<th>${inline(x, opts)}</th>`).join('')}</tr></thead><tbody>`);
        html.push('</tbody></table>');
        tableOpen = true;
        continue;
      }
      html.splice(html.length - 1, 0, `<tr>${cells.map((x) => `<td>${inline(x, opts)}</td>`).join('')}</tr>`);
      continue;
    }
    tableOpen = false;
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      endPara();
      closeLists();
      const n = Math.min(6, h[1]!.length + 1);
      html.push(`<h${n}>${inline(h[2]!, opts)}</h${n}>`);
      continue;
    }
    const li = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (li) {
      endPara();
      const indent = li[1]!.length;
      const top = stack[stack.length - 1];
      if (top === undefined || indent > top) {
        html.push('<ul><li>');
        stack.push(indent);
      } else {
        closeLists(indent);
        html.push('</li><li>');
      }
      html.push(inline(li[2]!, opts));
      continue;
    }
    if (stack.length && /^\s+\S/.test(line)) {
      html.push(' ' + inline(line.trim(), opts));
      continue;
    }
    closeLists();
    para.push(line.trim());
  }
  endPara();
  closeLists();
  return html.join('');
}
