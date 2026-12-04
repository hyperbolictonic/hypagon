/**
 * surface-rank.mjs
 *
 * Offline ranking of the surface catalog against a plain-language job
 * description — the "does this already exist?" half of the surface gate.
 * Split from `check-surfaces.mjs` so the scoring can be tested and reused
 * without the CLI, and so the gate file stays inside the size budget.
 *
 * Zero dependencies. Lexical only; a semantic pass sits on top of it.
 */

/** Words too common to signal a capability. */
const STOPWORDS = new Set([
  'a', 'an', 'and', 'the', 'to', 'for', 'of', 'in', 'on', 'with', 'my', 'me', 'i',
  'is', 'it', 'be', 'that', 'this', 'can', 'should', 'would', 'add', 'new', 'create',
  'make', 'build', 'some', 'something', 'page', 'view', 'screen', 'dialog',
]);

/** Lowercase word tokens, minus stopwords. */
export function jobTokens(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word));
}

/** Loose phrase form of a job description, for an exact-substring bonus. */
function jobPhrase(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Crude stemming: exact substring, or a shared prefix of 5+ characters. */
function matchesToken(text, token) {
  if (text.includes(token)) return true;
  if (token.length < 5) return false;
  for (const word of text.split(/[^a-z0-9]+/)) {
    if (word.length >= 5 && word.slice(0, 5) === token.slice(0, 5)) return true;
  }
  return false;
}

/**
 * Rank declared surfaces against a plain-language job description.
 *
 * Token overlap over the capability, surface name, and summary, with rare
 * tokens weighted above common ones (so "agents" cannot outvote "chat" just
 * because it appears everywhere). Deliberately simple and explainable: it ranks
 * candidates for a human or agent to inspect, and never claims a calibrated
 * probability.
 */
export function rankSurfaces(surfaces, job) {
  const tokens = jobTokens(job);
  const phrase = jobPhrase(job);
  if (tokens.length === 0) return [];

  const docs = surfaces.map((entry) => ({
    entry,
    capability: entry.capability.replace(/\./g, ' '),
    name: entry.name.toLowerCase(),
    summary: entry.summary.toLowerCase(),
  }));

  // Rarity weight: a token in every surface says little; a token in one says a lot.
  const weights = new Map();
  for (const token of tokens) {
    const df = docs.filter(
      (doc) =>
        matchesToken(doc.capability, token) ||
        matchesToken(doc.name, token) ||
        matchesToken(doc.summary, token),
    ).length;
    weights.set(token, 1 / Math.max(df, 1));
  }
  const maxScore = tokens.reduce((sum, token) => sum + weights.get(token) * 3, 0);
  const maxCoverage = tokens.reduce((sum, token) => sum + weights.get(token), 0);

  return docs
    .map((doc) => {
      let score = 0;
      let covered = 0;
      for (const token of tokens) {
        const weight = weights.get(token);
        const inCapability = matchesToken(doc.capability, token);
        const inName = matchesToken(doc.name, token);
        const inSummary = matchesToken(doc.summary, token);
        if (inCapability) score += weight * 3;
        else if (inName) score += weight * 2;
        else if (inSummary) score += weight;
        if (inCapability || inName || inSummary) covered += weight;
      }
      const haystack = `${doc.capability} ${doc.name} ${doc.summary}`;
      const phraseBonus = phrase.length > 3 && haystack.includes(phrase) ? maxScore * 0.1 : 0;
      return {
        ...doc.entry,
        score: (score + phraseBonus) / maxScore,
        coverage: Math.min(covered / maxCoverage, 1),
      };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
}
