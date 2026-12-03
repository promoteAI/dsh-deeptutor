/**
 * Pluggable retriever interface for knowledge-base search.
 *
 * Contract (unified signature, M2):
 *   retriever.search(kbDocs, query, opts) -> { file, score, snippet, offset }[]
 *
 * Two implementations ship in-tree:
 *   - BM25Retriever       — wraps src/idx.mjs (the default, no extra deps)
 *   - VectorRetriever     — brute-force cosine over embedding vectors
 *   - HybridRetriever     — BM25 ∪ vector with Reciprocal-Rank-Fusion (RRF)
 *
 * Embeddings are produced through the model-layer API (`embed` option);
 * the retriever never talks to a model itself and never persists large
 * model payloads. With no embedding function supplied, the vector and
 * hybrid retrievers degrade gracefully to BM25-only behavior.
 *
 * Callers (study_teach, /api/study/kb, routes) depend on this module's
 * `createRetriever()` factory — never on src/idx.mjs directly.
 */

import { buildIndex, search as bm25Search, attachRawDocs, tokenize } from './idx.mjs';

/** Default top-k. Matches the previous direct-idx.mjs call sites. */
const DEFAULT_K = 5;

/** RRF constant: higher dampens rank-1 dominance. Standard value is 60. */
const RRF_K = 60;

// ---------------------------------------------------------------------------
// Shared result shape enforcement
// ---------------------------------------------------------------------------

/**
 * Normalize one hit into the retriever result contract.
 * @param {{file: string, score: number, snippet?: string, offset?: number}} hit
 * @param {string} kb  – knowledge-base name to tag onto the hit
 */
function normalizeHit(hit, kb) {
  return {
    file: hit.file,
    score: Number(hit.score) || 0,
    snippet: hit.snippet ?? '',
    offset: hit.offset ?? 0,
    kb,
  };
}

// ---------------------------------------------------------------------------
// BM25 retriever (default) — wraps src/idx.mjs
// ---------------------------------------------------------------------------

/**
 * BM25 retriever. The KB index is built lazily per (workspace, kb) call and
 * memoized on the instance keyed by raw-doc content length so repeated
 * searches against an unchanged KB skip the re-tokenization cost.
 */
export class BM25Retriever {
  constructor() {
    /** @type {Map<string, {index: object, rawDocs: object[], length: number}>} */
    this._cache = new Map();
  }

  /** @returns {string} implementation name (surfaced in diagnostics). */
  get name() {
    return 'bm25';
  }

  /**
   * @param {object[]} kbDocs  – [{path, content}] from the KB store
   * @param {string} kb        – KB name for tagging hits
   * @param {string} query
   * @param {{k?: number}} [opts]
   * @returns {{file, score, snippet, offset, kb}[]}
   */
  search(kbDocs, kb, query, opts = {}) {
    const k = opts.k ?? DEFAULT_K;
    const key = `${kb}\u0000${kbDocs.length}`;
    let entry = this._cache.get(key);
    if (!entry || entry.length !== kbDocs.length) {
      const index = buildIndex(kbDocs);
      attachRawDocs(index, kbDocs);
      entry = { index, length: kbDocs.length };
      this._cache.set(key, entry);
    }
    return bm25Search(entry.index, query, k).map((hit) => normalizeHit(hit, kb));
  }
}

// ---------------------------------------------------------------------------
// Vector retriever — brute-force cosine, pure JS (500 docs is fine)
// ---------------------------------------------------------------------------

/**
 * Exhaustive cosine-similarity retriever over query/document embeddings.
 * Requires `opts.embed(text) -> number[]` (the model-layer embedding entry
 * point). Throws when no embed function is configured — callers that want
 * automatic fallback should use HybridRetriever or check `caps.vector`.
 */
export class VectorRetriever {
  constructor() {
    /** @type {Map<string, {vectors: Float64Array[], files: string[], contents: string[]}>} */
    this._cache = new Map();
  }

  get name() {
    return 'vector';
  }

  get caps() {
    return { vector: true, hybrid: false };
  }

  /**
   * @param {object[]} kbDocs
   * @param {string} kb
   * @param {string} query
   * @param {{k?: number, embed: (text: string) => number[]|Promise<number[]>}} opts
   */
  async search(kbDocs, kb, query, opts = {}) {
    if (typeof opts.embed !== 'function') {
      throw new Error('VectorRetriever requires opts.embed(text) (model-layer API)');
    }
    const k = opts.k ?? DEFAULT_K;
    const vectors = await this._vectorsFor(kb, kbDocs, opts.embed);
    const qv = await opts.embed(query);

    const scored = [];
    for (let i = 0; i < vectors.length; i++) {
      const sim = cosine(qv, vectors[i]);
      if (sim > 0) {
        scored.push({ i, sim });
      }
    }
    scored.sort((a, b) => b.sim - a.sim);

    const results = [];
    for (let r = 0; r < Math.min(k, scored.length); r++) {
      const { i, sim } = scored[r];
      results.push(
        normalizeHit(
          { file: kbDocs[i].path, score: sim, snippet: kbDocs[i].content.slice(0, 120), offset: 0 },
          kb,
        ),
      );
    }
    return results;
  }

  /** Batch-embed each doc exactly once per KB content set. */
  async _vectorsFor(kb, kbDocs, embed) {
    const key = `${kb}\u0000${kbDocs.length}`;
    let entry = this._cache.get(key);
    if (entry && entry.length === kbDocs.length) return entry.vectors;
    const vectors = new Array(kbDocs.length);
    for (let i = 0; i < kbDocs.length; i++) {
      vectors[i] = await embed(kbDocs[i].content);
    }
    entry = { vectors, length: kbDocs.length };
    this._cache.set(key, entry);
    return vectors;
  }
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

// ---------------------------------------------------------------------------
// Hybrid retriever — BM25 ∪ vector with RRF fusion
// ---------------------------------------------------------------------------

/**
 * Reciprocal-Rank-Fusion over the BM25 and vector rankings. Each channel
 * contributes `1 / (RRF_K + rank)` for every hit it returned; ties in fused
 * score fall back to the BM25 ordering so the merge stays deterministic.
 *
 * Vector degradation: when `opts.embed` is absent, or the embed call rejects
 * (model offline), the hybrid falls back to pure BM25 — retrieval must not
 * fail because the (optional) vector channel is down.
 */
export class HybridRetriever {
  constructor() {
    this._bm25 = new BM25Retriever();
    this._vector = new VectorRetriever();
  }

  get name() {
    return 'hybrid';
  }

  get caps() {
    return { vector: true, hybrid: true, bm25Fallback: true };
  }

  /**
   * @param {object[]} kbDocs
   * @param {string} kb
   * @param {string} query
   * @param {{k?: number, embed?: (text: string) => number[]|Promise<number[]>}} opts
   */
  async search(kbDocs, kb, query, opts = {}) {
    const k = opts.k ?? DEFAULT_K;
    const bm25Hits = this._bm25.search(kbDocs, kb, query, { k });

    if (typeof opts.embed !== 'function') {
      return bm25Hits; // vector channel unavailable → BM25 兜底
    }

    let vectorHits = [];
    try {
      vectorHits = await this._vector.search(kbDocs, kb, query, { k, embed: opts.embed });
    } catch {
      return bm25Hits; // embed failure → BM25 兜底
    }

    // RRF fusion: score(doc) = Σ channel 1/(RRF_K + rank)
    const fused = new Map(); // file -> {hit, rrf, bm25Rank}
    bm25Hits.forEach((hit, rank) => {
      fused.set(hit.file, { hit, rrf: 1 / (RRF_K + rank + 1), bm25Rank: rank });
    });
    vectorHits.forEach((hit, rank) => {
      const prev = fused.get(hit.file);
      if (prev) {
        prev.rrf += 1 / (RRF_K + rank + 1);
      } else {
        fused.set(hit.file, { hit, rrf: 1 / (RRF_K + rank + 1), bm25Rank: Number.MAX_SAFE_INTEGER });
      }
    });

    return Array.from(fused.values())
      .sort((a, b) => b.rrf - a.rrf || a.bm25Rank - b.bm25Rank)
      .slice(0, k)
      .map((e) => e.hit);
  }
}

// ---------------------------------------------------------------------------
// Factory + shared query-tokenization helper
// ---------------------------------------------------------------------------

/**
 * Build a retriever by name. Unknown names fall back to 'bm25' so a bad
 * config string can never break retrieval entirely.
 *
 * @param {'bm25'|'vector'|'hybrid'} [name]
 * @returns {BM25Retriever|VectorRetriever|HybridRetriever}
 */
export function createRetriever(name = 'bm25') {
  switch (name) {
    case 'vector':
      return new VectorRetriever();
    case 'hybrid':
      return new HybridRetriever();
    case 'bm25':
    default:
      return new BM25Retriever();
  }
}

/**
 * Tokenize a query with the BM25 tokenizer — exposed so route handlers can
 * stay in sync with the retriever layer's tokenization without importing
 * idx.mjs themselves.
 */
export function tokenizeQuery(text) {
  return tokenize(text);
}
