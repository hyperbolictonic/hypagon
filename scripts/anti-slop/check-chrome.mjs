#!/usr/bin/env node
/**
 * check-chrome.mjs
 *
 * The presentation contract gate. `@surface` says a dialog owns a capability;
 * it says nothing about how the dialog is built, so one role can be implemented
 * three ways while every other gate stays green. That is how 17 modals drifted
 * into several chrome styles.
 *
 * A dialog declares `@chrome <role>` (or `@chrome custom(<reason>)`) and the
 * repo maps each role to the shell that must build it:
 *
 *   "chrome": {
 *     "roles": {
 *       "confirm": { "shell": "components/ui/ConfirmDialog" },
 *       "form":    { "shell": "components/ui/CreateDialog" },
 *       "custom":  { "reasonRequired": true }
 *     },
 *     "ignore": ["components/ui/**"]
 *   }
 *
 * Every rule is deterministic and warn-first; a repo promotes the ones it has
 * cleaned up to `error` in `chrome.rules`. No config, no contract: the gate is
 * inert. Taste stays with the reviewer.
 *
 * Usage: node check-chrome.mjs [--src src] [--report] [--report-only] [--json]
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { gateArgs, matchesAnyGlob } from './cli.mjs';
import { loadConfig } from './config.mjs';
import { lineOf, walk } from './lib.mjs';
import { reportArming } from './arming.mjs';

const EXTENSIONS = ['.tsx', '.jsx', '.ts', '.js', '.mjs', '.cjs'];
const SEVERITIES = new Set(['warn', 'error', 'off']);

/** Default severity per rule. Structure checking is opt-in because the marker
 * names are design-system-specific (`DialogHeader` vs `ModalBar`). */
export const CHROME_RULES = {
  'chrome.declared': 'warn',
  'chrome.role-known': 'warn',
  'chrome.shell-import': 'warn',
  'chrome.custom-reason': 'warn',
  'chrome.wrapper-copy': 'warn',
  'chrome.shell-structure': 'off',
};

/** Escape a name for use inside a RegExp. */
function escapeName(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Slash-normalised, `./`-stripped, extension-less path for comparisons. */
function normaliseSpecifier(value) {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.(tsx?|jsx?|mjs|cjs)$/, '');
}

/**
 * Read `@chrome <role>` or `@chrome custom(<reason>)` from a file. Returns
 * `{ role, reason }` (reason null when absent) or null when untagged.
 */
export function parseChromeTag(text) {
  const match = /@chrome\s+([A-Za-z][\w-]*)(?:\s*\(([^)]*)\))?/.exec(text ?? '');
  if (!match) return null;
  const reason = (match[2] ?? '').trim();
  return { role: match[1].toLowerCase(), reason: reason || null };
}

/** Module specifiers a file imports; bare and relative alike. */
function importsOf(text) {
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

/** True when the file imports the shell, or renders an export it names. */
function usesShell(text, shell) {
  const target = normaliseSpecifier(shell);
  if (importsOf(text).some((spec) => normaliseSpecifier(spec).endsWith(target))) return true;
  const exportName = path.basename(target);
  return new RegExp(`<${escapeName(exportName)}[\\s/>]`).test(text);
}

/** True when the file imports or renders the configured dialog primitive. */
function usesPrimitive(text, primitive) {
  if (!primitive) return false;
  const target = normaliseSpecifier(primitive);
  if (importsOf(text).some((spec) => normaliseSpecifier(spec).endsWith(target))) return true;
  const exportName = path.basename(target);
  return new RegExp(`<${escapeName(exportName)}[\\s/>]`).test(text);
}

/** Severity for one rule; anything unrecognised keeps the rule's default. */
export function chromeSeverity(rules, rule) {
  const value = rules?.[rule];
  return SEVERITIES.has(value) ? value : CHROME_RULES[rule] ?? 'warn';
}

/**
 * Check one file against the contract. `required` is decided by the caller
 * (auto-detected primitive user, or an explicit `chrome.require` glob);
 * `wrapperOnly` files are exempt because their chrome comes from the shell.
 */
export function analyseChromeFile(rel, text, chrome, required = false) {
  const findings = [];
  const roles = chrome.roles ?? {};
  const tag = parseChromeTag(text);
  const shellRoles = Object.entries(roles).filter(([, role]) => role?.shell);
  const usedShell = shellRoles.some(([, role]) => usesShell(text, role.shell));
  const wrapperOnly = !usesPrimitive(text, chrome.primitive) && usedShell;

  if (required && !wrapperOnly && !tag) {
    findings.push({
      rule: 'chrome.declared',
      file: rel,
      line: 1,
      message: `declares no @chrome role; add @chrome <${Object.keys(roles)[0] ?? 'role'}> in the doc block`,
    });
  }
  if (tag) {
    const role = roles[tag.role];
    if (!role) {
      findings.push({
        rule: 'chrome.role-known',
        file: rel,
        line: lineOf(text, text.indexOf('@chrome')),
        message: `@chrome ${tag.role} is not a configured role (${Object.keys(roles).join(', ') || 'none'})`,
      });
    } else {
      if (role.shell && !usesShell(text, role.shell)) {
        findings.push({
          rule: 'chrome.shell-import',
          file: rel,
          line: lineOf(text, text.indexOf('@chrome')),
          message: `${tag.role} must be built by ${role.shell}; the shell is neither imported nor rendered`,
        });
      }
      if (role.reasonRequired && !tag.reason) {
        findings.push({
          rule: 'chrome.custom-reason',
          file: rel,
          line: lineOf(text, text.indexOf('@chrome')),
          message: `${tag.role} needs a reason: @chrome ${tag.role}(<why this is not a shell role>)`,
        });
      }
    }
  }
  if (usedShell && usesPrimitive(text, chrome.primitive)) {
    findings.push({
      rule: 'chrome.wrapper-copy',
      file: rel,
      line: 1,
      message: `uses a shell and also renders ${chrome.primitive}; the shell owns the chrome, do not copy it`,
    });
  }
  return { findings, tag };
}

/** The shell source file for a configured path, repo-relative or src-relative. */
function resolveShell(root, srcAbs, shell) {
  const candidates = [path.resolve(root, shell), path.resolve(srcAbs, shell)];
  for (const base of candidates) {
    for (const ext of EXTENSIONS) {
      if (existsSync(base + ext)) return base + ext;
      if (existsSync(path.join(base, `index${ext}`))) return path.join(base, `index${ext}`);
    }
  }
  return null;
}

/** Opt-in structure check for the shell itself: header, footer, one scroll body. */
function checkShellStructure(root, srcAbs, chrome, shell) {
  const file = resolveShell(root, srcAbs, shell);
  if (!file) {
    return {
      rule: 'chrome.shell-structure',
      file: shell,
      line: 1,
      message: `shell file not found (looked for ${shell} plus an extension)`,
    };
  }
  const text = readFileSync(file, 'utf8');
  const markers = chrome.shellStructure ?? {};
  const header = markers.header ?? 'DialogHeader';
  const footer = markers.footer ?? 'DialogFooter';
  const scroll = markers.scroll ?? 'overflow-y-auto';
  const missing = [
    [header, 'fixed header'],
    [footer, 'fixed footer'],
    [scroll, 'scrolling body'],
  ].filter(([marker]) => !text.includes(marker));
  const rel = path.relative(root, file).replace(/\\/g, '/');
  return missing.length === 0
    ? null
    : {
        rule: 'chrome.shell-structure',
        file: rel,
        line: 1,
        message: `shell is missing ${missing.map(([, label]) => label).join(', ')}; configure chrome.shellStructure for another design system`,
      };
}

/** Group declared files by role for the inventory. */
function buildInventory(declared) {
  const groups = new Map();
  for (const entry of declared) {
    const key = entry.tag.role;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function printInventory(inventory) {
  const total = inventory.reduce((n, [, rows]) => n + rows.length, 0);
  console.log(`chrome inventory (${total} surface${total === 1 ? '' : 's'}):`);
  for (const [role, rows] of inventory) {
    console.log(`  ${role} (${rows.length})`);
    for (const row of rows) {
      const reason = row.tag.reason ? ` — ${row.tag.reason}` : '';
      console.log(`    ${row.file}:${row.line}  ${row.name}${reason}`);
    }
  }
}

/** Walk the source tree once: findings plus the inventory rows. */
function scanChrome(srcAbs, chrome, ignore, requireGlobs) {
  const findings = [];
  const declared = [];
  for (const file of walk(srcAbs, srcAbs, { extensions: EXTENSIONS })) {
    const rel = file.rel.replace(/\\/g, '/');
    if (ignore.length > 0 && matchesAnyGlob(rel, ignore)) continue;
    const text = readFileSync(file.full, 'utf8');
    const required = requireGlobs
      ? matchesAnyGlob(rel, requireGlobs)
      : usesPrimitive(text, chrome.primitive ?? 'DialogContent');
    const result = analyseChromeFile(rel, text, chrome, required);
    findings.push(...result.findings);
    if (result.tag) {
      declared.push({
        file: rel,
        line: lineOf(text, text.indexOf('@chrome')),
        name: path.basename(rel).replace(/\.[^.]+$/, ''),
        tag: result.tag,
      });
    }
  }
  return { findings, declared };
}

function main() {
  const config = loadConfig();
  const chrome = config.chrome;
  const { args } = gateArgs({
    argv: process.argv.slice(2),
    usage:
      'Usage: node check-chrome.mjs [--src src] [--report] [--report-only] [--json]\n' +
      'Config: anti-slop.config.json "chrome" (src, primitive, roles, require, ignore, rules).\n' +
      'A dialog declares @chrome <role>; the role maps to the shell that must build it.\n' +
      'Rules are warn-first; set them to error in chrome.rules once the repo is clean.',
    spec: { '--src': 'string', '--report': 'flag', '--report-only': 'flag', '--json': 'flag' },
    defaults: { src: chrome?.src ?? 'src' },
  });

  const roles = chrome?.roles && typeof chrome.roles === 'object' ? chrome.roles : {};
  if (!chrome || Object.keys(roles).length === 0) {
    reportArming({ state: 'inert', reason: 'no-contract', scanned: 0 });
    console.log('[inert] chrome: no contract configured; nothing to check.');
    process.exit(0);
  }

  const srcAbs = path.resolve(args.src);
  if (!existsSync(srcAbs)) {
    reportArming({ state: 'inert', reason: 'no-sources', scanned: 0 });
    console.log(`[inert] chrome: no sources under ${args.src}; nothing to check.`);
    process.exit(0);
  }

  const ignore = Array.isArray(chrome.ignore) ? chrome.ignore : [];
  const requireGlobs = Array.isArray(chrome.require) ? chrome.require : null;
  const rules = chrome.rules && typeof chrome.rules === 'object' ? chrome.rules : {};
  const { findings, declared } = scanChrome(srcAbs, chrome, ignore, requireGlobs);

  const structureSeverity = chromeSeverity(rules, 'chrome.shell-structure');
  if (structureSeverity !== 'off') {
    const shells = new Set(
      Object.values(roles).map((role) => role?.shell).filter(Boolean),
    );
    for (const shell of shells) {
      const finding = checkShellStructure(process.cwd(), srcAbs, chrome, shell);
      if (finding) findings.push(finding);
    }
  }

  const severityOf = (finding) => chromeSeverity(rules, finding.rule);
  const active = findings
    .map((finding) => ({ ...finding, severity: severityOf(finding) }))
    .filter((finding) => finding.severity !== 'off');
  const errors = active.filter((finding) => finding.severity === 'error');
  const inventory = buildInventory(declared);
  const enforced = Object.keys(CHROME_RULES).filter((rule) => chromeSeverity(rules, rule) === 'error');
  // A contract with every rule at warn can print findings but never fail.
  reportArming(
    enforced.length === 0 || args.reportOnly
      ? { state: 'report-only', reason: args.reportOnly ? 'flag' : 'all-warn', scanned: declared.length }
      : { state: 'armed', scanned: declared.length },
  );

  if (args.json) {
    console.log(JSON.stringify({ declared: declared.length, findings: active, inventory }, null, 2));
    process.exit(args.reportOnly ? 0 : errors.length > 0 ? 1 : 0);
  }

  if (args.report) printInventory(inventory);
  for (const finding of active) {
    console.log(`  ${finding.severity.padEnd(5)} ${finding.rule}  ${finding.file}:${finding.line}  ${finding.message}`);
  }
  if (active.length === 0) {
    console.log(`[ok] chrome: ${declared.length} declared surface(s), 0 finding(s).`);
  } else if (errors.length === 0) {
    console.log(`\n${active.length} warning(s) in ${declared.length} declared surface(s).`);
  }
  if (enforced.length === 0 && !args.reportOnly) {
    console.log(
      '[note] no chrome rule is set to "error": this gate is report-only and cannot fail.\n' +
        '       Promote one in anti-slop.config.json chrome.rules, e.g. { "chrome.declared": "error" }.',
    );
  }
  process.exit(args.reportOnly ? 0 : errors.length > 0 ? 1 : 0);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
