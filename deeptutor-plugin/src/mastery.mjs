/**
 * Topic-level mastery model (M3) — ELO-lite, pure JS, local only.
 *
 * The wrong-answer notebook's `mastered` stays a per-item binary (schema v2,
 * untouched). This module adds an INDEPENDENT per-topic score in
 * `<workspace>/.study/mastery.json` (its own file — no wrong-answer field
 * is added, removed, or reinterpreted).
 *
 * Formula (locally recomputable; unit tests re-derive each value inline):
 *   start    = 50           — a topic the learner never answered starts here
 *   K        = 20           — learning rate (points per update at E=0.5)
 *   E        = mastery/100  — expected correct rate
 *   correct: mastery += max(1, round(K * (1 - E)))
 *   wrong:   mastery -= max(1, round(K * E))
 *   clamped to [0, 100]; mastery.json stores integers only.
 *
 * The minimum step of max(1, …) is what makes long streaks actually reach
 * the bounds: plain round(K*E) has fixed points (e.g. 2 → round(0.4)=0 →
 * stuck at 2 forever), which would leave weak topics permanently visible.
 *
 * Update policy — where outcomes come from (both call sites are local):
 *   - /api/study/grade           → one outcome per question, tagged `grade`
 *   - /api/study/wrong-answers
 *     {action:'answer'} (redo)  → one outcome, tagged `redo`
 * No model is consulted: the update is a pure function of (mastery, correct).
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';

const VERSION = 1;
const DATA_FILE = 'mastery.json';

/** Learning rate (points per update at E=0.5). */
export const K = 20;
/** Mastery a topic starts from before any outcome is recorded. */
export const START = 50;
/** Hard bounds of the score. */
export const MIN = 0;
export const MAX = 100;

// ---------------------------------------------------------------------------
// File helpers (same atomic tmp+rename pattern as wa.mjs / kb.mjs)
// ---------------------------------------------------------------------------

function studyRoot(workspace) {
  return join(workspace, '.study');
}

/** Path of the mastery data file (exported for tests and diagnostics). */
export function masteryFile(workspace) {
  return join(studyRoot(workspace), DATA_FILE);
}

function nowISO() {
  return new Date().toISOString();
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null; // corrupted file behaves like a missing one; next write resets it
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = join(dirname(filePath), `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    try {
      if (existsSync(filePath)) unlinkSync(filePath);
    } catch (_) { /* ignore */ }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch (_) { /* ignore */ }
    throw err;
  }
}

function ensureData(workspace) {
  let data = readJsonSafe(masteryFile(workspace));
  if (!data || data.version !== VERSION || typeof data.topics !== 'object' || data.topics === null) {
    data = { version: VERSION, topics: {}, history: [] };
    writeJsonAtomic(masteryFile(workspace), data);
  }
  if (!Array.isArray(data.history)) data.history = [];
  return data;
}

/**
 * Read the raw mastery envelope ({version, topics, history}), creating the
 * file on first access. Exported for tools/routes/tests that need the whole
 * store; prefer topicScores/masteryTrend for readouts.
 */
export function readMastery(workspace) {
  const data = ensureData(workspace);
  return { version: data.version, topics: { ...data.topics }, history: data.history.slice() };
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

/** Clamp an integer mastery into [MIN, MAX]. */
function clampScore(v) {
  return Math.max(MIN, Math.min(MAX, v));
}

/** One ELO-lite step. Pure function of (mastery, correct) — trivially recomputable. */
function applyStep(mastery, correct) {
  const e = mastery / 100;
  const delta = correct
    ? Math.max(1, Math.round(K * (1 - e)))
    : Math.max(1, Math.round(K * e));
  return clampScore(mastery + (correct ? delta : -delta));
}

/** Effective score of a topic — stored value, or START when never answered. */
function scoreOf(data, topic) {
  const rec = data.topics[topic];
  return rec && typeof rec.mastery === 'number' ? rec.mastery : START;
}

/**
 * Apply one outcome for a topic.
 * @param {string} workspace
 * @param {string} topic
 * @param {boolean} correct
 * @param {{at?: string, source?: string}} [opts]  `at` overrides the timestamp
 *   (tests); `source` tags where the outcome came from ('grade' | 'redo').
 */
export function recordOutcome(workspace, topic, correct, opts = {}) {
  if (typeof topic !== 'string' || !topic.trim()) return null;
  const data = ensureData(workspace);
  const before = scoreOf(data, topic);
  const after = applyStep(before, correct);
  const at = opts.at || nowISO();
  const source = opts.source === 'redo' ? 'redo' : 'grade';

  const rec = data.topics[topic] || { mastery: START, updates: 0, updatedAt: at };
  rec.mastery = after;
  rec.updates = (rec.updates || 0) + 1;
  rec.updatedAt = at;
  data.topics[topic] = rec;

  data.history.push({ topic, at, before, after, correct: !!correct, source });
  // history is the audit trail the trend curve reads back; keep it bounded —
  // the tail (latest 2000 rows) is what a local study log realistically needs.
  if (data.history.length > 2000) data.history = data.history.slice(-2000);

  writeJsonAtomic(masteryFile(workspace), data);
  return { topic, before, after, correct, source, at };
}

/**
 * Apply several outcomes in one read-modify-write (grade route: one call per
 * question, one disk write for the whole quiz). Order is preserved; a topic
 * appearing several times steps through each outcome sequentially.
 * @param {string} workspace
 * @param {string[]} topics
 * @param {boolean[]} outcomes  — same length as topics
 * @returns {{applied: number}}
 */
export function recordOutcomes(workspace, topics, outcomes) {
  if (!Array.isArray(topics) || !Array.isArray(outcomes) || topics.length !== outcomes.length) {
    throw new Error('recordOutcomes: topics and outcomes must be same-length arrays');
  }
  const data = ensureData(workspace);
  const at = nowISO();
  for (let i = 0; i < topics.length; i++) {
    const topic = topics[i];
    if (typeof topic !== 'string' || !topic.trim()) continue;
    const correct = !!outcomes[i];
    const before = scoreOf(data, topic);
    const after = applyStep(before, correct);

    const rec = data.topics[topic] || { mastery: START, updates: 0, updatedAt: at };
    rec.mastery = after;
    rec.updates = (rec.updates || 0) + 1;
    rec.updatedAt = at;
    data.topics[topic] = rec;

    data.history.push({ topic, at, before, after, correct, source: 'grade' });
  }
  if (data.history.length > 2000) data.history = data.history.slice(-2000);
  writeJsonAtomic(masteryFile(workspace), data);
  return { applied: topics.length };
}

// ---------------------------------------------------------------------------
// Readouts
// ---------------------------------------------------------------------------

/**
 * Topic score rows for planner/dashboard use.
 * @param {string} workspace
 * @param {string[]} [topics]  – restrict to these topics (virtual START rows
 *   included for keywords never answered); default: every recorded topic.
 * @returns {{topic: string, mastery: number, updates: number, updatedAt: string|null}[]}
 *   sorted ascending by mastery (weakest first).
 */
export function topicScores(workspace, topics) {
  const data = ensureData(workspace);
  const names = Array.isArray(topics) && topics.length > 0 ? [...new Set(topics)] : Object.keys(data.topics);
  return names
    .map((topic) => {
      const rec = data.topics[topic];
      return {
        topic,
        mastery: rec && typeof rec.mastery === 'number' ? rec.mastery : START,
        updates: rec?.updates ?? 0,
        updatedAt: rec?.updatedAt ?? null,
      };
    })
    .sort((a, b) => a.mastery - b.mastery || a.topic.localeCompare(b.topic));
}

/**
 * Mastery trend points for the dashboard curve, read from the persisted
 * history (chronological, one point per recorded outcome).
 * @param {string} workspace
 * @param {{topics?: string[], lastPerTopic?: number}} [opts]
 * @returns {{date: string, value: number, topic: string, correct: boolean}[]}
 */
export function masteryTrend(workspace, opts = {}) {
  const data = ensureData(workspace);
  const want = Array.isArray(opts.topics) && opts.topics.length > 0 ? new Set(opts.topics) : null;
  const lastPerTopic = Number.isInteger(opts.lastPerTopic) && opts.lastPerTopic > 0 ? opts.lastPerTopic : null;

  let rows = data.history;
  if (want) rows = rows.filter((h) => want.has(h.topic));
  if (lastPerTopic) {
    // keep only the latest N rows per topic — walk backwards, first sight wins
    const seen = new Map();
    const kept = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const n = seen.get(rows[i].topic) ?? 0;
      if (n < lastPerTopic) {
        kept.push(rows[i]);
        seen.set(rows[i].topic, n + 1);
      }
    }
    rows = kept.reverse();
  }
  return rows.map((h) => ({
    date: h.at,
    value: h.after,
    topic: h.topic,
    correct: !!h.correct,
  }));
}

/**
 * Reset all mastery data for the workspace (rollback/exports helper).
 * Returns previous item/topic counts for reporting.
 */
export function resetMastery(workspace) {
  const data = ensureData(workspace);
  const topics = Object.keys(data.topics).length;
  const history = data.history.length;
  writeJsonAtomic(masteryFile(workspace), { version: VERSION, topics: {}, history: [] });
  return { ok: true, topics, history };
}
