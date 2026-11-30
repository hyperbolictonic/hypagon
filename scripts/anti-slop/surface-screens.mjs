/**
 * surface-screens.mjs
 *
 * A reference map for screens, built without a parser: element ids declared in
 * HTML or template literals, the ids modules look up, families by longest common
 * prefix, and membership rules in a fixed order. Every link says whether it was
 * EXTRACTED (a literal in the source) or INFERRED (derived from a prefix), so a
 * proposal can be argued with.
 *
 * Advisory only: this proposes capability groups; nothing here tags a file.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { stripComments, walk } from './lib.mjs';
import { buildImportGraph } from './check-imports.mjs';
import { reachability } from './surface-reach.mjs';

const CODE_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts'];
/** Shortest prefix two ids must share to be one family. */
const MIN_PREFIX = 4;
/** References that make a module a member rather than an opener. */
const MEMBER_REFS = 3;

const DECLARED = /\bid\s*=\s*["'`]([A-Za-z][\w:.-]*)["'`]/g;
const ASSIGNED = /\.id\s*=\s*["'`]([A-Za-z][\w:.-]*)["'`]/g;
const DATA_ATTR = /\bdata-([a-z][\w-]*)\s*=/g;
const BY_ID = /getElementById\(\s*["'`]([A-Za-z][\w:.-]*)["'`]/g;
const BY_SELECTOR = /querySelector(?:All)?\(\s*["'`]#([A-Za-z][\w:.-]*)["'`]/g;
const BY_DATA = /querySelector(?:All)?\(\s*["'`]\[data-([a-z][\w-]*)[\]="']/g;

const lcp = (a, b) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return a.slice(0, i);
};

/** Ids a file declares and ids it looks up, both with provenance. */
export function extractArtifacts(source, isHtml = false) {
  const text = isHtml ? source : stripComments(source);
  const declared = new Set();
  const referenced = new Set();
  for (const match of text.matchAll(DECLARED)) declared.add(match[1]);
  for (const match of text.matchAll(ASSIGNED)) declared.add(match[1]);
  for (const match of text.matchAll(DATA_ATTR)) declared.add(`data-${match[1]}`);
  for (const match of text.matchAll(BY_ID)) referenced.add(match[1]);
  for (const match of text.matchAll(BY_SELECTOR)) referenced.add(match[1]);
  for (const match of text.matchAll(BY_DATA)) referenced.add(`data-${match[1]}`);
  return { declared, referenced };
}

/**
 * Cluster ids by longest common prefix. Returns [{ prefix, ids }]; a cluster
 * needs a prefix of at least MIN_PREFIX characters, so unrelated ids stay apart.
 */
export function buildFamilies(ids) {
  const sorted = [...new Set(ids)].sort();
  const clusters = [];
  for (const id of sorted) {
    const current = clusters[clusters.length - 1];
    const shared = current ? lcp(current.prefix, id) : '';
    if (current && shared.length >= MIN_PREFIX) {
      current.ids.push(id);
      current.prefix = shared;
    } else {
      clusters.push({ prefix: id, ids: [id] });
    }
  }
  return clusters
    .map((cluster) => ({
      ...cluster,
      prefix: cluster.prefix.replace(/[-_.:]+$/, ''),
    }))
    .filter((cluster) => cluster.prefix.length >= MIN_PREFIX);
}

/** file -> id sets for the candidates plus every HTML document in the repo. */
function collectArtifacts(srcAbs, files) {
  const repoRoot = path.dirname(srcAbs);
  const declaredBy = new Map(); // id -> file
  const refsBy = new Map(); // file -> Set(id)
  const documents = [];

  for (const file of files) {
    const full = path.join(srcAbs, file);
    if (!existsSync(full)) continue;
    const { declared, referenced } = extractArtifacts(readFileSync(full, 'utf8'));
    for (const id of declared) if (!declaredBy.has(id)) declaredBy.set(id, file);
    refsBy.set(file, referenced);
  }

  for (const name of ['index.html', 'main.html', 'app.html']) {
    const full = path.join(repoRoot, name);
    if (!existsSync(full)) continue;
    const { declared } = extractArtifacts(readFileSync(full, 'utf8'), true);
    for (const id of declared) if (!declaredBy.has(id)) declaredBy.set(id, name);
    documents.push({ file: name, ids: declared });
  }
  return { declaredBy, refsBy, documents };
}

/**
 * Proposed screen groups for a candidate set.
 * Rules, in order: dom (producer or 3+ refs in a family), imports (a module
 * importing 2+ members of a family), document (refs into an HTML document).
 */
export function screenMap(srcAbs, candidates) {
  const files = [...new Set(candidates.map((candidate) => candidate.file))];
  const { declaredBy, refsBy, documents } = collectArtifacts(srcAbs, files);
  const allIds = [...declaredBy.keys(), ...[...refsBy.values()].flatMap((set) => [...set])];
  // A data attribute is the same artifact as the element it names: cluster
  // `data-settings-tab` under `settings-`, not under a "data" mega-cluster.
  const familyKey = (id) => (id.startsWith('data-') ? id.slice(5) : id);
  const families = buildFamilies(allIds.map(familyKey));
  const familyOf = new Map();
  for (const family of families) for (const id of family.ids) familyOf.set(id, family.prefix);
  const familyFor = (id) => familyOf.get(familyKey(id));

  const groups = new Map(); // label -> Map(file -> {rule, provenance})
  const add = (label, file, rule, provenance) => {
    const group = groups.get(label) ?? new Map();
    if (!group.has(file)) group.set(file, { rule, provenance });
    groups.set(label, group);
  };

  // Rule 1: producer, or 3+ references in one family. An HTML document is not a
  // member — it is the screen itself, handled by rule 3.
  const documentFiles = new Set(documents.map((document) => document.file));
  for (const id of declaredBy.keys()) {
    const family = familyFor(id);
    const producer = declaredBy.get(id);
    if (family && !documentFiles.has(producer)) add(family, producer, 'dom', 'EXTRACTED');
  }
  for (const [file, refs] of refsBy) {
    const counts = new Map();
    for (const id of refs) {
      const family = familyFor(id);
      if (family) counts.set(family, (counts.get(family) ?? 0) + 1);
    }
    for (const [family, count] of counts) {
      if (count >= MEMBER_REFS) add(family, file, 'dom', 'INFERRED');
    }
  }

  // Rule 2: a module importing two or more members of a family owns it.
  const fileEntries = walk(srcAbs, srcAbs, { extensions: CODE_EXT });
  const graph = buildImportGraph(fileEntries, srcAbs);
  for (const [label, members] of groups) {
    const memberSet = new Set(members.keys());
    for (const [from, tos] of graph) {
      if (!files.includes(from) || memberSet.has(from)) continue;
      const hits = [...tos].filter((to) => memberSet.has(to)).length;
      if (hits >= 2) add(label, from, 'imports', 'EXTRACTED');
    }
  }

  // Rule 2b: a module whose own doc line names a family belongs to it. Some
  // screens wire controls through helpers and reference no id of their own.
  const purposeByFile = new Map(candidates.map((candidate) => [candidate.file, candidate.purpose ?? '']));
  const labels = [...new Set([...familyOf.values()])]
    .filter((label) => label.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const [file, purpose] of purposeByFile) {
    if (!purpose || claimedBy(groups).has(file)) continue;
    const lower = purpose.toLowerCase();
    const hit = labels
      .map((label) => ({ label, at: lower.indexOf(label.toLowerCase()) }))
      .filter((candidate) => candidate.at >= 0 && new RegExp(`\\b${candidate.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(purpose))
      .sort((a, b) => a.at - b.at || b.label.length - a.label.length)[0];
    if (hit) add(hit.label, file, 'doc', 'EXTRACTED');
  }

  // Rule 3: refs into an HTML document. Only a real group (2+ files) claims a
  // member; a module that produced one lonely id is still chrome of the shell.
  const claimed = new Set(
    [...groups.entries()]
      .filter(([, members]) => members.size >= 2)
      .flatMap(([, members]) => [...members.keys()]),
  );
  for (const document of documents) {
    const docIds = new Set(document.ids);
    for (const [file, refs] of refsBy) {
      if (claimed.has(file)) continue;
      if ([...refs].some((id) => docIds.has(id))) add(document.file, file, 'document', 'EXTRACTED');
    }
  }

  // Rule 3b: a UI-reachable module with DOM refs that no family claimed is
  // chrome of the shell document, not a screen of its own.
  if (documents.length > 0) {
    const reach = reachability(srcAbs);
    const shell = documents[0].file;
    const claimedNow = new Set([...groups.values()].flatMap((group) => [...group.keys()]));
    for (const [file, refs] of refsBy) {
      if (claimedNow.has(file) || refs.size === 0 || !reach.ui.has(file)) continue;
      add(shell, file, 'document', 'INFERRED');
    }
  }

  const grouped = [...groups.entries()]
    .map(([capability, members]) => ({
      capability,
      files: [...members.entries()]
        .map(([file, evidence]) => ({ file, ...evidence }))
        .sort((a, b) => a.file.localeCompare(b.file)),
      rule: dominantRule(members),
    }))
    .filter((group) => group.files.length >= 2);

  const covered = new Set(grouped.flatMap((group) => group.files.map((file) => file.file)));
  return {
    groups: grouped,
    leftovers: files.filter((file) => !covered.has(file)),
    ids: allIds.length,
    families: families.length,
  };
}

/** Files already in a real group (2+ members); a singleton family is not a claim. */
function claimedBy(groups) {
  const claimed = new Set();
  for (const members of groups.values()) {
    if (members.size >= 2) for (const file of members.keys()) claimed.add(file);
  }
  return claimed;
}

/** The rule that produced most of a group's members. */
function dominantRule(members) {
  const counts = new Map();
  for (const evidence of members.values()) counts.set(evidence.rule, (counts.get(evidence.rule) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}
