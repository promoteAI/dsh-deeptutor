/**
 * Retrieval performance baseline (M2, task item 4).
 *
 * Criterion: retrieve from a 500-document KB with p95 < 200ms, BM25 as the
 * reference implementation. Writes a machine-readable JSON record plus a
 * human-readable markdown note under docs/acceptance/.
 *
 * Run: node tests/perf/retrieval-baseline.mjs
 * Exit: 0 when p95 < 200ms, 1 otherwise.
 */
import { performance } from 'node:perf_hooks';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRetriever, tokenizeQuery } from '../../deeptutor-plugin/src/retriever.mjs';
import { buildIndex, search as bm25Search, attachRawDocs } from '../../deeptutor-plugin/src/idx.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------------------------------------------------------------------------
// Fixture: 500 synthetic docs across study-relevant topics
// ---------------------------------------------------------------------------

const TOPICS = ['勾股定理', '傅里叶变换', '经济增长模型', '细胞分裂', '牛顿定律', '概率分布', '化学反应速率', '光的折射', '数据结构', '机器学习'];

function makeDoc(i) {
  const topic = TOPICS[i % TOPICS.length];
  const filler = [
    `${topic}是本学科的基础内容之一，理解它需要循序渐进。`,
    `例题：设已知条件完备，试运用${topic}的性质推导结论，并检验边界情形。`,
    `常见误区：把${topic}的适用条件与结论混为一谈，导致推导方向错误。`,
    `相关概念：定义、性质、判定、应用四层递进，配合典型例题巩固。`,
    `In addition, international terminology such as theorem, proof and corollary appears throughout the material on ${topic}.`,
  ];
  const paragraphs = [];
  for (let p = 0; p < 20; p++) paragraphs.push(filler[p % filler.length].replace(/推导/g, `推导${i}-${p}`));
  return { path: `doc-${String(i).padStart(3, '0')}.md`, content: paragraphs.join('\n\n') };
}

const DOCS = Array.from({ length: 500 }, (_, i) => makeDoc(i));

// Queries: mix of CJK and Latin, 10 queries per round.
const QUERIES = [
  '勾股定理 直角三角形',
  '傅里叶变换 频域',
  '经济增长 长期模型',
  '细胞分裂 分裂间期',
  '牛顿定律 惯性',
  'probability distribution theorem',
  '化学反应速率 温度',
  '光的折射 折射率',
  '数据结构 二叉树',
  '机器学习 监督学习',
];

// ---------------------------------------------------------------------------
// p95 measurement helper
// ---------------------------------------------------------------------------

function p95(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx];
}

function measure(fn, rounds) {
  const samples = [];
  // warmup: build caches/tokenization so we measure steady-state retrieval
  for (let q = 0; q < QUERIES.length; q++) fn(QUERIES[q]);
  for (let round = 0; round < rounds; round++) {
    for (const q of QUERIES) {
      const t0 = performance.now();
      fn(q);
      samples.push(performance.now() - t0);
    }
  }
  return samples;
}

// ---------------------------------------------------------------------------
// Benchmarks
// ---------------------------------------------------------------------------

const results = { date: new Date().toISOString(), criterion: 'p95 < 200ms @ 500 docs (BM25 reference)', docs: DOCS.length, queries: QUERIES.length, benchmarks: [] };

// BM25 through the retriever interface (callers' path, includes per-call docs)
const retriever = createRetriever('bm25');
const bm25Samples = measure((q) => retriever.search(DOCS, 'bench', q, { k: 10 }), 10);
const bm25P95 = p95(bm25Samples);
results.benchmarks.push({ impl: 'bm25 (retriever interface, cold docs each call)', p95Ms: Number(bm25P95.toFixed(3)), meanMs: Number((bm25Samples.reduce((a, b) => a + b, 0) / bm25Samples.length).toFixed(3)), samples: bm25Samples.length });

// BM25 pre-built index (the classic route: index.json loaded once)
{
  const index = buildIndex(DOCS);
  attachRawDocs(index, DOCS);
  const samples = measure((q) => bm25Search(index, q, 10), 10);
  results.benchmarks.push({ impl: 'bm25 (prebuilt index, legacy direct idx.mjs path)', p95Ms: Number(p95(samples).toFixed(3)), meanMs: Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(3)), samples: samples.length });
}

// Hybrid with a stub embed fn (worst-case hybrid: BM25 + a vector pass) —
// informational; not part of the criterion (BM25 兜底为准).
{
  const hybrid = createRetriever('hybrid');
  const stubEmbed = (text) => {
    const tokens = tokenizeQuery(text);
    const v = new Float64Array(64);
    for (let i = 0; i < tokens.length; i++) v[i % 64] += tokens[i].length;
    return v;
  };
  const samples = measure((q) => hybrid.search(DOCS, 'bench', q, { k: 10, embed: stubEmbed }), 5);
  results.benchmarks.push({ impl: 'hybrid (RRF, stub embed — informational)', p95Ms: Number(p95(samples).toFixed(3)), meanMs: Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(3)), samples: samples.length });
}

// ---------------------------------------------------------------------------
// Verdict + record
// ---------------------------------------------------------------------------

const bm25Row = results.benchmarks[0];
const pass = bm25Row.p95Ms < 200;
results.pass = pass;
results.verdict = pass
  ? `PASS: BM25 p95 ${bm25Row.p95Ms}ms < 200ms over ${bm25Row.samples} queries × ${DOCS.length} docs`
  : `FAIL: BM25 p95 ${bm25Row.p95Ms}ms >= 200ms`;

const outJson = join(ROOT, 'docs', 'acceptance', 'm2-retrieval-baseline.json');
mkdirSync(dirname(outJson), { recursive: true });
writeFileSync(outJson, JSON.stringify(results, null, 2));

const outMd = join(ROOT, 'docs', 'acceptance', 'M2-retrieval-baseline.md');
writeFileSync(
  outMd,
  `# M2 检索性能基线（500 文档，p95 < 200ms）\n\n` +
    `日期：${results.date}\n\n` +
    `判据：单库 ${DOCS.length} 文档检索 p95 < 200ms（BM25 兜底为准）。\n\n` +
    `执行：\`node tests/perf/retrieval-baseline.mjs\`（query 集合 ${QUERIES.length} 条，BM25 走 retriever 接口路径每轮 ${DOCS.length} docs 冷扫描，预建索引路径与 hybrid 路径为参考）。\n\n` +
    `| 实现 | p95 (ms) | mean (ms) | 样本数 |\n| --- | --- | --- | --- |\n` +
    results.benchmarks.map((b) => `| ${b.impl} | ${b.p95Ms} | ${b.meanMs} | ${b.samples} |`).join('\n') +
    `\n\n结论：**${results.verdict}**\n`,
);

console.log(results.verdict);
results.benchmarks.forEach((b) => console.log(`  ${b.impl}: p95=${b.p95Ms}ms mean=${b.meanMs}ms`));
console.log(`  record: ${outJson}`);
process.exit(pass ? 0 : 1);
