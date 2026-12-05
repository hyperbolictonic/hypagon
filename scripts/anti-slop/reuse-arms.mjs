/**
 * reuse-arms.mjs
 *
 * The retrieval strategies the reuse eval compares: the lexical baseline, the
 * decision model, cosine over embeddings, and the hybrid that lets embeddings
 * choose a pool and lexical + usage order it. Model/credential work lives here;
 * scoring lives in reuse-scoring.mjs so the metric is testable on its own.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { buildRegistry, rankReuse } from './reuse-registry.mjs';
import { askDecision, loadReuseConfig } from './reuse-decision.mjs';
import { cachedCorpus, entryText, modelList, rankWithCorpus } from './embeddings.mjs';
import { rankSurfaces } from './surface-rank.mjs';
import { scoreRanking, unresolvedLabels } from './reuse-scoring.mjs';

/** Embedding signal variants: purpose prose, source excerpt, or both. */
export const EMBEDDING_TEXT_MODES = ['summary', 'code', 'both'];

/**
 * The hybrid ordering: embeddings choose the pool (recall), the lexical + usage
 * ranking orders it. Zero-overlap candidates keep their cosine order at the tail
 * rather than being dropped - dropping them would throw away the recall the
 * pool was built for.
 */
export function hybridOrdering(pool, job) {
  const ranked = rankReuse(pool, job, pool.length);
  if (ranked.length === pool.length) return ranked;
  const placed = new Set(ranked.map((entry) => entry.id));
  return [...ranked, ...pool.filter((entry) => !placed.has(entry.id))];
}

/**
 * Merge two candidate lists, first occurrence first (lexical before embeddings).
 * This is the union pool: each retriever misses jobs the other finds, so the
 * union covers more of the answer set than either alone - the earlier analysis
 * measured 29/29 versus 27/29 and 28/29.
 */
export function unionPool(first, second, limit = 10) {
  const seen = new Set();
  const merged = [];
  for (const entry of [...first.slice(0, limit), ...second.slice(0, limit)]) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push(entry);
  }
  return merged;
}

/**
 * A cached reader for source excerpts, used by the `code` and `both` embedding
 * signals. One file may own many entries, and the caller may be a little wasteful
 * but not re-read the tree per entry. Returns `(entry) => excerpt`.
 */
export function sourceExcerptReader(root, src) {
  const files = new Map();
  const linesOf = (file) => {
    if (!files.has(file)) {
      try {
        files.set(file, readFileSync(path.resolve(root, src, file), 'utf8').split(/\r?\n/));
      } catch {
        files.set(file, []);
      }
    }
    return files.get(file);
  };
  return (entry) => {
    if (!entry.file) return '';
    const start = Math.max(0, (entry.line ?? 1) - 1);
    return linesOf(entry.file).slice(start, start + 28).join('\n').slice(0, 1400);
  };
}

/** The previous ranking: coverage only, no usage tie-break. */
function rankWithoutUsage(entries, job, limit) {
  return rankSurfaces(entries, job).slice(0, limit);
}

/**
 * The semantic arm: ask the decision model to choose among the same top-10
 * candidates lexical would rank, then order by its probabilities. This measures
 * "model picks from candidates", not embeddings.
 */
async function semanticOrderings(labels, entries, cfg, baseFor) {
  const orderings = new Map();
  const models = new Set();
  for (const { job } of labels) {
    const base = baseFor(job);
    if (base.length === 0) {
      orderings.set(job, []);
      continue;
    }
    try {
      const decision = await askDecision(job, base, cfg);
      if (decision?.model) models.add(decision.model);
      const probability = (entry) =>
        decision?.probabilities?.[entry.id] ?? decision?.probabilities?.[entry.capability] ?? 0;
      const ordered = [...base].sort((a, b) => probability(b) - probability(a));
      const chosen = decision?.chosen;
      const index = ordered.findIndex((entry) => entry.id === chosen || entry.capability === chosen);
      if (index > 0) ordered.unshift(...ordered.splice(index, 1));
      orderings.set(job, ordered);
    } catch (err) {
      console.error(`[warn] semantic arm failed for "${job}": ${err.message} - using lexical`);
      orderings.set(job, base);
    }
  }
  return { orderings, models: [...models] };
}

/**
 * One embedding pass over the cached corpus, then each job ranked by cosine.
 * The cache is keyed by entry text + ordered model list + endpoint + dim, so a
 * repeat run embeds only the jobs. `cached` is the row's provenance marker.
 */
async function indexedOrderings(labels, entries, cfg, text, { cacheDir, deps } = {}) {
  const { corpus, cached } = await cachedCorpus(entries, cfg, { text, cacheDir, deps });
  const orderings = new Map();
  for (const { job } of labels) {
    orderings.set(job, await rankWithCorpus(corpus, job, cfg, deps));
  }
  return { orderings, cached, model: modelList(cfg)[0] };
}

/** Model label for a score row, with the entry-text mode when it is not prose. */
function embeddingLabel(model, embeddingText) {
  return embeddingText === 'summary' ? model : `${model} · ${embeddingText}`;
}

/**
 * One embedding pass, then the cosine, hybrid and indexed arms. Returns
 * `embedded: null` when no credential is available, so the caller can fall back
 * to the lexical pool for the semantic arm instead of aborting the run.
 */
async function embeddingArms({
  repoPath, fixture, entries, k, embeddings, hybridSizes, embeddingText, deps = {}, cacheDir,
}) {
  try {
    const excerpt =
      embeddingText === 'summary' ? () => '' : sourceExcerptReader(repoPath, fixture.src ?? 'src');
    const cfg = loadReuseConfig().embedding ?? {};
    const { orderings, cached, model } = await indexedOrderings(
      fixture.jobs,
      entries,
      cfg,
      (entry) => entryText(entry, embeddingText, excerpt(entry)),
      { cacheDir, deps },
    );
    const embedded = { orderings, cached, model, embeddings, hybridSizes };
    const scores = await embeddingScores({ entries, jobs: fixture.jobs, k, embeddingText, embedded });
    scores['semantic-indexed'] = scoreRanking(
      fixture.jobs,
      (all, job) => orderings.get(job) ?? rankReuse(all, job, 10),
      entries,
      k,
    );
    scores['semantic-indexed'].model = embeddingLabel(model, embeddingText);
    scores['semantic-indexed'].cached = cached;
    return { embedded, scores };
  } catch (err) {
    console.error(`[warn] embedding arms unavailable: ${err.message}`);
    return { embedded: null, scores: {} };
  }
}

/** Score the cosine arm and every hybrid pool from one embedding pass. */
async function embeddingScores({ entries, jobs, k, embeddingText, embedded }) {
  const modelLabel = embeddingLabel(embedded.model, embeddingText);
  const scores = {};
  if (embedded.embeddings) {
    scores.embeddings = scoreRanking(
      jobs,
      (all, job) => embedded.orderings.get(job) ?? rankReuse(all, job, 10),
      entries,
      k,
    );
    scores.embeddings.model = modelLabel;
    scores.embeddings.cached = embedded.cached;
  }
  for (const size of embedded.hybridSizes) {
    const score = scoreRanking(
      jobs,
      (all, job) => {
        const pool = (embedded.orderings.get(job) ?? []).slice(0, size);
        return hybridOrdering(pool, job);
      },
      entries,
      k,
    );
    score.pool = size;
    score.model = modelLabel;
    score.cached = embedded.cached;
    scores[`hybrid@${size}`] = score;
  }
  return scores;
}

/**
 * Run every requested arm for one labelled repo: lexical baseline first, then
 * the opt-in arms. One embedding pass feeds the cosine and hybrid arms. A
 * credential failure disables those arms only; it never aborts the lexical
 * baseline, which needs nothing but the repo.
 */
export async function measureArms({
  repoPath,
  fixture,
  k = 3,
  semantic = false,
  semanticUnion = false,
  embeddings = false,
  hybridSizes = [],
  embeddingText = 'summary',
  deps = {},
  cacheDir,
  name,
}) {
  const started = Date.now();
  const entries = buildRegistry(path.resolve(repoPath), { src: fixture.src ?? 'src' });
  const elapsed = Date.now() - started;

  const unresolved = unresolvedLabels(fixture.jobs, entries);
  for (const job of unresolved) {
    console.error(
      `[warn] label "${job}" expects an id the registry does not emit. ` +
        'If the declaration carries @surface, label the surface id instead.',
    );
  }

  const scores = {
    without: scoreRanking(fixture.jobs, rankWithoutUsage, entries, k),
    withUsage: scoreRanking(fixture.jobs, rankReuse, entries, k),
  };

  let embedded = null;
  const needsEmbedding = embeddings || hybridSizes.length > 0 || (semantic && semanticUnion);
  if (needsEmbedding) {
    const arms = await embeddingArms({
      repoPath, fixture, entries, k, embeddings, hybridSizes, embeddingText, deps, cacheDir,
    });
    embedded = arms.embedded;
    Object.assign(scores, arms.scores);
  }

  if (semantic) {
    // Judging the union pool is the design the analysis points at: both
    // retrievers' misses are covered, so a model that reads all 20 candidates
    // has the headroom the lexical top-10 does not.
    const baseFor =
      semanticUnion && embedded
        ? (job) =>
            hybridOrdering(
              unionPool(rankReuse(entries, job, 10), embedded.orderings.get(job) ?? []),
              job,
            )
        : (job) => rankReuse(entries, job, 10);
    const { orderings, models } = await semanticOrderings(fixture.jobs, entries, loadReuseConfig(), baseFor);
    const key = semanticUnion && embedded ? 'semantic@union' : 'semantic';
    scores[key] = scoreRanking(
      fixture.jobs,
      (all, job) => orderings.get(job) ?? rankReuse(all, job, 10),
      entries,
      k,
    );
    scores[key].models = models;
  }

  return {
    name: name ?? fixture.repo,
    repo: fixture.repo,
    commit: fixture.commit,
    entries: entries.length,
    elapsed,
    unresolved,
    scores,
  };
}
