/**
 * embeddings.mjs
 *
 * An embeddings client for the reuse eval, and later for an index. Speaks the
 * OpenAI Embeddings API, so any compatible endpoint works (OpenCode Go, OpenAI,
 * a local server). Off by default: nothing is called without a key.
 *
 * OpenCode Go defaults (https://opencode.ai/docs/console/go/#embedding-models):
 *   endpoint https://opencode.ai/inference/go/openai/v1/embeddings
 *   models   qwen3-embedding-8b ($0.01/1M), text-embedding-3-small ($0.02/1M)
 *   auth     Authorization: Bearer $OPENCODE_API_KEY
 *
 * Zero dependencies: global fetch, no SDK.
 *
 * Auth order: an injected key (tests), `reuse.embedding.apiKey` (gitignored local
 * file), the env var, then the OpenCode session that already makes decision
 * models work - read via `opencode auth export`, never printed. An expired
 * session is reported as "log in", not retried: refreshing is the CLI's job.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

/** Defaults chosen for cost: the cheapest Go embedding model. */
export const EMBEDDING_DEFAULTS = {
  endpoint: 'https://opencode.ai/inference/go/openai/v1/embeddings',
  model: 'qwen3-embedding-8b',
  apiKeyEnv: 'OPENCODE_API_KEY',
  batch: 64,
};


/** Read the OpenCode session token from `opencode auth export`, when usable.
 * Injected `exportJson` keeps tests offline; the token never leaves memory. */
export function opencodeSessionKey({ now = Date.now(), exportJson } = {}) {
  let data;
  try {
    const raw =
      typeof exportJson === 'function'
        ? exportJson()
        : execFileSync('opencode', ['auth', 'export'], {
            encoding: 'utf8',
            shell: process.platform === 'win32',
          });
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const entries = Array.isArray(data) ? data : [];
  const entry = entries.find((candidate) => candidate?.integrationID === 'opencode' && candidate.active !== false);
  const value = entry?.value ?? {};
  const token = value.access ?? value.key;
  if (typeof token !== 'string' || token.length === 0) return undefined;
  if (value.expires) {
    const expiry = typeof value.expires === 'number' ? value.expires : Date.parse(value.expires);
    if (Number.isFinite(expiry) && expiry <= now) return undefined;
  }
  return token;
}

/** The key for a config, or undefined. `apiKey` wins so a gitignored local file works. */
function resolveKey(cfg, deps) {
  if (deps.key !== undefined) return deps.key;
  if (cfg.apiKey) return cfg.apiKey;
  const env = cfg.apiKeyEnv ?? EMBEDDING_DEFAULTS.apiKeyEnv;
  const fromEnv = env ? process.env[env] : undefined;
  if (fromEnv) return fromEnv;
  // Like decision models: the stored session is enough, no exported key needed.
  if (cfg.useSession === false) return undefined;
  return opencodeSessionKey(deps);
}

/**
 * Embed `texts`, in batches, preserving order. Throws on a missing key rather
 * than silently returning nothing, so an eval cannot report a fake score.
 */
export async function embedTexts(texts, cfg = {}, deps = {}) {
  const settings = { ...EMBEDDING_DEFAULTS, ...cfg };
  const key = resolveKey(settings, deps);
  if (!key) {
    throw new Error(
      `No embedding credential. Run \`opencode auth login\` for the session, or set ${settings.apiKeyEnv}, ` +
        'or reuse.embedding.apiKey in anti-slop.local.json.',
    );
  }
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const size = Math.max(1, Number(settings.batch) || EMBEDDING_DEFAULTS.batch);
  const vectors = [];

  for (let offset = 0; offset < texts.length; offset += size) {
    const input = texts.slice(offset, offset + size);
    const body = { model: settings.model, input };
    if (settings.dim) body.dimensions = settings.dim;
    const response = await fetchImpl(settings.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`embeddings HTTP ${response.status} from ${settings.endpoint}`);
    }
    const payload = await response.json();
    const rows = [...(payload.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (rows.length !== input.length) {
      throw new Error(`embeddings returned ${rows.length} vectors for ${input.length} inputs`);
    }
    vectors.push(...rows.map((row) => row.embedding));
  }
  return vectors;
}

/** Cosine similarity of two equal-length vectors. */
export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/** The text a registry entry is embedded as: what it is, and what it is for.
 * `mode` picks the signal - `summary` (purpose prose, the default), `code` (a
 * source excerpt), or `both`. A code excerpt can separate two entries whose
 * summaries read alike; prose alone keeps the query and the entry the same kind
 * of text. */
export function entryText(entry, mode = 'summary', excerpt = '') {
  const prose = `${entry.name}: ${entry.summary ?? ''}`.trim();
  if (mode === 'code') return `${entry.name}\n${excerpt}`.trim();
  if (mode === 'both') return `${prose}\n\n${excerpt}`.trim();
  return prose;
}

/** Embed every entry once, so N jobs do not re-embed the corpus. `deps.text`
 * overrides the entry text, which is how the eval compares summary/code/both
 * without duplicating the batching. */
export async function embedCorpus(entries, cfg = {}, deps = {}) {
  const text = deps.text ?? ((entry) => entryText(entry));
  const vectors = await embedTexts(entries.map(text), cfg, deps);
  return entries.map((entry, index) => ({ entry, vector: vectors[index] }));
}


/** Stable key for a corpus: the model, the endpoint, and every entry's text.
 * Changing a summary or adding an export changes the key, so a stale cache can
 * never be used silently. */
export function corpusKey(entries, cfg, text) {
  const hash = createHash('sha256');
  hash.update(`${cfg.model ?? EMBEDDING_DEFAULTS.model}\n${cfg.endpoint ?? EMBEDDING_DEFAULTS.endpoint}\n`);
  for (const entry of entries) hash.update(`${entry.id}\u0000${text(entry)}\n`);
  return hash.digest('hex').slice(0, 32);
}

/**
 * Embed a corpus, reusing an on-disk copy when the key matches. A deep query
 * embeds hundreds of entries; paying that on every invocation would make the
 * opt-in mode unusable. A cache write failure is never fatal - the vectors are
 * already in memory, so the query still works uncached.
 */
export async function cachedCorpus(entries, cfg, { text, cacheDir = path.join('.anti-slop', 'embeddings'), deps = {} } = {}) {
  const key = corpusKey(entries, cfg, text);
  const file = path.join(cacheDir, `${key}.json`);
  if (existsSync(file)) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      if (Array.isArray(data.rows) && data.rows.length === entries.length) {
        const corpus = data.rows
          .map((row) => ({ entry: byId.get(row.id), vector: row.vector }))
          .filter((row) => row.entry && Array.isArray(row.vector));
        if (corpus.length === entries.length) return { corpus, cached: true, key };
      }
    } catch {
      /* fall through to a fresh embed */
    }
  }
  const corpus = await embedCorpus(entries, cfg, { text, ...deps });
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        key,
        model: cfg.model ?? EMBEDDING_DEFAULTS.model,
        rows: corpus.map(({ entry, vector }) => ({ id: entry.id, vector })),
      }),
    );
  } catch {
    /* a read-only checkout still gets an answer, just not a cached one */
  }
  return { corpus, cached: false, key };
}

/** Rank a pre-embedded corpus against one job description. */
export async function rankWithCorpus(corpus, job, cfg = {}, deps = {}) {
  const [jobVector] = await embedTexts([job], cfg, deps);
  return corpus
    .map(({ entry, vector }) => ({ entry, score: cosine(jobVector, vector) }))
    .sort((a, b) => b.score - a.score)
    .map((row) => row.entry);
}
