/**
 * ui-rules.mjs
 *
 * The rule table behind check-ui-guidelines: tag scanning, class-token
 * extraction and the thirteen checks. Data and checks only - running them,
 * severity, baselines and reporting belong to the gate.
 *
 * Rules are this kit's own checks, not vendored prose. Upstream attribution and
 * the judgement/advisory split live in docs/UI-REVIEW.md.
 */

/** Tags with attributes; braces may contain one level of `{}` (arrow bodies). */
const TAG_RE = /<([A-Za-z][\w.]*)\b((?:"[^"]*"|'[^']*'|\{[^{}]*\}|[^>"'{])*)\s*(\/?)>/g;
const INTERACTIVE = new Set(['button', 'a', 'input', 'select', 'textarea', 'label', 'summary']);

const lineAt = (source, index) => source.slice(0, index).split('\n').length;

/** Attribute value: quoted, template or braced; null when absent. */
function attrValue(attrs, name) {
  const match = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\`([^\`]*)\`\\}|\\{([^}]*)\\})`,
  ).exec(attrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? match[4] ?? '';
}

const hasAttr = (attrs, name) => new RegExp(`\\b${name}\\s*(?:=|\\s|$)`).test(attrs);

/** Class tokens from className/class, including strings inside cn()/clsx(). */
function classTokens(attrs) {
  const parts = [];
  for (const name of ['className', 'class']) {
    const value = attrValue(attrs, name);
    if (value) parts.push(value.replace(/\$\{[^}]*\}/g, ' '));
  }
  const call = /\b(?:cn|clsx|classNames)\(([\s\S]*?)\)/.exec(attrs);
  if (call) for (const match of call[1].matchAll(/["'`]([^"'`]*)["'`]/g)) parts.push(match[1]);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Shared context: source, scanned tags and a line helper. */
export function context(source) {
  const tags = [];
  for (const match of source.matchAll(TAG_RE)) {
    const attrs = match[2].replace(/\s*\/$/, '');
    tags.push({
      raw: match[1],
      name: match[1].toLowerCase(),
      // PascalCase is a component, not an element: its accessibility is the
      // component's contract, not this file's markup.
      intrinsic: !/^[A-Z]/.test(match[1]),
      attrs,
      selfClosing: match[3] === '/' || /\/\s*$/.test(match[2]),
      start: match.index,
      end: match.index + match[0].length,
      line: lineAt(source, match.index),
    });
  }
  return { source, tags };
}

const has = (text, token) => new RegExp(`(^|[\\s"':])${token}($|[\\s"'.:])`).test(text);

/** Literal className strings only: `className="..."` or a braced literal.
 * cn()/cva() compose alternatives, so their tokens are not one simultaneous list. */
const LITERAL_CLASS_RE =
  /className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*"([^"]*)"\s*\}|\{\s*'([^']*)'\s*\}|\{\s*`([^`]*)`\s*\})/g;

/** The literal class lists in one tag's attributes, longest first. */
function literalClassLists(attrs) {
  const lists = [];
  for (const match of attrs.matchAll(LITERAL_CLASS_RE)) {
    const value = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '';
    if (value.includes('${')) continue; // dynamic: the count is unknown
    if (value.trim()) lists.push(value.trim());
  }
  return lists.sort((a, b) => b.length - a.length);
}

/**
 * Tailwind utility families, matched on the base utility (text after the last
 * `:`), so `md:flex` counts as layout and `hover:bg-x` as surface. The point is
 * advice, not a schema: a long list is easier to replace with three small
 * utilities by concern than with one monolith.
 */
const CLASS_FAMILIES = [
  ['layout', /^(?:flex|grid|block|inline(?:-block|-flex)?|hidden|contents|absolute|relative|fixed|sticky|static|inset(?:-[xy])?|top-|right-|bottom-|left-|z-|order-|col-|row-|gap-|space-[xy]-|justify-|items-|content-|self-|place-|w-|h-|min-w-|min-h-|max-w-|max-h-|size-|overflow-|aspect-|shrink|grow|basis-|object-|float-|clear-|columns-|isolate)/],
  ['spacing', /^(?:p[xytrblse]?-|m[xytrblse]?-)/],
  ['surface', /^(?:bg-|border(?:-|$)|rounded(?:-|$)|shadow(?:-|$)|ring(?:-|$)|outline(?:-|$)|divide-|fill-|stroke-|opacity-|backdrop-)/],
  ['type', /^(?:text-|font-|leading-|tracking-|whitespace-|break-|truncate|line-clamp-|uppercase|lowercase|capitalize|italic|not-italic|underline|no-underline|decoration-|align-|list-|indent-|tabular-nums|antialiased|subpixel-antialiased)/],
  ['interaction', /^(?:cursor-|select-|pointer-events-|touch-|animate-|transition(?:-|$)|duration-|ease-|delay-|scroll-|resize-|snap-)/],
];

/** Counts per family for a literal class list: [[family, count]] in fixed order. */
export function classFamilies(list) {
  const bases = list
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.slice(token.lastIndexOf(':') + 1));
  return CLASS_FAMILIES.map(([family, re]) => [family, bases.filter((base) => re.test(base)).length]).filter(
    ([, count]) => count > 0,
  );
}

/** Rule table. Each check returns [{ line, message }]. */
export const RULES = [
  {
    id: 'ui.outline-none',
    summary: 'outline-none without a focus-visible ring or outline',
    check({ tags }) {
      const found = [];
      for (const tag of tags) {
        const classes = classTokens(tag.attrs);
        if (!classes || !/\boutline-none\b/.test(classes)) continue;
        if (/focus-visible:(ring|outline)-/.test(classes) || /data-\[focus-visible\]/.test(classes)) continue;
        found.push({ line: tag.line, message: 'outline-none without focus-visible:ring-*/outline-*' });
      }
      return found;
    },
  },
  {
    id: 'ui.transition-all',
    summary: 'transition-all or `transition: all` animates every property',
    check({ source, tags }) {
      const found = [];
      for (const tag of tags) {
        if (has(classTokens(tag.attrs), 'transition-all')) {
          found.push({ line: tag.line, message: 'transition-all; name the properties' });
        }
      }
      for (const match of source.matchAll(/transition\s*:\s*all\b/g)) {
        found.push({ line: lineAt(source, match.index), message: 'transition: all; name the properties' });
      }
      return found;
    },
  },
  {
    id: 'ui.icon-button-label',
    summary: 'icon-only button without an accessible name',
    check({ source, tags }) {
      const found = [];
      for (const tag of tags) {
        if (!tag.intrinsic || tag.name !== 'button') continue;
        if (hasAttr(tag.attrs, 'aria-label') || hasAttr(tag.attrs, 'aria-labelledby')) continue;
        const close = tag.selfClosing ? -1 : source.indexOf('</button>', tag.end);
        const inner = tag.selfClosing ? '' : source.slice(tag.end, close === -1 ? source.length : close);
        const text = inner.replace(/<[^>]*>/g, ' ').trim();
        if (/\w/.test(text) || /\bsr-only\b/.test(inner)) continue;
        found.push({ line: tag.line, message: 'icon-only <button> without aria-label or sr-only text' });
      }
      return found;
    },
  },
  {
    id: 'ui.click-div',
    summary: 'non-interactive element with onClick and no role',
    check({ tags }) {
      const found = [];
      for (const tag of tags) {
        if (!tag.intrinsic || INTERACTIVE.has(tag.name) || !hasAttr(tag.attrs, 'onClick')) continue;
        if (hasAttr(tag.attrs, 'role')) continue;
        found.push({ line: tag.line, message: `<${tag.name} onClick> without role/keyboard handling` });
      }
      return found;
    },
  },
  {
    id: 'ui.paste-blocked',
    summary: 'onPaste handler calls preventDefault',
    check({ source }) {
      const found = [];
      for (const match of source.matchAll(/onPaste\s*=/g)) {
        const slice = source.slice(match.index, match.index + 240);
        if (slice.includes('preventDefault')) {
          found.push({ line: lineAt(source, match.index), message: 'onPaste blocks pasting (preventDefault)' });
        }
      }
      return found;
    },
  },
  {
    id: 'ui.img-alt',
    summary: '<img> without alt (alt="" is valid)',
    check({ tags }) {
      return tags
        .filter((tag) => tag.intrinsic && tag.name === 'img' && !hasAttr(tag.attrs, 'alt'))
        .map((tag) => ({ line: tag.line, message: '<img> without alt (use alt="" for decorative)' }));
    },
  },
  {
    id: 'ui.img-dimensions',
    summary: '<img> without width/height, fill or size-*',
    check({ tags }) {
      return tags
        .filter((tag) => {
          if (!tag.intrinsic || tag.name !== 'img') return false;
          if (hasAttr(tag.attrs, 'width') && hasAttr(tag.attrs, 'height')) return false;
          if (hasAttr(tag.attrs, 'fill')) return false;
          return !/\bsize-/.test(classTokens(tag.attrs));
        })
        .map((tag) => ({ line: tag.line, message: '<img> without width/height (layout shift)' }));
    },
  },
  {
    id: 'ui.zoom-disabled',
    summary: 'viewport disables zoom',
    check({ source }) {
      const found = [];
      for (const match of source.matchAll(/<meta\b[^>]*name\s*=\s*["']viewport["'][^>]*>/gi)) {
        if (/user-scalable\s*=\s*no|maximum-scale\s*=\s*1\b/i.test(match[0])) {
          found.push({ line: lineAt(source, match.index), message: 'viewport disables pinch zoom' });
        }
      }
      return found;
    },
  },
  {
    id: 'ui.ellipsis',
    summary: 'literal "..." instead of the ellipsis character',
    check({ source }) {
      const found = [];
      for (const match of source.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*?)\1/g)) {
        const text = match[2];
        if (!text.includes('...') || text.includes('${')) continue;
        if (/^(?:\.{1,2}\/|https?:)/.test(text)) continue;
        found.push({ line: lineAt(source, match.index), message: 'three dots in a UI string; use …' });
      }
      return found;
    },
  },
  {
    id: 'ui.drag-affordance',
    summary: 'pointer drag without select-none/touch-none',
    check({ source }) {
      const found = [];
      for (const match of source.matchAll(/setPointerCapture\s*\(/g)) {
        if (/\bselect-none\b/.test(source) && /\btouch-none\b/.test(source)) continue;
        found.push({ line: lineAt(source, match.index), message: 'drag without select-none + touch-none' });
      }
      return found;
    },
  },
  {
    id: 'ui.reduced-motion',
    summary: 'animation without a prefers-reduced-motion guard',
    check({ source }) {
      if (/prefers-reduced-motion/.test(source)) return [];
      const found = [];
      for (const match of source.matchAll(/@keyframes\b|animation\s*:/g)) {
        found.push({ line: lineAt(source, match.index), message: 'animation without prefers-reduced-motion' });
        break;
      }
      return found;
    },
  },
  {
    id: 'ui.hardcoded-intl',
    summary: 'toLocale*String() without locale/options',
    check({ source }) {
      return [...source.matchAll(/\.toLocale(?:Date|Time)?String\(\s*\)/g)].map((match) => ({
        line: lineAt(source, match.index),
        message: 'toLocale*String() without a locale or options',
      }));
    },
  },
  {
    id: 'ui.min-w-0',
    summary: 'flex-1 truncate/line-clamp child without min-w-0',
    check({ tags }) {
      const found = [];
      for (const tag of tags) {
        const classes = classTokens(tag.attrs);
        if (!classes || !/\bflex-1\b/.test(classes)) continue;
        if (!/\btruncate\b|\bline-clamp-/.test(classes)) continue;
        if (/\bmin-w-0\b/.test(classes)) continue;
        found.push({ line: tag.line, message: 'flex-1 with truncate/line-clamp needs min-w-0' });
      }
      return found;
    },
  },
  {
    id: 'ui.class-list-bulk',
    summary: 'a long literal className instead of a named utility or component',
    check({ tags, options }) {
      const limit = Number.isInteger(options?.bulkClassTokens) ? options.bulkClassTokens : 14;
      const found = [];
      for (const tag of tags) {
        const [longest] = literalClassLists(tag.attrs);
        if (!longest) continue;
        const count = longest.split(/\s+/).filter(Boolean).length;
        if (count < limit) continue;
        const groups = classFamilies(longest)
          .map(([family, n]) => `${family} ${n}`)
          .join(', ');
        found.push({
          line: tag.line,
          message:
            `className with ${count} utility classes${groups ? ` (${groups})` : ''}; ` +
            'extract by concern into small named utilities (@utility / @layer) so they compose',
        });
      }
      return found;
    },
  },
];

