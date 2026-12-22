/**
 * reuse-decision.mjs
 *
 * The model half of the reuse finder: config + local key override, the opencode
 * CLI adapter, the direct System One HTTP adapter, response parsing and the
 * free-first model cascade.
 *
 * Every function fails with a printable message; the CLI turns any failure into
 * "semantic unavailable, lexical stands".
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { loadConfig } from './config.mjs';

const DEFAULT_DECISION_MODELS = ['jev-1.13-free', 'jev-1.14'];
/** System One endpoint used when the OpenCode CLI is not available. */
export const DEFAULT_ENDPOINT = 'https://opencode.ai/inference/go/systemone/v1/systemone';
const DEFAULT_KEY_ENV = 'OPENCODE_API_KEY';

/** Stable key for a decision: the job, every candidate's text and kind, the
 * model cascade and the endpoint. A doc edit, a new entry or a different model
 * invalidates it; asking the same question twice does not. */
export function decisionKey(job, candidates, cfg = {}, models = []) {
  const hash = createHash('sha256');
  hash.update(`models:${models.join(',')}\nendpoint:${cfg.endpoint ?? DEFAULT_ENDPOINT}\njob:${job}\n`);
  for (const entry of candidates) {
    hash.update(`${entry.id}\u0000${entry.kind ?? ''}\u0000${entry.summary ?? ''}\n`);
  }
  return hash.digest('hex').slice(0, 32);
}

/**
 * Ask for a decision, reusing an on-disk answer when the key matches. A deep
 * query pays one model call; asking the same job again in the same repo state
 * should not. `fresh` bypasses the cache. A cache write failure is never fatal:
 * the answer is already in memory.
 */
export async function cachedDecision(job, candidates, cfg = {}, deps = {}) {
  const models =
    deps.models ?? (Array.isArray(cfg.decisionModels) && cfg.decisionModels.length
      ? cfg.decisionModels
      : DEFAULT_DECISION_MODELS);
  const cacheDir = deps.cacheDir ?? path.join('.anti-slop', 'decisions');
  const key = decisionKey(job, candidates, cfg, models);
  const file = path.join(cacheDir, `${key}.json`);

  if (!deps.fresh && existsSync(file)) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data.key === key && data.decision && typeof data.decision === 'object') {
        return { ...data.decision, cached: true };
      }
    } catch {
      /* fall through to a fresh ask */
    }
  }

  const ask = deps.ask ?? askDecision;
  const decision = await ask(job, candidates, cfg, { ...deps, models });
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ key, decision, at: new Date().toISOString() }));
  } catch {
    /* read-only checkout: the answer still stands */
  }
  return { ...decision, cached: false };
}



/**
 * Reuse config with the local override merged in. `anti-slop.local.json` is for
 * keys and machine-specific models only; it is deliberately NOT merged into the
 * gate sections, so a local file can never weaken a gate silently.
 */
export function loadReuseConfig(cwd = process.cwd()) {
  const base = loadConfig().reuse ?? {};
  const localFile = path.join(cwd, 'anti-slop.local.json');
  if (!existsSync(localFile)) return base;
  try {
    const local = JSON.parse(readFileSync(localFile, 'utf8')).reuse;
    if (local && typeof local === 'object' && !Array.isArray(local)) {
      return { ...base, ...local };
    }
  } catch (err) {
    console.error(`[warn] anti-slop.local.json ignored: ${err.message}`);
  }
  return base;
}

/** Resolve a runnable `opencode` (Node cannot spawn the Windows .cmd shims). */
export function resolveOpencode() {
  const probe = (cmd, prefix = []) => {
    const r = spawnSync(cmd, [...prefix, '--version'], { encoding: 'utf8', timeout: 15000 });
    return !r.error && r.status === 0 ? { cmd, prefix } : null;
  };
  if (process.env.OPENCODE_BIN) {
    const hit = probe(process.env.OPENCODE_BIN);
    if (hit) return hit;
  }
  if (process.platform === 'win32') {
    const where = spawnSync('where.exe', ['opencode.cmd'], { encoding: 'utf8' });
    for (const shim of (where.stdout ?? '').split(/\r?\n/).filter(Boolean)) {
      let text;
      try {
        text = readFileSync(shim, 'utf8');
      } catch {
        continue;
      }
      const target = text.match(/"([^"]+\.(?:exe|js|mjs|cjs))"/i)?.[1];
      if (!target) continue;
      // pnpm/npm shims point at a path relative to the shim: `%~dp0\..\...`.
      const resolved = target.replace(/%~dp0/gi, `${path.dirname(shim)}${path.sep}`);
      const hit = /\.exe$/i.test(resolved) ? probe(resolved) : probe(process.execPath, [resolved]);
      if (hit) return hit;
    }
  }
  return probe('opencode');
}

/** One System One choice over the candidates, plus an explicit "none". */
export function buildDecisionBody(job, candidates, model) {
  return {
    model: { providerID: 'opencode', id: model },
    input: [
      { type: 'json', value: { job } },
      {
        type: 'text',
        text:
          'A developer is deciding whether to add a new user-facing surface, helper or dependency, or reuse an existing one. ' +
          'Judge the user job a person is trying to do, not the implementation or the words used. ' +
          'Prefer a surface when the job opens a screen, dialog, pane or sheet; choose an export only when no surface does the job.',
      },
    ],
    questions: [
      {
        type: 'choice',
        name: 'match',
        instructions: 'Which existing entry already does this user-facing job?',
        choices: [
          ...candidates.map((entry) => ({
            value: entry.id,
            description: `${entry.kind} ${entry.name}: ${entry.summary}`,
          })),
          {
            value: 'none_of_these',
            description: 'None of the listed entries does this job; it is genuinely new.',
          },
        ],
      },
    ],
  };
}

/** Direct System One request (TypeSafe shape) for keys outside OpenCode Go. */
export function buildHttpBody(job, candidates, model) {
  const criteria = {};
  for (const entry of candidates) {
    criteria[entry.id] = `${entry.kind} ${entry.name}: ${entry.summary}`;
  }
  criteria.none_of_these = 'None of the listed entries does this job; it is genuinely new.';
  return {
    model,
    state: {
      job,
      context:
        'A developer is deciding whether to add a new user-facing surface, helper or dependency, or reuse an existing one. ' +
        'Judge the user job a person is trying to do, not the implementation or the words used. ' +
        'Prefer a surface when the job opens a screen, dialog, pane or sheet; choose an export only when no surface does the job.',
    },
    questions: {
      match: {
        type: 'choice',
        instructions: 'Which existing entry already does this user-facing job?',
        criteria,
      },
    },
  };
}

/** Ask the local OpenCode server; throws with a message safe to print. */
export function askOpencode(body, { runner = resolveOpencode(), timeout = 30000 } = {}) {
  if (!runner) throw new Error('opencode CLI not found (set OPENCODE_BIN or install OpenCode)');
  const args = [
    ...runner.prefix,
    'api',
    '-d',
    JSON.stringify(body),
    'post',
    '/api/experimental/generate/decisions',
  ];
  const r = spawnSync(runner.cmd, args, { encoding: 'utf8', timeout });
  if (r.error) throw new Error(r.error.message);
  if (r.status !== 0) {
    const out = (r.stdout || r.stderr || '').trim();
    throw new Error(out.startsWith('{') ? JSON.parse(out).message ?? out.slice(0, 200) : out.slice(0, 200));
  }
  return JSON.parse(r.stdout).data;
}

/** Normalise either response shape into { model, chosen, probability, probabilities }. */
export function parseDecision(data) {
  const answers = Array.isArray(data.answers)
    ? data.answers
    : Object.entries(data.answers ?? {}).map(([name, answer]) => ({ name, ...answer }));
  const answer = answers.find((a) => a.name === 'match');
  if (!answer || answer.type !== 'choice') throw new Error('unexpected decision response');
  const probabilities = Array.isArray(answer.probabilities)
    ? Object.fromEntries(answer.probabilities.map((p) => [p.value, p.probability]))
    : answer.probabilities ?? {};
  return {
    model: data.model ?? data.native?.opencode?.model ?? null,
    chosen: answer.choice,
    probability: probabilities[answer.choice] ?? answer.confidence ?? 0,
    probabilities,
    cost: data.cost ?? 0,
  };
}

/** Direct HTTP call to a System One endpoint (OpenCode Go or TypeSafe). */
export async function askHttp(body, { endpoint, key, timeout = 30000 } = {}) {
  if (!endpoint) throw new Error('no decision endpoint configured');
  if (!key) throw new Error('no decision API key configured');
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text;
    try {
      const parsed = JSON.parse(text);
      detail = parsed.detail ?? parsed.message ?? text;
    } catch {
      /* keep the raw text */
    }
    throw new Error(`HTTP ${res.status}: ${String(detail).slice(0, 160)}`);
  }
  return JSON.parse(text);
}

/**
 * Try each configured decision model in order, free first, falling through on
 * model-unavailable, rate limit or transport errors. CLI first, then the direct
 * endpoint when a key exists. `deps.buildBody`/`deps.buildHttpBody` override the
 * question while keeping the model cascade and both adapters.
 */
export async function askDecision(job, candidates, cfg = {}, deps = {}) {
  const models =
    deps.models ?? (Array.isArray(cfg.decisionModels) && cfg.decisionModels.length
      ? cfg.decisionModels
      : DEFAULT_DECISION_MODELS);
  const runner = 'runner' in deps ? deps.runner : resolveOpencode();
  const key = 'key' in deps ? deps.key : readKey(cfg);
  const cli = deps.cli ?? askOpencode;
  const http = deps.http ?? askHttp;
  const buildBody = deps.buildBody ?? buildDecisionBody;
  const buildWeb = deps.buildHttpBody ?? buildHttpBody;
  const endpoint = cfg.endpoint ?? DEFAULT_ENDPOINT;
  const errors = [];

  for (const model of models) {
    if (runner) {
      try {
        return parseDecision(await cli(buildBody(job, candidates, model), { runner }));
      } catch (err) {
        errors.push(`${model} via cli: ${err.message}`);
      }
    }
    if (key) {
      try {
        return parseDecision(await http(buildWeb(job, candidates, model), { endpoint, key }));
      } catch (err) {
        errors.push(`${model} via http: ${err.message}`);
      }
    }
  }

  throw new Error(
    errors.length
      ? errors.join(' | ')
      : 'no decision provider: opencode CLI not found or not signed in ' +
          '(`opencode auth login` - no API key is needed when signed in), and no apiKeyEnv/key is set',
  );
}

/** The direct key from the environment or the local override, never printed. */
export function readKey(cfg = {}) {
  const envName = cfg.apiKeyEnv ?? DEFAULT_KEY_ENV;
  return process.env[envName] || cfg.apiKey || '';
}
