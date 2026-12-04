/**
 * Cross-KB topic routing (M3) — decide which knowledge base a topic belongs
 * to BEFORE searching it. Pure local rules, no model involved.
 *
 * Two-stage policy:
 *   1. Explicit topic→kb mapping table («主题映射表»): a flat JSON map kept at
 *      `<workspace>/.study/kb/topic-map.json` (`{ "<topic>": "<kbName>" }`),
 *      managed via setTopicMapping / readTopicMapping. A hit wins outright,
 *      but only when the target KB actually exists in the registry — a dead
 *      entry falls through to stage 2 instead of blackholing the search.
 *   2. Keyword overlap: tokenize the topic with the BM25 tokenizer (same
 *      segmentation as retrieval, reusing src/idx.mjs via the retriever's
 *      exported tokenizeQuery) and score each registered KB on where the
 *      tokens appear: KB name (weight 3), description (2), doc titles (1 per
 *      matching title). Highest score wins; ties resolve alphabetically so
 *      routing stays deterministic.
 *   3. No signal at all → the default KB (isDefault) or the first registered
 *      KB, tagged routedBy:'fallback'. A workspace without any KB throws
 *      NO_KB — callers surface that as a readable error rather than
 *      pretending a route exists.
 *
 * The result always tags HOW it was routed (`routedBy: 'map'|'keyword'|'
 * 'fallback'`) with a human-readable `reason` — plan steps surface these so
 * the「先判主题再定向检索」decision is explainable too.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { listRegistries, kbDocs } from './kb.mjs';
import { tokenizeQuery } from './retriever.mjs';

/** Filename of the topic→kb mapping table inside .study/kb/. */
export const TOPIC_MAP_FILE = 'topic-map.json';

/** Weights for the keyword scoring stage. */
const W_NAME = 3;
const W_DESC = 2;
const W_TITLE = 1;

function mapPath(workspace) {
  return join(workspace, '.study', 'kb', TOPIC_MAP_FILE);
}

function readJsonSafe(p) {
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

/**
 * Read the topic→kb mapping table. Missing or corrupted file → {}.
 */
export function readTopicMapping(workspace) {
  const raw = readJsonSafe(mapPath(workspace));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  // keep only string→string entries
  const map = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) map[k] = v;
  }
  return map;
}

/**
 * Write the topic→kb mapping table (replaces the whole map — entries are
 * few; callers that touch one entry read-modify-write through
 * readTopicMapping first).
 */
export function setTopicMapping(workspace, map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new Error('setTopicMapping: map must be a plain object {topic: kbName}');
  }
  const p = mapPath(workspace);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = join(dirname(p), `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf8');
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch (_) { /* ignore */ }
    renameSync(tmp, p);
  } catch (err) {
    try { unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
  return { ok: true, entries: Object.keys(map).length };
}

// ---------------------------------------------------------------------------
// Routing core
// ---------------------------------------------------------------------------

/** Title of a doc = path minus the .md suffix. */
function docTitle(path) {
  return String(path || '').replace(/\.md$/i, '');
}

/**
 * Route a topic to a KB. Async because the fallback that reads doc lists may
 * hit the filesystem; the signature stays awaitable for future remote
 * registries.
 * @returns {Promise<{kb: string, routedBy: 'map'|'keyword'|'fallback', reason: string}>}
 */
export async function routeTopic(workspace, topic) {
  const kbs = listRegistries(workspace);
  if (kbs.length === 0) {
    const err = new Error(`no knowledge base registered in ${workspace} — create one with study_kb(action:'create') first`);
    err.code = 'NO_KB';
    throw err;
  }

  const nameOf = (k) => k.name;
  const target = (name) => kbs.find((k) => k.name === name);

  // -- stage 1: explicit mapping table --------------------------------------
  const map = readTopicMapping(workspace);
  const mapped = map[topic];
  if (typeof mapped === 'string' && target(mapped)) {
    return { kb: target(mapped).name, routedBy: 'map', reason: '主题映射表指定' };
  }

  // -- stage 2: keyword overlap ---------------------------------------------
  const tokens = tokenizeQuery(topic).filter((t) => t.length > 0);
  if (tokens.length > 0) {
    const scored = kbs.map((kb) => {
      let score = 0;
      const haystackName = (kb.name || '').toLowerCase();
      const haystackDesc = (kb.description || '').toLowerCase();
      let titleHits = 0;
      try {
        for (const doc of kbDocs(workspace, kb.name)) {
          const t = docTitle(doc.path).toLowerCase();
          if (tokens.some((tok) => t.includes(tok))) titleHits++;
        }
      } catch { /* unreadable KB dir scores only on name/description */ }
      for (const tok of tokens) {
        if (haystackName.includes(tok)) score += W_NAME;
        if (haystackDesc.includes(tok)) score += W_DESC;
      }
      score += titleHits * W_TITLE;
      return { kb, score, titleHits };
    });
    const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
    if (best.score > 0) {
      return {
        kb: nameOf(best.kb),
        routedBy: 'keyword',
        reason: `关键词命中（${best.kb.name} 得分 ${best.score}，含 ${best.titleHits} 篇文档标题命中）`,
      };
    }
  }

  // -- stage 3: fallback to the default KB -----------------------------------
  const fallback = kbs.find((k) => k.isDefault) ?? kbs[0];
  return { kb: nameOf(fallback), routedBy: 'fallback', reason: `无主题信号，回退到${fallback.isDefault ? '默认' : '首个已注册'}库` };
}
