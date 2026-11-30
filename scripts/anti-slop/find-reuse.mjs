#!/usr/bin/env node
/**
 * find-reuse.mjs
 *
 * "Am I reinventing the wheel, and if so which wheel should I use?"
 * CLI over the reuse registry (reuse-registry.mjs) and the optional decision
 * model (reuse-decision.mjs): rank surfaces, documented exports and installed
 * dependencies, then optionally ask Jev/Gemini/GPT which is the same job.
 *
 * Lexical is always offline and free. `--semantic` is experimental and opt-in;
 * any failure falls back to the lexical answer with a printed note.
 * Advisory only: exit 0. The deterministic gates still decide what fails.
 *
 * Usage:
 *   node find-reuse.mjs "start a chat with an agent"
 *   node find-reuse.mjs --semantic "start a chat with an agent"
 *   node find-reuse.mjs --list [--kind surface|export|dependency]
 *   node find-reuse.mjs --json "export a PDF"
 * Config: anti-slop.config.json "reuse" (decisionModels, endpoint, apiKeyEnv,
 *         candidates) and anti-slop.local.json for keys.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { bootstrapGate } from './cli.mjs';
import { buildRegistry, rankReuse, shortlist } from './reuse-registry.mjs';
import { askDecision, loadReuseConfig } from './reuse-decision.mjs';

/** Map a decision onto advice; thresholds are deliberately conservative. */
export function advise(decision, candidates) {
  const chosen = decision?.chosen;
  if (!chosen || chosen === 'none_of_these') {
    return { verdict: 'new', reason: 'no listed entry does this job' };
  }
  const entry = candidates.find((c) => c.id === chosen);
  if (!entry) return { verdict: 'new', reason: `model chose unknown entry ${chosen}` };
  if (decision.probability >= 0.7) {
    return { verdict: 'reuse', entry, probability: decision.probability };
  }
  if (decision.probability >= 0.35) {
    return { verdict: 'ambiguous', entry, probability: decision.probability };
  }
  return { verdict: 'new', entry, probability: decision.probability };
}

/** One short line describing where an entry lives. */
function location(entry) {
  return entry.file ? `${entry.file}${entry.line ? `:${entry.line}` : ''}` : '-';
}

/** Human-readable result for one job. */
function printResult(job, shown, decision, mode, adviceCandidates = shown) {
  console.log(`Reuse check for "${job}" (${mode})`);
  if (shown.length === 0) {
    console.log('\n  Nothing in the registry resembles that job. That is the signal it is new.');
  } else {
    console.log('');
    for (const entry of shown) {
      const p = decision?.probabilities?.[entry.id];
      const prob = p === undefined ? '' : ` p=${p.toFixed(2)}`;
      const use = entry.tier ? ` [${entry.tier}${entry.importers ? ` ${entry.importers}` : ''}]` : '';
      console.log(`  ${entry.kind.padEnd(10)} ${entry.id}${prob}${use}`);
      console.log(`             ${entry.summary}`);
      console.log(`             ${location(entry)}`);
    }
  }
  if (!decision) return;
  if (decision.chosen === 'none_of_these') {
    console.log('\n  decision: looks new — none of these does the job.');
    return;
  }
  const recommendation = advise(decision, adviceCandidates);
  if (recommendation.verdict === 'reuse') {
    console.log(
      `\n  decision: reuse ${recommendation.entry.name} (${(recommendation.probability * 100).toFixed(0)}%) at ${location(recommendation.entry)}.`,
    );
  } else if (recommendation.verdict === 'ambiguous') {
    console.log(
      `\n  decision: ambiguous — ${recommendation.entry.name} at ${location(recommendation.entry)} is the closest, but not clearly the same job. Inspect it before creating anything.`,
    );
  } else {
    console.log('\n  decision: looks new — the closest match is not the same job.');
  }
}

/** Run the experimental semantic pass; any failure returns the lexical mode. */
async function decide(job, candidates, cfg, args) {
  if (!args.semantic || candidates.length === 0) return { decision: null, mode: 'lexical' };
  if (cfg.apiKey) {
    console.error('[warn] reuse.apiKey is in anti-slop.config.json; move it to anti-slop.local.json or an env var.');
  }
  const models = args.model ? [args.model] : undefined;
  try {
    const decision = await askDecision(job, candidates, cfg, { models });
    return { decision, mode: `semantic: ${decision.model ?? models?.[0] ?? 'decision model'}` };
  } catch (err) {
    console.error(`[note] semantic pass skipped: ${err.message}`);
    return { decision: null, mode: 'lexical (semantic unavailable)' };
  }
}

/** What the model saw, ordered by its probabilities; lexical ranking otherwise. */
function shownFor(decision, candidates, ranked) {
  if (!decision) return ranked;
  return Object.entries(decision.probabilities)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([id]) => candidates.find((entry) => entry.id === id))
    .filter(Boolean);
}

async function main() {
  const cfg = loadReuseConfig();
  const { args, positionals } = bootstrapGate(process.argv.slice(2), {
    usage:
      'Usage: node find-reuse.mjs "<job>" [--semantic] [--json] [--kind surface|export|dependency]\n' +
      '       node find-reuse.mjs --list [--kind ...]\n' +
      '       node find-reuse.mjs --unused\n' +
      'Config: anti-slop.config.json "reuse" (decisionModels, endpoint, apiKeyEnv) and\n' +
      '        anti-slop.local.json for keys (gitignored); env beats local config.\n' +
      'Ranks surfaces, shared exports and installed dependencies against a plain-language job.\n' +
      'Usage tiers: shared (2+ importing modules), local (1), unused (0). --unused lists\n' +
      'documented exports nothing imports.\n' +
      '--semantic is EXPERIMENTAL: it tries decisionModels in order (free first, e.g.\n' +
      'jev-1.13-free -> jev-1.14), via the local opencode CLI, then the direct endpoint\n' +
      'when a key is configured. Any failure falls back to the lexical answer. Advisory only: exit 0.',
    spec: {
      '--semantic': 'flag',
      '--json': 'flag',
      '--list': 'flag',
      '--unused': 'flag',
      '--kind': 'string',
      '--src': 'string',
      '--candidates': 'number',
      '--model': 'string',
    },
    defaults: {
      src: cfg.src ?? 'src',
      candidates: Number(cfg.candidates ?? 12),
      model: '',
    },
  });

  const job = positionals.join(' ').trim();
  if (!job && !args.list && !args.unused) {
    console.error('Give a job description, e.g. node find-reuse.mjs "start a chat with an agent"');
    process.exit(1);
  }

  const registry = buildRegistry(process.cwd(), { src: args.src });
  const filtered = args.kind ? registry.filter((e) => e.kind === args.kind) : registry;

  if (args.list) {
    for (const entry of filtered) {
      const use = entry.tier ? `\t${entry.tier}` : '';
      console.log(`${entry.kind}\t${entry.id}\t${entry.summary}${use}`);
    }
    console.log(`(${filtered.length} entries${args.kind ? ` of kind ${args.kind}` : ''})`);
    process.exit(0);
  }

  if (args.unused) {
    const dead = filtered.filter((entry) => entry.kind === 'export' && entry.tier === 'unused');
    for (const entry of dead) console.log(`${location(entry)}  ${entry.name}\t${entry.summary}`);
    console.log(`(${dead.length} documented export(s) with no importer)`);
    process.exit(0);
  }

  const ranked = rankReuse(filtered, job, args.candidates);
  const semanticCandidates = args.semantic ? shortlist(filtered, job, args.candidates) : ranked;
  const { decision, mode } = await decide(job, semanticCandidates, cfg, args);
  const shown = shownFor(decision, semanticCandidates, ranked);

  if (args.json) {
    const advice = advise(decision, semanticCandidates);
    console.log(JSON.stringify({ job, mode, candidates: shown, decision, advice }, null, 2));
    process.exit(0);
  }

  printResult(job, shown, decision, mode, semanticCandidates);
  process.exit(0);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) await main();
