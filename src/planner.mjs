/**
 * Daily study planner (M3) — turns dashboard data into an explainable
 * 「讲解 → 出题 → 复习」 sequence. Pure local JS over three real data
 * sources; no model is consulted at plan time (quizzing itself still goes
 * through the model — the planner only decides WHAT to do and WHY).
 *
 * Data sources (all local):
 *   1. wrong-answer notebook (.study/wrong-answers.json, schema v2 untouched):
 *      wrong items per topic, due items (dueAt ≤ now), total wrongness.
 *   2. topic mastery (.study/mastery.json via src/mastery.mjs): weak topics
 *      the notebook has never seen still get planned (virtual START=50 rows).
 *   3. KB registry + BM25 retrieval (via src/kb.mjs): teach steps cite REAL
 *      snippets from the KB the cross-KB router (src/topicroute.mjs) picked.
 *
 * Explainability contract (the exit criterion): every step carries
 *   reason            – one human-readable sentence citing real numbers
 *   basis.mastery     – the topic's current mastery (real value or START)
 *   basis.wrongCount  – notebook wrong items for the topic (real count)
 *   basis.dueCount    – of those, due today (real count)
 *   basis.wrongItemIds– the actual wrong-answer ids cited by this step
 *   basis.sources     – (teach only) actual retrieval hits {kb,file,score,snippet}
 *   basis.kb/routedBy – (teach only) which KB the router picked and why
 *
 * Sequencing rule: for each topic weakness the intended lesson flow is
 * 讲解 (teach) → 出题 (quiz) → 复习 (review). Topics are ordered weakest
 * first (mastery ascending), and a due review of an existing wrong item is
 * always included even when the topic scores high (spaced repetition wins).
 */

import { dueToday, readWrongAnswers } from './wa.mjs';
import { topicScores, readMastery, START } from './mastery.mjs';
import { routeTopic, readTopicMapping } from './topicroute.mjs';
import { searchDocs } from './kb.mjs';

/** Topics recorded in mastery.json (helper local to the planner). */
function readMasteryTopics(workspace) {
  return readMastery(workspace).topics;
}

/** Teach steps per plan (dashboard plan bar renders up to 8 entries). */
const DEFAULT_TEACH_COUNT = 2;
const DEFAULT_QUIZ_COUNT = 2;

/**
 * Build today's plan.
 * @param {string} workspace
 * @param {{teachCount?: number, quizCount?: number}} [opts]
 * @returns {Promise<{date: string, generatedAt: string, note: string,
 *   steps: {step:'teach'|'quiz'|'review', topic: string, priority:'high'|'medium'|'low',
 *           reason: string, detail: string, basis: object}[]}>}
 */
export async function buildTodayPlan(workspace, opts = {}) {
  const teachCount = Math.max(0, Math.min(5, opts.teachCount ?? DEFAULT_TEACH_COUNT));
  const quizCount = Math.max(0, Math.min(5, opts.quizCount ?? DEFAULT_QUIZ_COUNT));

  const now = new Date();
  const generatedAt = now.toISOString();
  const date = generatedAt.slice(0, 10);

  // -- gather real data -------------------------------------------------------
  const notebook = readWrongAnswers(workspace);
  const items = Array.isArray(notebook?.items) ? notebook.items : [];
  const due = dueToday(workspace); // unmastered + dueAt ≤ now

  const byTopic = new Map(); // topic -> wrongItem[]
  for (const it of items) {
    const t = (it.topic || '').trim() || '未分组';
    if (!byTopic.has(t)) byTopic.set(t, []);
    byTopic.get(t).push(it);
  }
  const dueByTopic = new Map();
  for (const it of due) {
    const t = (it.topic || '').trim() || '未分组';
    dueByTopic.set(t, (dueByTopic.get(t) ?? 0) + 1);
  }

  const topics = [...byTopic.keys()];
  // planner universe = notebook topics ∪ topics with mastery history
  // (a mastery-only topic has no wrong items but still deserves teach slots)
  const allTopics = [... new Set([...topics, ...Object.keys(readMasteryTopics(workspace))])];
  const scores = topicScores(workspace, allTopics.length ? allTopics : undefined);

  const steps = [];

  // -- teach: one step per weakest topic (mastery < 70), weakest first;
  // mastery-only topics (no wrong items) compete equally — mastery is the
  // weakness signal the「今日计划」is built on.
  const weak = scores
    .filter((s) => s.mastery < 70)
    .sort((a, b) => a.mastery - b.mastery || a.topic.localeCompare(b.topic));
  const teachTopics = weak.slice(0, teachCount);

  // -- quiz topics: topics with any wrong items (weakest first), then due review
  const quizTopics = scores
    .filter((s) => (byTopic.get(s.topic)?.length ?? 0) > 0)
    .slice(0, quizCount);

  const hasData = topics.length > 0 || scores.some((s) => s.updates > 0);
  const note = !hasData
    ? '暂无学习数据：先出题判分或讲解一个主题，明天这里会出现可解释的学习计划。'
    : `今日计划按掌握度升序排列（最弱优先），覆盖 ${topics.length} 个有错题记录的主题。`;

  for (const s of teachTopics) {
    const topic = s.topic;
    const wrongItems = byTopic.get(topic) ?? [];
    const dueCount = dueByTopic.get(topic) ?? 0;
    const basis = {
      mastery: s.mastery,
      wrongCount: wrongItems.length,
      dueCount,
      wrongItemIds: wrongItems.map((w) => w.id),
      sources: [],
      kb: null,
      routedBy: null,
    };
    let reason =
      wrongItems.length > 0
        ? `掌握度 ${s.mastery}/100，${wrongItems.length} 道错题 (${wrongItems.slice(0, 3).map((w) => w.id).join('、')})`
        : `掌握度 ${s.mastery}/100（新主题，默认起点 ${START}）`;
    if (dueCount > 0) reason += `，${dueCount} 道今日到期`;

    // cross-KB routing BEFORE retrieval (先判主题再定向检索) — teach 引用
    // 只来自路由命中的那个库。
    let detail = `先讲解「${topic}」的核心概念与常见误区`;
    try {
      const r = await routeTopic(workspace, topic);
      basis.kb = r.kb;
      basis.routedBy = r.routedBy;
      const hits = await searchDocs(workspace, r.kb, topic, 2);
      basis.sources = hits.map((h) => ({ kb: h.kb ?? r.kb, file: h.file, score: h.score, snippet: h.snippet }));
      if (basis.sources.length > 0) {
        const src = basis.sources[0];
        detail = `先讲解「${topic}」，引用 ${r.kb}/${src.file}`;
        reason += `；讲解引用来自 ${r.kb}（${r.reason}）`;
      } else {
        reason += `；路由到 ${r.kb}（${r.reason}），该库暂无相关文档，讲解将回退通用知识`;
      }
    } catch (err) {
      if (err?.code !== 'NO_KB') {
        reason += '；知识库检索不可用，讲解将回退通用知识';
      } else {
        reason += '；尚无知识库，讲解将回退通用知识';
      }
    }

    steps.push({ step: 'teach', topic, priority: s.mastery < 40 ? 'high' : 'medium', reason, detail, basis });
  }

  for (const s of quizTopics) {
    const topic = s.topic;
    const wrongItems = byTopic.get(topic) ?? [];
    const basis = {
      mastery: s.mastery,
      wrongCount: wrongItems.length,
      dueCount: dueByTopic.get(topic) ?? 0,
      wrongItemIds: wrongItems.map((w) => w.id),
    };
    const reason =
      `围绕「${topic}」出题：掌握度 ${s.mastery}/100，` +
      `${wrongItems.length} 道历史错题 (${wrongItems.slice(0, 3).map((w) => w.id).join('、')})` +
      (wrongItems.length > 3 ? ' 等' : '');
    const detail = `针对「${topic}」出一组新题（出题仍由模型按 deeptutor-quiz 围栏生成）`;
    steps.push({ step: 'quiz', topic, priority: s.mastery < 40 ? 'high' : 'medium', reason, detail, basis });
  }

  // -- review: one step per topic that has due items (spaced repetition) ------
  const reviewTopics = [...dueByTopic.keys()];
  for (const topic of reviewTopics) {
    const dueItems = due.filter((it) => ((it.topic || '').trim() || '未分组') === topic);
    const basis = {
      mastery: scores.find((s) => s.topic === topic)?.mastery ?? START,
      wrongCount: (byTopic.get(topic) ?? []).length,
      dueCount: dueItems.length,
      wrongItemIds: dueItems.map((w) => w.id),
    };
    const reason =
      `间隔复习到期：${dueItems.length} 道题今日到期 (${basis.wrongItemIds.slice(0, 3).join('、')})` +
      `，答错重置 1 天间隔，答对进阶`;
    const detail = `完成「${topic}」的到期错题（可在错题本页面重做）`;
    steps.push({ step: 'review', topic, priority: 'high', reason, detail, basis });
  }

  return { date, generatedAt, note, steps };
}

/**
 * Read the current topic mapping (pass-through for tools/routes that surface
 * the routing table without importing topicroute directly).
 */
export function currentTopicMapping(workspace) {
  return readTopicMapping(workspace);
}
