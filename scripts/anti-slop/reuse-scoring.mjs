/**
 * reuse-scoring.mjs
 *
 * Pure scoring for the reuse eval: what counts as a hit, which labels are
 * unanswerable, and how per-repo results merge. No filesystem, no model, no
 * network - so the metric itself is testable without a repo or a credential.
 */

/** Every id a label accepts: `expected` (id or array) plus `also`. */
export function acceptedIds(label) {
  const { expected, also } = label;
  return [...(Array.isArray(expected) ? expected : [expected]), ...(also ?? [])];
}

/** Labels whose accepted ids are all absent from the registry. That is a
 * labelling error, not a retrieval failure: the fix is to label a surface id
 * when the declaration carries @surface, not to change the ranker. */
export function unresolvedLabels(labels, entries) {
  const ids = new Set(entries.map((entry) => entry.id));
  return labels
    .filter((label) => acceptedIds(label).every((id) => !ids.has(id)))
    .map(({ job }) => job);
}

/** Precision@k for a list of labelled jobs; `rank` maps (entries, job) to ids.
 * `expected` is an id or an array of acceptable ids: some jobs have more than one
 * right answer (a surface and the export it folds), and scoring only one would
 * penalise a legitimate result.
 *
 * The ranking is capped at 10 before scoring because an arm may return its whole
 * ordering (embeddings do). Without the cap, recall@10 silently measured "ranked
 * anywhere in the corpus", which flattered every arm that returned more than 10. */
export function scoreRanking(labels, rank, entries, k = 3) {
  const rows = [];
  for (const label of labels) {
    const { job, expected } = label;
    const accepted = acceptedIds(label);
    const ids = rank(entries, job, 10)
      .map((entry) => entry.id)
      .slice(0, 10);
    const firstHit = (list) => list.find((id) => accepted.includes(id)) ?? null;
    const atK = firstHit(ids.slice(0, k));
    const at10 = firstHit(ids);
    rows.push({
      job,
      expected,
      top: ids.slice(0, k),
      hitAtK: atK !== null,
      hitAt10: at10 !== null,
      rank: at10 === null ? null : ids.indexOf(at10) + 1,
    });
  }
  const hits = rows.filter((row) => row.hitAtK).length;
  return {
    k,
    jobs: rows.length,
    hits,
    precisionAtK: rows.length ? hits / rows.length : null,
    recalledAt10: rows.filter((row) => row.hitAt10).length,
    rows,
  };
}

/**
 * Merge per-repo scores into one figure. Hits and jobs are summed, so a repo
 * with 19 labels weighs more than one with 10 - the combined percentage is over
 * jobs, not over repos. An arm that did not run everywhere is marked `skipped`
 * rather than silently dropping that repo and flattering the total.
 */
export function combineScores(results) {
  const arms = [];
  for (const result of results) {
    for (const arm of Object.keys(result.scores ?? {})) {
      if (!arms.includes(arm)) arms.push(arm);
    }
  }
  const combined = {};
  for (const arm of arms) {
    const present = results.filter((result) => result.scores?.[arm]);
    if (present.length === 0) continue;
    if (present.length !== results.length) {
      combined[arm] = {
        skipped: true,
        missing: results.filter((result) => !result.scores?.[arm]).map((result) => result.name ?? result.repo),
      };
      continue;
    }
    const totals = present.reduce(
      (acc, result) => ({
        hits: acc.hits + result.scores[arm].hits,
        jobs: acc.jobs + result.scores[arm].jobs,
        recalledAt10: acc.recalledAt10 + result.scores[arm].recalledAt10,
      }),
      { hits: 0, jobs: 0, recalledAt10: 0 },
    );
    combined[arm] = {
      ...totals,
      precisionAtK: totals.jobs ? totals.hits / totals.jobs : null,
    };
  }
  return combined;
}
