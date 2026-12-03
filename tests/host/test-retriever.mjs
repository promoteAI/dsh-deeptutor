/**
 * Unit tests for the pluggable retriever interface (M2).
 * Run: node --test tests/host/test-retriever.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  BM25Retriever,
  VectorRetriever,
  HybridRetriever,
  createRetriever,
  tokenizeQuery,
} from '../../deeptutor-plugin/src/retriever.mjs';
import { tokenize } from '../../deeptutor-plugin/src/idx.mjs';

const DOCS = [
  { path: 'gougu.md', content: '勾股定理：直角三角形两直角边 a、b 与斜边 c 满足 a^2+b^2=c^2。常用勾股数有 3-4-5、5-12-13。' },
  { path: 'fourier.md', content: 'Fourier transform converts signals between time and frequency domains.' },
  { path: 'pythagoras.md', content: 'The Pythagorean theorem states that in a right triangle the square of the hypotenuse equals the sum of squares of the other two sides.' },
];

describe('BM25Retriever', () => {
  test('returns hits in the unified result contract shape', () => {
    const r = new BM25Retriever();
    const hits = r.search(DOCS, '物理', '勾股', { k: 3 });
    assert.ok(hits.length > 0);
    for (const h of hits) {
      assert.equal(typeof h.file, 'string');
      assert.equal(typeof h.score, 'number');
      assert.equal(typeof h.snippet, 'string');
      assert.equal(typeof h.offset, 'number');
      assert.equal(h.kb, '物理');
    }
  });

  test('top hit is the matching document', () => {
    const r = new BM25Retriever();
    const hits = r.search(DOCS, '物理', '勾股', { k: 3 });
    assert.equal(hits[0].file, 'gougu.md');
  });

  test('no matching docs yields empty list (evidence never fabricated)', () => {
    const r = new BM25Retriever();
    const hits = r.search(DOCS, '物理', '量子纠缠超导', { k: 3 });
    assert.deepEqual(hits, []);
  });

  test('k limits result count', () => {
    const r = new BM25Retriever();
    const hits = r.search(DOCS, '物理', 'theorem 定理', { k: 1 });
    assert.ok(hits.length <= 1);
  });

  test('name is bm25', () => {
    assert.equal(new BM25Retriever().name, 'bm25');
  });
});

describe('VectorRetriever', () => {
  // Deterministic fake embedder: maps a few seed words to unit vectors.
  function fakeEmbed(text) {
    const dims = [0, 0, 0];
    if (/勾股|直角/.test(text)) dims[0] = 1;
    if (/fourier|frequency/i.test(text)) dims[1] = 1;
    if (/pythagorean|hypotenuse/i.test(text)) dims[2] = 1;
    return dims;
  }

  test('requires an embed function', async () => {
    const r = new VectorRetriever();
    await assert.rejects(() => r.search(DOCS, 'kb', 'q', {}), /embed/);
  });

  test('ranks by cosine similarity under the same contract', async () => {
    const r = new VectorRetriever();
    const hits = await r.search(DOCS, '物理', '勾股直角', { k: 3, embed: fakeEmbed });
    assert.ok(hits.length > 0);
    assert.equal(hits[0].file, 'gougu.md');
    assert.equal(hits[0].kb, '物理');
    assert.ok(hits[0].score > 0 && hits[0].score <= 1);
  });

  test('name is vector', () => {
    assert.equal(new VectorRetriever().name, 'vector');
  });
});

describe('HybridRetriever (RRF fusion)', () => {
  function fakeEmbed(text) {
    const dims = [0, 0];
    if (/勾股|直角/.test(text)) dims[0] = 1;
    if (/fourier/i.test(text)) dims[1] = 1;
    return dims;
  }

  test('fuses both channels: a doc only the vector channel finds still surfaces', async () => {
    // Doc 1 (fourier) matches the embed dims, but not the BM25 query below.
    const r = new HybridRetriever();
    const hits = await r.search(DOCS, '物理', '-frequency words fourier', { k: 3, embed: fakeEmbed });
    const files = hits.map((h) => h.file);
    assert.ok(files.includes('fourier.md'), `expected fourier.md in ${JSON.stringify(files)}`);
  });

  test('a doc appearing in both channels outranks single-channel docs', async () => {
    const r = new HybridRetriever();
    const hits = await r.search(DOCS, '物理', '勾股 直角', { k: 3, embed: fakeEmbed });
    assert.equal(hits[0].file, 'gougu.md'); // BM25 rank 1 + vector rank 1 → highest RRF
  });

  test('no embed fn → pure BM25 fallback (vector channel optional)', async () => {
    const r = new HybridRetriever();
    const hits = await r.search(DOCS, '物理', '勾股', { k: 3 });
    assert.equal(hits[0].file, 'gougu.md');
  });

  test('embed throwing → BM25 fallback instead of retrieval failure', async () => {
    const r = new HybridRetriever();
    const hits = await r.search(DOCS, '物理', '勾股', {
      k: 3,
      embed: () => { throw new Error('model offline'); },
    });
    assert.equal(hits[0].file, 'gougu.md');
  });

  test('name is hybrid', () => {
    assert.equal(new HybridRetriever().name, 'hybrid');
  });
});

describe('createRetriever factory', () => {
  test('bm25 | vector | hybrid produce the right classes', () => {
    assert.ok(createRetriever('bm25') instanceof BM25Retriever);
    assert.ok(createRetriever('vector') instanceof VectorRetriever);
    assert.ok(createRetriever('hybrid') instanceof HybridRetriever);
  });

  test('default is bm25; unknown names fall back to bm25', () => {
    assert.ok(createRetriever() instanceof BM25Retriever);
    assert.ok(createRetriever('nonsense') instanceof BM25Retriever);
  });

  test('swap keeps the unified search signature (pluggability contract)', async () => {
    for (const name of ['bm25', 'vector', 'hybrid']) {
      const r = createRetriever(name);
      const opts = name === 'bm25' ? { k: 2 } : { k: 2, embed: () => [1, 0] };
      const hits = await r.search(DOCS, 'kb', '勾股', opts);
      assert.ok(Array.isArray(hits), `${name} returned an array`);
      for (const h of hits) assert.deepEqual(Object.keys(h).sort(), ['file', 'kb', 'offset', 'score', 'snippet']);
    }
  });
});

describe('tokenizeQuery', () => {
  test('matches the underlying BM25 tokenizer', () => {
    assert.deepEqual(tokenizeQuery('勾股 theorem'), tokenize('勾股 theorem'));
  });
});
