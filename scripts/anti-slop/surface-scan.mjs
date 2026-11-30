/**
 * surface-scan.mjs
 *
 * Token-level export discovery, shared by the surface gate and the candidate
 * finder. Line regexes miss `export default function`, multi-line signatures and
 * a declaration that starts after a type annotation, so the scan reads the token
 * stream instead: only `export` at brace depth 0 counts, and the head after it
 * decides the form.
 *
 * Zero dependencies. No CLI; imported by the scripts that need it.
 */

import { stripNoise, tokenize } from './lib.mjs';

const isIdentifier = (token) => /^[A-Za-z_$][\w$]*$/.test(token ?? '');

/**
 * Exported declarations at the top level, found from the token stream rather
 * than line regexes. Handles `export default function`, `export async function`,
 * `export class`, `export const` (arrow/typed/component) and skips `export type`,
 * `export interface`, re-export lists and `export * from`.
 */
export function scanDeclarations(source) {
  const tokens = tokenize(stripNoise(source));
  const found = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i].t;
    if (token === '{') {
      depth += 1;
      continue;
    }
    if (token === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || token !== 'export') continue;

    let j = i + 1;
    if (tokens[j]?.t === 'async') j += 1;
    let isDefault = false;
    if (tokens[j]?.t === 'default') {
      isDefault = true;
      j += 1;
    }
    const head = tokens[j]?.t;
    if (head === 'function' || head === 'class') {
      j += 1;
      if (tokens[j]?.t === '*') j += 1;
      const name = tokens[j]?.t;
      if (isIdentifier(name)) found.push({ name, line: tokens[i].line });
    } else if (!isDefault && (head === 'const' || head === 'let' || head === 'var')) {
      const name = tokens[j + 1]?.t;
      if (isIdentifier(name)) found.push({ name, line: tokens[i].line });
    }
  }
  return found;
}
