/**
 * css-utilities.mjs
 *
 * The composition units a project defines in its own CSS: Tailwind v4
 * `@utility`, Tailwind v3 `.class` inside `@layer components|utilities`, and
 * CSS-module classes. These are what a long className should be extracted to,
 * so they belong in the reuse registry next to exports and surfaces.
 *
 * Line-based with a depth counter, not a CSS parser: zero dependencies, and the
 * cases that matter (top-level declarations) are unambiguous. Nested rules
 * (`&:hover`, `@media`) are skipped by depth. A comment is only treated as a
 * description when it starts its own line AND ends on the line immediately
 * above the declaration - otherwise a comment elsewhere in the file leaks in.
 */

const LAYER_RE = /^\s*@layer\s+(components|utilities)\s*\{/;
const UTILITY_RE = /^\s*@utility\s+([A-Za-z][\w-]*)/;
const SELECTOR_RE = /^\s*\.([A-Za-z_][\w-]*)\s*[,{]/;
const MODULE_FILE = /\.module\.css$/i;

/** One-line text from a `/* … *\/` block, or ''. */
function flattenComment(block) {
  const start = block.indexOf('/*');
  if (start === -1) return '';
  const rest = block.slice(start + 2);
  const end = rest.indexOf('*/');
  return (end === -1 ? rest : rest.slice(0, end))
    .replace(/^\s*\*\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Utilities and shared classes declared in one stylesheet.
 * Returns [{ name, desc, line }] in source order.
 */
export function extractCssUtilities(source, fileName = 'styles.css') {
  const lines = source.split(/\r?\n/);
  const isModule = MODULE_FILE.test(fileName);
  const found = [];
  let depth = 0;
  let layerDepth = null;
  let comment = '';
  let commentLine = -1; // line the pending comment closed on
  let open = ''; // text of an unterminated comment block

  for (const [index, line] of lines.entries()) {
    const lineNo = index + 1;
    const trimmed = line.trim();

    // Comments start at the beginning of a line: a `/*` mid-line is usually an
    // import glob (`dist/*.js`), and mistaking it for a comment poisons every
    // later description.
    if (open !== '') {
      open += `\n${line}`;
      if (trimmed.includes('*/')) {
        comment = flattenComment(open);
        commentLine = lineNo;
        open = '';
      }
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (trimmed.includes('*/')) {
        comment = flattenComment(trimmed);
        commentLine = lineNo;
      } else {
        open = trimmed;
      }
      continue; // never count braces inside a comment
    }

    const declared = (name, kind) => {
      const desc = commentLine === lineNo - 1 ? comment : '';
      found.push({ name, kind, desc, line: lineNo });
      comment = '';
      commentLine = -1;
    };

    const layer = LAYER_RE.exec(line);
    if (layer) {
      layerDepth = depth + 1;
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      continue;
    }

    const utility = UTILITY_RE.exec(line);
    if (utility) {
      declared(utility[1], 'utility');
    } else {
      const selector = SELECTOR_RE.exec(line);
      const inSharedLayer = layerDepth !== null && depth === layerDepth;
      const topOfModule = isModule && depth === 0;
      if (selector && (inSharedLayer || topOfModule)) declared(selector[1], isModule ? 'module' : 'layer');
    }

    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    if (layerDepth !== null && depth <= layerDepth - 1) layerDepth = null;
    if (depth < 0) depth = 0;
  }

  return found;
}
