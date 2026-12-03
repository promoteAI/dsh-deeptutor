# M2 检索性能基线（500 文档，p95 < 200ms）

日期：2026-12-03T09:20:04.624Z

判据：单库 500 文档检索 p95 < 200ms（BM25 兜底为准）。

执行：`node tests/perf/retrieval-baseline.mjs`（query 集合 10 条，BM25 走 retriever 接口路径每轮 500 docs 冷扫描，预建索引路径与 hybrid 路径为参考）。

| 实现 | p95 (ms) | mean (ms) | 样本数 |
| --- | --- | --- | --- |
| bm25 (retriever interface, cold docs each call) | 7.915 | 5.423 | 100 |
| bm25 (prebuilt index, legacy direct idx.mjs path) | 8.817 | 6.212 | 100 |
| hybrid (RRF, stub embed — informational) | 7.259 | 5.353 | 50 |

结论：**PASS: BM25 p95 7.915ms < 200ms over 100 queries × 500 docs**
