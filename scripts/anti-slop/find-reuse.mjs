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
 *         candidates, embedding) and anti-slop.local.json for keys.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { bootstrapGate } from './cli.mjs';
import { embeddingOptions } from './config.mjs';
import { buildRegistry, rankReuse, shortlist } from './reuse-registry.mjs';
import { cachedDecision, loadReuseConfig } from './reuse-decision.mjs';
import { cachedCorpus, entryText, rankWithCorpus } from './embeddings.mjs';
import { hybridOrdering, sourceExcerptReader, unionPool } from './reuse-arms.mjs';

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

/** The reason class of an embedding failure, short enough for one warn line. */
export function embeddingFailureClass(err) {
  const message = String(err?.message ?? err);
  if (/all embedding models failed/i.test(message)) return 'all models failed';
  if (/No embedding credential/i.test(message)) return 'no key';
  const status = /HTTP (\d{3})/.exec(message);
  return status ? `HTTP ${status[1]}` : 'unavailable';
}

/**
 * Try the cached embedding index for one job. Never throws: success returns the
 * ranked candidates, failure returns a `reason` class so the caller keeps its
 * lexical answer. `enabled: false` returns before any credential or network
 * work, so a repo that does not opt in never touches a provider.
 */
export async function indexedCandidates(job, entries, cfg, { limit, text, cacheDir, deps = {} } = {}) {
  const embedding = embeddingOptions(cfg);
  if (!embedding.enabled) return { candidates: null, cached: false, reason: 'disabled' };
  try {
    const textOf = text ?? ((entry) => entryText(entry));
    const { corpus, cached } = await cachedCorpus(entries, embedding, { text: textOf, cacheDir, deps });
    const ranked = await rankWithCorpus(corpus, job, embedding, deps);
    return { candidates: limit ? ranked.slice(0, limit) : ranked, cached, reason: null };
  } catch (err) {
    return { candidates: null, cached: false, reason: embeddingFailureClass(err) };
  }
}

/** Run the experimental semantic pass; any failure returns the lexical mode. */
async function decide(job, entries, candidates, cfg, args, deps = {}) {
  if (!args.semantic || entries.length === 0) return { decision: null, mode: 'lexical', candidates };
  if (cfg.apiKey) {
    console.error('[warn] reuse.apiKey is in anti-slop.config.json; move it to anti-slop.local.json or an env var.');
  }
  const models = args.model ? [args.model] : undefined;
  let pool = candidates;
  let indexMode = '';
  if (embeddingOptions(cfg).enabled) {
    const index = await indexedCandidates(job, entries, cfg, {
      limit: args.candidates,
      cacheDir: deps.cacheDir,
      deps,
    });
    if (index.candidates) {
      pool = index.candidates;
      indexMode = index.cached ? ' (cached index)' : ' (index)';
    } else {
      console.error(`[warn] embeddings ${index.reason}; using the lexical shortlist`);
    }
  }
  try {
    const decision = await cachedDecision(job, pool, cfg, { models, fresh: args.fresh, ...deps });
    return {
      decision,
      candidates: pool,
      mode: `semantic: ${decision.model ?? models?.[0] ?? 'decision model'}${indexMode}`,
    };
  } catch (err) {
    console.error(`[note] semantic pass skipped: ${err.message}`);
    return { decision: null, candidates, mode: 'lexical (semantic unavailable)' };
  }
}

/** What the model saw, ordered by its probabilities; `fallback` otherwise. */
function shownFor(decision, candidates, fallback) {
  if (!decision) return fallback;
  return Object.entries(decision.probabilities)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([id]) => candidates.find((entry) => entry.id === id))
    .filter(Boolean);
}

/**
 * The deep pass: lexical top-10 union embedding(prose + code) top-10, judged by
 * the decision model. This is the design the labelled eval supports (83% vs 42%
 * lexical on 24 independently phrased jobs), and every step degrades:
 * embeddings disabled or unavailable -> lexical ranking with one warn line;
 * no decision model -> lexical + usage ordering inside the pool. Advisory like
 * the rest of the tool: it ranks, the agent working in the file decides.
 */
async function deepPass(job, entries, cfg, args, deps = {}) {
  if (entries.length === 0) return { decision: null, pool: [], mode: 'deep: empty registry' };
  const lexical = rankReuse(entries, job, 10);
  const embedding = embeddingOptions(cfg);
  let pool = lexical;
  let mode = 'deep: lexical (embeddings disabled)';
  if (!embedding.enabled) {
    console.error('[warn] embeddings disabled; using the lexical ranking (set reuse.embedding.enabled: true)');
  } else {
    try {
      const excerpt = sourceExcerptReader(process.cwd(), args.src);
      const { corpus, cached } = await cachedCorpus(entries, embedding, {
        text: (entry) => entryText(entry, 'both', excerpt(entry)),
        cacheDir: deps.cacheDir,
        deps,
      });
      const embedded = await rankWithCorpus(corpus, job, embedding, deps);
      pool = unionPool(lexical, embedded, 10);
      mode = `deep: lexical ∪ embeddings${cached ? ' (cached)' : ''}`;
    } catch (err) {
      console.error(`[warn] embeddings ${embeddingFailureClass(err)}; using the lexical ranking`);
    }
  }

  const models = args.model ? [args.model] : undefined;
  try {
    const decision = await cachedDecision(job, pool, cfg, { models, fresh: args.fresh, ...deps });
    return { decision, pool, mode: `${mode} → ${decision.model ?? models?.[0] ?? 'decision model'}` };
  } catch (err) {
    console.error(`[note] deep judgment skipped: ${err.message}`);
    return { decision: null, pool: hybridOrdering(pool, job), mode: `${mode} (lexical + usage order)` };
  }
}

/**
 * `--list`: one line per registry entry; exits 0. `--brief` groups by file and
 * prints counts only: browsing costs ~11k tokens with summaries, and the usual
 * question ("is there anything close?") needs the module list, not the prose.
 */
function printList(filtered, kind, brief = false) {
  if (brief) {
    const byFile = new Map();
    for (const entry of filtered) {
      const key = entry.file ?? '-';
      byFile.set(key, (byFile.get(key) ?? 0) + 1);
    }
    for (const [file, count] of [...byFile.entries()].sort()) {
      console.log(`${file}\t${count}`);
    }
    console.log(
      `(${byFile.size} module(s), ${filtered.length} entries${kind ? ` of kind ${kind}` : ''}; ` +
        'drop --brief for summaries, or run a job query)',
    );
    process.exit(0);
  }
  for (const entry of filtered) {
    const use = entry.tier ? `\t${entry.tier}` : '';
    console.log(`${entry.kind}\t${entry.id}\t${entry.summary}${use}`);
  }
  console.log(`(${filtered.length} entries${kind ? ` of kind ${kind}` : ''})`);
  process.exit(0);
}

/** `--unused`: documented exports nothing imports; exits 0. */
function printUnused(filtered) {
  const dead = filtered.filter((entry) => entry.kind === 'export' && entry.tier === 'unused');
  for (const entry of dead) console.log(`${location(entry)}  ${entry.name}\t${entry.summary}`);
  console.log(`(${dead.length} documented export(s) with no importer)`);
  process.exit(0);
}

async function main() {
  const cfg = loadReuseConfig();
  const { args, positionals } = bootstrapGate(process.argv.slice(2), {
    usage:
      'Usage: node find-reuse.mjs "<job>" [--also "<job>" ...] [--deep | --semantic] [--json] [--kind surface|export|dependency]\n' +
      '       node find-reuse.mjs --list [--brief] [--kind ...]\n' +
      '       node find-reuse.mjs --unused\n' +
      'Config: anti-slop.config.json "reuse" (decisionModels, endpoint, apiKeyEnv) and\n' +
      '        anti-slop.local.json for keys (gitignored); env beats local config.\n' +
      'Ranks surfaces, shared exports and installed dependencies against a plain-language job.\n' +
      'Usage tiers: shared (2+ importing modules), local (1), unused (0). --unused lists\n' +
      'documented exports nothing imports.\n' +
      '--semantic is EXPERIMENTAL: it tries decisionModels in order (free first, e.g.\n' +
      'jev-1.13-free -> jev-1.14), via the local opencode CLI, then the direct endpoint\n' +
      'when a key is configured. Any failure falls back to the lexical answer. Advisory only: exit 0.\n' +
      '--deep is the measured design: lexical top-10 union embedding(prose+code) top-10,\n' +
      'judged by the decision model. The corpus is cached under .anti-slop/embeddings\n' +
      'keyed by content and model list. Requires reuse.embedding.enabled: true; without\n' +
      'a credential it falls back to the lexical ranking with one [warn] line.',
    spec: {
      '--semantic': 'flag',
      '--deep': 'flag',
      '--fresh': 'flag',
      '--json': 'flag',
      '--list': 'flag',
      '--unused': 'flag',
      '--kind': 'string',
      '--src': 'string',
      '--candidates': 'number',
      '--model': 'string',
      '--also': 'strings',
      '--brief': 'flag',
    },
    defaults: {
      src: cfg.src ?? 'src',
      candidates: Number(cfg.candidates ?? 12),
      model: '',
      also: [],
    },
  });

  const job = positionals.join(' ').trim();
  // One turn can answer several jobs: creating three components should not cost
  // three invocations, and the registry is built once either way.
  const jobs = [job, ...(args.also ?? [])].map((entry) => entry.trim()).filter(Boolean);
  if (jobs.length === 0 && !args.list && !args.unused) {
    console.error('Give a job description, e.g. node find-reuse.mjs "start a chat with an agent"');
    process.exit(1);
  }

  const registry = buildRegistry(process.cwd(), { src: args.src });
  const filtered = args.kind ? registry.filter((e) => e.kind === args.kind) : registry;

  if (args.list) printList(filtered, args.kind, Boolean(args.brief));
  if (args.unused) printUnused(filtered);

  const results = [];
  for (const one of jobs) results.push(await evaluate(one, filtered, cfg, args));

  if (args.json) {
    const payload = results.map((result) => ({
      job: result.job,
      mode: result.mode,
      candidates: result.shown,
      decision: result.decision,
      advice: advise(result.decision, result.candidates),
    }));
    console.log(JSON.stringify(payload.length === 1 ? payload[0] : payload, null, 2));
    process.exit(0);
  }

  for (const result of results) {
    printResult(result.job, result.shown, result.decision, result.mode, result.candidates);
  }
  process.exit(0);
}

/** Rank one job and, when asked, run the semantic/deep pass over it. */
async function evaluate(job, filtered, cfg, args) {
  const ranked = rankReuse(filtered, job, args.candidates);
  let candidates = args.semantic ? shortlist(filtered, job, args.candidates) : ranked;
  let decision = null;
  let mode = 'lexical';
  if (args.deep) {
    const deep = await deepPass(job, filtered, cfg, args);
    decision = deep.decision;
    candidates = deep.pool;
    mode = deep.mode;
  } else if (args.semantic) {
    ({ decision, candidates, mode } = await decide(job, filtered, candidates, cfg, args));
  }
  const shown = shownFor(decision, candidates, args.deep ? candidates : ranked);
  return { job, mode, candidates, decision, shown };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) await main();
