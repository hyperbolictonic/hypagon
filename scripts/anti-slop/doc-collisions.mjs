/**
 * doc-collisions.mjs
 *
 * Near-duplicate documentation: entries in the same file whose summaries say
 * the same thing. A person reading them cannot tell which one answers a job, and
 * neither can the retriever - `stealthHeaders` and `applyStealthHeaders` were
 * the case that exposed this. Advisory only: a primitive's contract is allowed
 * to be short, it just has to be distinguishable from its neighbour.
 *
 * The signal is IDF-weighted: tokens every entry uses ("session", "file") carry
 * almost no weight, so sharing them is not a finding. Sharing rare words is.
 */

/** Words too common in documentation to distinguish anything. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'from', 'that', 'this', 'with', 'when', 'what', 'which',
  'into', 'onto', 'out', 'its', 'their', 'them', 'they', 'you', 'your', 'our',
  'use', 'used', 'uses', 'using', 'one', 'all', 'any', 'each', 'per', 'via',
  'return', 'returns', 'returned', 'the', 'are', 'was', 'were', 'has', 'have',
  'had', 'not', 'but', 'only', 'also', 'may', 'can', 'will', 'should', 'would',
]);

/** Words and identifiers of a summary that could carry meaning. */
export function summaryTokens(summary) {
  return [...new Set(
    String(summary ?? '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 2 && !STOPWORDS.has(word)),
  )];
}

/** Inverse document frequency per token across every summary being compared. */
export function tokenWeights(documents) {
  const counts = new Map();
  for (const tokens of documents) {
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  const total = documents.length;
  const weights = new Map();
  for (const [token, df] of counts) {
    // A token in every document says nothing; a token in one says a lot.
    weights.set(token, df >= total ? 0 : Math.log((total + 1) / (df + 0.5)));
  }
  return weights;
}

/** IDF-weighted overlap of two token lists: shared weight / combined weight. */
export function overlapScore(first, second, weights) {
  const shared = first.filter((token) => second.includes(token));
  const union = [...new Set([...first, ...second])];
  const weightOf = (tokens) => tokens.reduce((sum, token) => sum + (weights.get(token) ?? 0), 0);
  const sharedWeight = weightOf(shared);
  const unionWeight = weightOf(union);
  return {
    score: unionWeight === 0 ? 0 : sharedWeight / unionWeight,
    sharedWeight,
    shared: shared.sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0)),
  };
}

/**
 * Pairs of entries in one file whose summaries overlap on distinctive words.
 * Only surfaces and documented exports are compared: dependencies and CSS
 * utilities are not answers to a reuse job, and grouping them would be noise.
 * `sameFile` keeps precision high - two entries in one file are the case where
 * a reader genuinely has to choose between neighbours.
 */
export function findCollisions(entries, { threshold = 0.6, minSharedWeight = 2, maxPairs = 50 } = {}) {
  const comparable = entries.filter(
    (entry) => (entry.kind === 'surface' || entry.kind === 'export') && entry.summary,
  );
  const weights = tokenWeights(comparable.map((entry) => summaryTokens(entry.summary)));

  const byFile = new Map();
  for (const entry of comparable) {
    const key = entry.file ?? '(unknown)';
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(entry);
  }

  const pairs = [];
  for (const [file, group] of byFile) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const a = group[i];
        const b = group[j];
        const overlap = overlapScore(
          summaryTokens(a.summary),
          summaryTokens(b.summary),
          weights,
        );
        if (overlap.score < threshold || overlap.sharedWeight < minSharedWeight) continue;
        pairs.push({
          file,
          a: a.name,
          b: b.name,
          score: overlap.score,
          sharedWeight: overlap.sharedWeight,
          shared: overlap.shared.slice(0, 6),
        });
      }
    }
  }

  return pairs.sort((x, y) => y.score - x.score || y.sharedWeight - x.sharedWeight).slice(0, maxPairs);
}
