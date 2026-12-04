/**
 * surface-classify.mjs
 *
 * The model half of candidate discovery, scoped narrowly on purpose. Measured
 * on a real repo: asking a cheap model to decide *every* candidate from a short
 * excerpt missed most screens (36% recall), because an `initHud()` head shows no
 * UI. Asking it only about candidates that sit outside the UI import graph —
 * services, orchestrators, headless views — cleared all of them without losing
 * the one real injected surface (100% precision, 100% recall on that slice).
 *
 * So this is a filter, not a finder: UI-reachable candidates are already
 * trusted, and only `reach: system` rows are sent. Answers are cached by excerpt
 * hash, evidence quotes are verified against the excerpt, and any failure
 * returns the heuristic list unchanged with a printable note.
 *
 * Zero dependencies beyond the OpenCode CLI (optional).
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { DEFAULT_ENDPOINT, askHttp, readKey, resolveOpencode } from './reuse-decision.mjs';
const CACHE_DIR = '.anti-slop';
const CACHE_FILE = 'candidates.json';
/** Free models, then the paid fallback, then the session model — the same
 * cascade as `reuse.guruModels`. Remove the paid entry from the config to keep
 * the chain free-only. */
export const CLASSIFY_MODELS = [
  'opencode/deepseek-v4.1-flash-free',
  'opencode/glm-5.3-flash-free',
  'opencode-go/claude-haiku-5-5',
  'session',
];
const EXCERPT_LINES = 40;

const PROMPT = `You are triaging CODE THAT IS NOT REACHABLE FROM THE UI ENTRY POINT.
The attached JSON holds items: id, file, name, signal, excerpt.

Decide for each whether it is:
- "yes": a real user-facing entry point the user can see or open (for example a
  banner, toast, overlay or note drawer injected into a page), even though it
  lives in the non-UI part of the app.
- "no": a service, orchestrator, headless/off-screen view, parser, fetcher or
  snapshot tool that writes no UI of its own.
- "unclear": only when the excerpt genuinely cannot decide it.

Also write "job": the user job this code serves, in plain words a person would
say ("approve a hand-off from a remote page"), never a dotted slug. For "no"
rows, say what it does instead ("fetch a page for citation work").

Return ONLY a JSON array, one object per item, same order, no prose, no fence:
[{"id":"s1","surface":"yes","job":"...","why":"...","evidence":"<one line copied verbatim from the excerpt>"}]`;

const hashOf = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16);

/** One item per file: the first candidate, with a real excerpt. */
export function buildClassifyItems(candidates, srcAbs, limit = EXCERPT_LINES) {
  const items = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (candidate.reach !== 'system' || seen.has(candidate.file)) continue;
    seen.add(candidate.file);
    const full = path.join(srcAbs, candidate.file);
    if (!existsSync(full)) continue;
    const lines = readFileSync(full, 'utf8').split(/\r?\n/);
    const excerpt = lines.slice(candidate.line - 1, candidate.line - 1 + limit).join('\n');
    items.push({
      id: `s${items.length + 1}`,
      file: candidate.file,
      name: candidate.name,
      signal: candidate.signal,
      excerpt,
      hash: hashOf(excerpt),
    });
  }
  return items;
}

/** Pull decision objects out of a transcript: strict array, loose array, or lines. */
export function parseDecisions(text) {
  const trimmed = text.trim();

  const arrayStart = trimmed.lastIndexOf('[{');
  if (arrayStart !== -1) {
    try {
      const parsed = JSON.parse(trimmed.slice(arrayStart));
      const valid = parsed.filter((entry) => typeof entry?.id === 'string');
      if (valid.length > 0) return valid;
    } catch {
      /* not strict JSON; fall through */
    }
  }

  const loose = text
    .split(/\}\s*,\s*\{/)
    .map((chunk) => looseObject(chunk))
    .filter(Boolean);
  if (loose.length > 0) return loose;

  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const candidate = line.trim().replace(/,$/, '');
    if (!/\{"?id"?\s*:/.test(candidate)) continue;
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      parsed = looseObject(candidate);
    }
    if (parsed && typeof parsed.id === 'string') found.push(parsed);
  }
  return found;
}

/** `{id:"s1",surface:"yes",job:"...",why:"...",evidence:"..."}` -> object. */
function looseObject(text) {
  const id = text.match(/\bid\s*:\s*["']?(\w+)["']?/)?.[1];
  const surface = text.match(/\bsurface\s*:\s*["']?(\w+)["']?/)?.[1];
  if (!id || !surface) return null;
  const field = (name) =>
    text.match(new RegExp(`\\b${name}\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`))?.[1]?.replace(/\\"/g, '"') ?? '';
  return { id, surface, job: field('job'), why: field('why'), evidence: field('evidence') };
}

/**
 * Decisions keyed by file, with the evidence quote verified against the excerpt.
 * A row whose quote is missing is rejected, not trusted.
 */
export function verifyDecisions(decisions, items) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const byFile = new Map();
  const rejected = [];
  for (const decision of decisions) {
    const item = byId.get(decision.id);
    if (!item) continue;
    const surface = String(decision.surface ?? '').toLowerCase();
    if (!['yes', 'no', 'unclear'].includes(surface)) continue;
    const verified = typeof decision.evidence === 'string' && item.excerpt.includes(decision.evidence);
    if (!verified) {
      rejected.push({ file: item.file, why: decision.evidence ?? 'no evidence' });
      continue;
    }
    const job = String(decision.job ?? '').trim().slice(0, 160);
    byFile.set(item.file, {
      surface,
      job: job || String(decision.why ?? '').slice(0, 160),
      jobFrom: job ? 'model' : 'why',
      why: String(decision.why ?? '').slice(0, 200),
      evidence: decision.evidence.slice(0, 200),
      hash: item.hash,
    });
  }
  return { byFile, rejected };
}

/** Chat call through the OpenCode CLI. `session` uses the configured model.
 *
 * `opencode run` exposes no sampling flag (no temperature/seed), so the CLI path
 * pins determinism by model choice, a fixed prompt and the on-disk cache rather
 * than by sampler settings. Callers that need temperature 0 use the direct
 * endpoint, where `buildClassifyHttpBody` sets it. */
export function askChat(prompt, payloadFile, model, { runner = resolveOpencode(), timeout = 180000 } = {}) {
  if (!runner) throw new Error('opencode CLI not found (set OPENCODE_BIN or install OpenCode)');
  const args = [...runner.prefix, 'run'];
  if (model !== 'session') args.push('--model', model);
  args.push('--file', payloadFile, prompt);
  const r = spawnSync(runner.cmd, args, { encoding: 'utf8', timeout });
  if (r.error) throw new Error(r.error.message);
  if (!r.stdout || r.stdout.trim() === '') throw new Error(`no output from ${model}`);
  return r.stdout;
}

/** System One body for the direct-endpoint fallback: one choice per item. */
export function buildClassifyHttpBody(items, model) {
  const questions = {};
  for (const item of items) {
    questions[item.id] = {
      type: 'choice',
      instructions:
        `Is ${item.file} (${item.name}) a distinct user-facing entry point, judged from its code?`,
      criteria: {
        yes: 'A real entry point the user sees or opens: a banner, toast, overlay, drawer or screen.',
        no: 'A service, orchestrator, headless view, parser, fetcher or snapshot tool that writes no UI.',
        unclear: 'The excerpt cannot decide it.',
      },
    };
  }
  return { model, temperature: 0, state: { task: 'surface triage' }, questions };
}

/** Decisions from a System One response; no quote to verify, probability kept. */
export function parseHttpDecisions(data) {
  const answers = Array.isArray(data.answers)
    ? data.answers
    : Object.entries(data.answers ?? {}).map(([name, answer]) => ({ name, ...answer }));
  return answers
    .filter((answer) => answer.type === 'choice')
    .map((answer) => {
      const probabilities = Array.isArray(answer.probabilities)
        ? Object.fromEntries(answer.probabilities.map((p) => [p.value, p.probability]))
        : answer.probabilities ?? {};
      return {
        id: answer.name,
        surface: String(answer.choice ?? '').toLowerCase(),
        probability: probabilities[answer.choice] ?? answer.confidence ?? 0,
      };
    });
}

/** Cached decisions for a repo, keyed by file::name with the excerpt hash. */
export function loadCache(repoRoot) {
  const file = path.join(repoRoot, CACHE_DIR, CACHE_FILE);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8')).entries ?? {};
  } catch {
    return {};
  }
}

/** Persist decisions; no-op when nothing new was learned. */
export function saveCache(repoRoot, entries) {
  const dir = path.join(repoRoot, CACHE_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, CACHE_FILE), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

/** Human age of an ISO timestamp: '0m', '25m', '2h', '3d'. */
export function ageOf(iso, now = Date.now()) {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'unknown';
  const minutes = Math.max(0, Math.round((now - then) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * Filter system-reachable candidates with the first model that answers.
 * Returns the survivors plus how they were chosen; never throws.
 */
export async function classifyCandidates(
  candidates,
  { srcAbs, cfg = {}, deps = {}, refresh = false } = {},
) {
  const repoRoot = path.dirname(srcAbs);
  const items = buildClassifyItems(candidates, srcAbs);
  if (items.length === 0) {
    return { candidates, mode: 'heuristic', note: 'no candidates outside the UI import graph' };
  }

  const models =
    deps.models ?? (Array.isArray(cfg.guruModels) && cfg.guruModels.length ? cfg.guruModels : CLASSIFY_MODELS);
  const cache = refresh ? {} : 'cache' in deps ? deps.cache : loadCache(repoRoot);
  const cached = new Map();
  for (const item of items) {
    const entry = cache[`${item.file}::${item.name}`];
    if (entry && entry.hash === item.hash) cached.set(item.file, entry);
  }
  const cachedModels = [...new Set([...cached.values()].map((entry) => entry.model).filter(Boolean))];
  const cachedOldest = [...cached.values()]
    .map((entry) => entry.createdAt)
    .filter(Boolean)
    .sort()[0];

  const decided = new Map(cached);
  const pending = new Map(items.filter((item) => !cached.has(item.file)).map((item) => [item.file, item]));
  let used = pending.size === 0 ? 'cache' : null;
  const errors = [];
  const runner = 'runner' in deps ? deps.runner : resolveOpencode();
  const key = 'key' in deps ? deps.key : readKey(cfg);
  const endpoint = cfg.endpoint ?? DEFAULT_ENDPOINT;
  const http = deps.http ?? askHttp;
  const chat = deps.askChat ?? askChat;
  // An injected chat adapter is a provider in its own right: the tests and any
  // caller-supplied transport must not require a local CLI.
  const hasChat = Boolean(deps.askChat || runner);

  for (const model of models) {
    if (pending.size === 0) break;
    const batch = [...pending.values()];
    try {
      let decisions;
      if (hasChat) {
        const payloadFile = path.join(repoRoot, CACHE_DIR, 'classify-payload.json');
        mkdirSync(path.dirname(payloadFile), { recursive: true });
        writeFileSync(payloadFile, JSON.stringify({ items: batch.map(({ hash, ...rest }) => rest) }, null, 1));
        const raw = chat(PROMPT, payloadFile, model, runner ? { runner } : {});
        decisions = [...verifyDecisions(parseDecisions(raw), batch).byFile.entries()];
      } else if (key) {
        const data = await http(buildClassifyHttpBody(batch, model), { endpoint, key });
        decisions = parseHttpDecisions(data)
          .filter((entry) => ['yes', 'no', 'unclear'].includes(entry.surface))
          .map((entry) => {
            const item = batch.find((candidate) => candidate.id === entry.id);
            return [
              item?.file,
              {
                surface: entry.surface,
                job: '',
                jobFrom: 'none',
                why: `decision model, p=${Number(entry.probability).toFixed(2)}`,
                evidence: 'decision-model choice (no quote to verify)',
                verified: false,
                probability: entry.probability,
                hash: item?.hash,
              },
            ];
          })
          .filter(([file]) => file);
      } else {
        throw new Error('no opencode CLI and no decision key');
      }
      if (decisions.length === 0) throw new Error('no verified decision in the response');
      for (const [file, decision] of decisions) decided.set(file, decision);
      used = model;
      // Escalate only what is still undecided or explicitly unclear.
      for (const [file, decision] of decisions) {
        if (decision.surface !== 'unclear') pending.delete(file);
      }
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
    }
  }

  const kept = candidates
    .filter(
      (candidate) => candidate.reach !== 'system' || (decided.get(candidate.file)?.surface ?? 'yes') !== 'no',
    )
    .map((candidate) => ({ ...candidate, job: decided.get(candidate.file)?.job ?? candidate.job }));
  const nextCache = { ...cache };
  const now = new Date().toISOString();
  for (const item of items) {
    const decision = decided.get(item.file);
    if (decision && decision.hash === item.hash && decision.surface !== 'unclear') {
      const model = decision.model ?? (used === 'cache' ? null : used);
      nextCache[`${item.file}::${item.name}`] = {
        ...decision,
        hash: item.hash,
        model: model ?? 'unknown',
        paid: decision.paid ?? String(model ?? '').startsWith('opencode-go/'),
        source: decision.source ?? (hasChat ? 'cli' : 'http'),
        createdAt: decision.createdAt ?? now,
      };
    }
  }
  if (Object.keys(nextCache).length > 0) saveCache(repoRoot, nextCache);

  if (!used) {
    return {
      candidates,
      mode: 'heuristic',
      note: `model unavailable (${errors.join('; ') || 'no model configured'}); heuristic list unchanged`,
    };
  }
  if (used === 'cache') {
    const from = cachedModels.join(', ') || 'unknown model';
    const age = cachedOldest ? `${ageOf(cachedOldest)} ago` : 'age unknown';
    return {
      candidates: kept,
      mode: 'cache',
      note: `cache: ${decided.size} decision(s) from ${from}, ${age} (--refresh re-asks)`,
      decisions: decided,
    };
  }
  const fellThrough = errors.length ? ` [fell through: ${errors.join('; ').slice(0, 160)}]` : '';
  const paid = used.startsWith('opencode-go/') ? ' (paid fallback used)' : '';
  return {
    candidates: kept,
    mode: used === 'cache' ? 'cache' : 'model',
    note: `${used} decided ${decided.size} non-UI candidate(s)${pending.size ? `, ${pending.size} still unclear` : ''}${paid}${fellThrough}`,
    decisions: decided,
  };
}
