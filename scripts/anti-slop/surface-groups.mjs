/**
 * surface-groups.mjs
 *
 * Proposes capability groupings with the DECISION model, not a chat model: the
 * same question `find-reuse --semantic` asks ("is this the same user job?"), run
 * once per candidate against the entries already seen. A chosen match merges the
 * two, so 13 files collapse into one settings dialog.
 *
 * The input is the plain-word `job` string. Classification writes one for rows
 * outside the UI graph; the rest get theirs from one batched chat call (or fall
 * back to their JSDoc line). Proposals only: nothing here tags a file, and
 * nothing here gates.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { askChat } from './surface-classify.mjs';
import { askDecision } from './reuse-decision.mjs';
import { screenMap } from './surface-screens.mjs';

const CACHE_DIR = '.anti-slop';
const CACHE_FILE = 'groups.json';
const DEFAULT_JOB_MODELS = ['opencode/deepseek-v4.1-flash-free', 'opencode/glm-5.3-flash-free'];
/** A calibrated decision below this is not treated as "same job". */
export const SAME_JOB_THRESHOLD = 0.5;

const JOB_PROMPT = `For each item in the attached JSON (id, file, name, purpose), write "job":
the user job this code serves, in plain words a person would say ("open the
settings dialog", "approve a hand-off from a remote page"). Never a dotted slug.

Return ONLY a JSON array, one object per item, same order, no prose, no fence:
[{"id":"g1","job":"..."}]`;

const hashOf = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16);

/** The "When to use" line above a declaration, or its first doc line. */
export function purposeAbove(lines, line) {
  let doc = '';
  for (let i = line - 2; i >= 0 && i > line - 12; i -= 1) {
    const text = lines[i]
      .trim()
      .replace(/^\/\*\*?\s*/, '')
      .replace(/^\*\s?/, '')
      .replace(/\s*\*\/$/, '')
      .trim();
    const cleaned = text.replace(/^when to use\s*:\s*/i, '').trim();
    if (/when to use/i.test(text)) return cleaned.slice(0, 160);
    if (!doc && cleaned) doc = cleaned;
  }
  return doc.slice(0, 160);
}

/** One item per candidate file, seeded with a job when classification wrote one. */
export function buildGroupItems(candidates, srcAbs) {
  const seen = new Set();
  const items = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.file)) continue;
    seen.add(candidate.file);
    const full = path.join(srcAbs, candidate.file);
    if (!existsSync(full)) continue;
    const lines = readFileSync(full, 'utf8').split(/\r?\n/);
    items.push({
      id: `g${items.length + 1}`,
      file: candidate.file,
      name: candidate.name,
      purpose: purposeAbove(lines, candidate.line),
      job: candidate.job ?? '',
      jobFrom: candidate.job ? 'model' : '',
    });
  }
  return items;
}

/** `[{id:"g1",job:"..."}]` from a transcript; tolerant of unquoted keys. */
export function parseJobs(text) {
  const trimmed = text.trim();
  const start = trimmed.lastIndexOf('[{');
  if (start !== -1) {
    try {
      const parsed = JSON.parse(trimmed.slice(start));
      const valid = parsed.filter((entry) => typeof entry?.id === 'string' && typeof entry?.job === 'string');
      if (valid.length > 0) return valid;
    } catch {
      /* fall through */
    }
  }
  const jobs = [];
  for (const chunk of text.split(/\}\s*,\s*\{/)) {
    const id = chunk.match(/\bid\s*:\s*["']?(\w+)["']?/)?.[1];
    const job = chunk.match(/\bjob\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
    if (id && job) jobs.push({ id, job: job.replace(/\\"/g, '"') });
  }
  return jobs;
}

/** Attach a job to every item: classified, batched chat, then the doc line. */
export async function ensureJobs(items, { cfg = {}, deps = {} } = {}) {
  const missing = items.filter((item) => !item.job);
  if (missing.length === 0) return items;
  const models =
    deps.models ??
    (Array.isArray(cfg.guruModels) && cfg.guruModels.length ? cfg.guruModels : DEFAULT_JOB_MODELS);
  const errors = [];
  for (const model of models) {
    try {
      const payload = JSON.stringify({ items: missing }, null, 1);
      const file = path.join(deps.tmpDir ?? process.cwd(), '.anti-slop', 'jobs-payload.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, payload);
      const raw = (deps.askChat ?? askChat)(JOB_PROMPT, file, model, deps.runner ? { runner: deps.runner } : {});
      const byId = new Map(parseJobs(raw).map((entry) => [entry.id, entry.job]));
      let filled = 0;
      for (const item of missing) {
        const job = byId.get(item.id);
        if (job) {
          item.job = job.slice(0, 160);
          item.jobFrom = 'model';
          filled += 1;
        }
      }
      if (filled > 0) break;
      errors.push(`${model}: no job in the response`);
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
    }
  }
  for (const item of items) {
    if (!item.job) {
      item.job = (item.purpose || `${item.name} in ${item.file}`)
        .replace(/^when to use\s*:\s*/i, '')
        .trim();
      item.jobFrom = 'doc';
    }
  }
  return items;
}

/** Decision body that asks about the SCREEN, not the job. Tabs of one dialog
 * count as one screen; two separate panels do not. */
export function buildSameScreenBody(job, candidates, model) {
  return {
    model: { providerID: 'opencode', id: model },
    input: [
      { type: 'json', value: { job } },
      {
        type: 'text',
        text:
          'Candidates are user-facing entry points. Decide whether the described entry point belongs to the SAME screen, dialog or overlay as one of them. ' +
          'Tabs and panels of one settings dialog count as the same screen. Two separate panels, a service, or a banner and a dialog do not.',
      },
    ],
    questions: [
      {
        type: 'choice',
        name: 'match',
        instructions: 'Which entry is the same screen as the described one?',
        choices: [
          ...candidates.map((entry) => ({
            value: entry.id,
            description: `${entry.name}: ${entry.summary}`,
          })),
          { value: 'none_of_these', description: 'None of them is the same screen.' },
        ],
      },
    ],
  };
}

/** System One shape of the same question, for the direct endpoint. */
export function buildSameScreenHttpBody(job, candidates, model) {
  const criteria = {};
  for (const entry of candidates) criteria[entry.id] = `${entry.name}: ${entry.summary}`;
  criteria.none_of_these = 'None of them is the same screen.';
  return {
    model,
    temperature: 0,
    state: {
      job,
      context:
        'Candidates are user-facing entry points. Same screen means the same dialog, overlay or window; tabs of one dialog count. Separate panels do not.',
    },
    questions: {
      match: {
        type: 'choice',
        instructions: 'Which entry is the same screen as the described one?',
        criteria,
      },
    },
  };
}

/** Cached groups for a candidate set, keyed by file+job. */
export function loadGroupCache(repoRoot) {
  const file = path.join(repoRoot, CACHE_DIR, CACHE_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function saveGroupCache(repoRoot, key, groups) {
  const dir = path.join(repoRoot, CACHE_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, CACHE_FILE), `${JSON.stringify({ version: 2, key, groups }, null, 2)}\n`);
}

/**
 * Propose groupings: the DOM map first (deterministic), then the decision model
 * for what the map cannot see. A group says which rule produced it. Never throws.
 */
export async function suggestGroups(candidates, { srcAbs, cfg = {}, deps = {} } = {}) {
  const repoRoot = path.dirname(srcAbs);
  const items = buildGroupItems(candidates, srcAbs);
  if (items.length < 2) {
    return { groups: [], items, mode: 'none', note: 'fewer than two candidates; nothing to group' };
  }

  const byFile = new Map(items.map((item) => [item.file, item]));
  const map = (deps.screenMap ?? screenMap)(srcAbs, items);
  const domGroups = map.groups
    .map((group) => ({
      capability: group.capability,
      rule: group.rule,
      ids: group.files.map((file) => byFile.get(file.file)?.id).filter(Boolean),
      evidence: group.files,
    }))
    .filter((group) => group.ids.length >= 2);
  const covered = new Set(domGroups.flatMap((group) => group.ids));
  const remaining = items.filter((item) => !covered.has(item.id));

  const key = hashOf(
    [...items.map((item) => `${item.file}:${item.job}`), ...domGroups.map((group) => group.ids.join('+'))].join('\n'),
  );
  const cache = 'cache' in deps ? deps.cache : loadGroupCache(repoRoot);
  if (cache && cache.key === key && Array.isArray(cache.groups)) {
    return { groups: cache.groups, items, mode: 'cache', note: 'cached grouping' };
  }

  await ensureJobs(remaining, { cfg, deps: { ...deps, tmpDir: repoRoot } });
  const decide = deps.askDecision ?? askDecision;
  const threshold = deps.threshold ?? SAME_JOB_THRESHOLD;
  const modelGroups = [];
  const errors = [];
  const describe = (item) => `${item.job} (${item.file})`;
  for (const item of remaining) {
    if (modelGroups.length === 0) {
      modelGroups.push({ rep: item, members: [item] });
      continue;
    }
    const reps = modelGroups.map((group) => ({
      id: group.rep.id,
      name: group.rep.name,
      summary: group.members.map((member) => `${member.file}: ${member.job}`).join(' | '),
    }));
    try {
      const decision = await decide(describe(item), reps, cfg, {
        ...deps,
        buildBody: buildSameScreenBody,
        buildHttpBody: buildSameScreenHttpBody,
      });
      const target =
        decision && decision.chosen !== 'none_of_these' && decision.probability >= threshold
          ? modelGroups.find((group) => group.rep.id === decision.chosen)
          : null;
      if (target) target.members.push(item);
      else modelGroups.push({ rep: item, members: [item] });
    } catch (err) {
      errors.push(err.message);
      modelGroups.push({ rep: item, members: [item] });
    }
  }

  const merged = [
    ...domGroups.map(({ capability, rule, ids, evidence }) => ({
      capability,
      ids,
      rule,
      evidence: evidence.map(({ file, rule: memberRule, provenance }) => ({ file, rule: memberRule, provenance })),
    })),
    ...modelGroups
      .filter((group) => group.members.length > 1)
      .map((group) => ({
        capability: group.rep.job,
        ids: group.members.map((member) => member.id),
        rule: 'model',
        evidence: [],
      })),
  ];
  if (merged.length === 0 && errors.length > 0 && errors.length === remaining.length - 1) {
    return {
      groups: [],
      items,
      mode: 'none',
      note: `no grouping (${errors[0].slice(0, 120)})`,
    };
  }
  saveGroupCache(repoRoot, key, merged);
  const domCount = merged.filter((group) => group.rule !== 'model').length;
  return {
    groups: merged,
    items,
    mode: 'model',
    note: `${domCount} from the DOM map, ${merged.length - domCount} from the decision model`,
  };
}

/** Print the proposals, with the files each one covers. */
export function printGroups(result) {
  const { groups, items, note } = result;
  if (groups.length === 0) {
    console.log(`(no grouping proposed: ${note})`);
    return;
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  console.log(`Suggested capabilities (proposals; the gate still reads @surface tags):\n`);
  for (const group of groups) {
    const rule = group.rule ? ` [${group.rule}]` : '';
    const title = group.rule === 'model' ? `model proposal: "${group.capability}"` : group.capability;
    console.log(`  ${title} — ${group.ids.length} files${rule}`);
    for (const id of group.ids) console.log(`      ${byId.get(id)?.file ?? id}`);
  }
  console.log(
    '\nAgree with a group? Tag ONE entry point with `@surface <capability> - <summary>`\n' +
      'and the rest with `@primitive <reason>`: the gate allows one surface per capability,\n' +
      'so a group is folded into one entry point, never duplicated. Files not listed are\n' +
      'proposed as their own capability.',
  );
  console.log(`\n(${note})`);
}
