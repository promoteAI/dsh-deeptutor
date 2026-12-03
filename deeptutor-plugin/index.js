/**
 * Host half of the Pure-JS Study Mode plugin for @local/deeptutor.
 *
 * A self-contained pure-JS study-mode plugin. Zero Python dependency — all
 * tutoring capabilities are local tools that drive knowledge retrieval, quiz
 * generation, and spaced-repetition wrong-answer notebook management.
 *
 * Tools:
 *   - study_teach(concept, {kb?, depth?})  — retrieve KB evidence and explain
 *   - study_quiz(topic, {count?, difficulty?, kb?}) — return config confirmation
 *   - study_kb(action, {kb?, query?, title?, content?}) — KB CRUD
 *   - study_review() — read last graded result
 *
 * HTTP routes (registered via connection.fetch.register with DSH
 * ConnectionFetchRoute objects: { path, methods, requestBody, fetch }):
 *   - GET  /api/study/health
 *   - GET/POST /api/study/wrong-answers
 *   - POST /api/study/grade
 *   - GET/POST /api/study/kb
 *
 * Workspace: `.study/` data lives under the user-session workspace resolved
 * from ctx.get('workspaceRegistry') (list()[0].path), not the harness cwd.
 * Routes honor an optional ?workspaceId=/body.workspaceId selector and answer
 * 503 {error:'workspace-unavailable'} when no workspace can be resolved.
 */

import { join, dirname } from 'node:path';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  listRegistries,
  createRegistry,
  deleteRegistry,
  addDoc,
  searchDocs,
  readDoc,
  readIndex,
  setRetriever,
  getRetriever,
} from './src/kb.mjs';
import {
  readWrongAnswers,
  markMastered,
  schedulePractice,
  addWrongAnswer,
  gradedAnswer,
  dueToday,
  saveLastGrade,
  getLastGrade,
} from './src/wa.mjs';
import { validateQuiz } from './src/quiz-schema.mjs';
import {
  dualWriteWrongAnswer,
  dualWriteGrade,
  syncKbRegistryFromJSON,
  dualWriteKbDoc,
} from './src/dualwrite.mjs';
import { recordOutcome, recordOutcomes, topicScores, masteryTrend, readMastery } from './src/mastery.mjs';
import { buildTodayPlan, currentTopicMapping } from './src/planner.mjs';
import { routeTopic, readTopicMapping, setTopicMapping, TOPIC_MAP_FILE } from './src/topicroute.mjs';
// M4: per-workspace write serialization + session isolation helpers.
// Every read-modify-write route body runs inside withWorkspaceLock so two
// concurrent requests on the same workspace strictly serialize instead of
// losing updates (last-writer-wins); different workspaces keep running in
// parallel. resolveWorkspaceDir re-checks containment so no route handler
// can touch a path outside its resolved workspace.
import { withWorkspaceLock } from './src/queue.mjs';
import { resolveWorkspaceDir } from './src/sessions.mjs';
import * as store from './src/store.mjs';

/** Host services this plugin needs (workspaceRegistry resolves the session workspace). */
export const inject = ['tools', 'systemPrompt', 'connection', 'workspaceRegistry'];

const PKG_DIR = dirname(fileURLToPath(import.meta.url));

/** Position of the capability section (distinct from the persona suffix at 10200). */
const SECTION_ORDER = 10201;

/**
 * Workspace directory resolved once at apply() from the workspace registry
 * (fallback: DSH_WORKSPACE, then process.cwd()). Tool execute() reads this at
 * call time; route handlers re-resolve per request so a ?workspaceId= can pick
 * another registered workspace.
 */
let WORKSPACE = null;

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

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

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Fetch-shaped HTTP helpers (Request -> Response)
// ---------------------------------------------------------------------------

/** JSON Response with the plugin's standard headers. */
function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** Read a JSON request body; empty or invalid bodies resolve to {}. */
async function readBody(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Wrap a fetch handler so any throw becomes a JSON 500 error response. */
function wrap(handler) {
  return async (request) => {
    try {
      return await handler(request);
    } catch (err) {
      return json(500, { error: true, message: err?.message || String(err) });
    }
  };
}

// ---------------------------------------------------------------------------
// Workspace resolution (contract: user-session workspace, not process cwd)
// ---------------------------------------------------------------------------

/** Snapshot the workspace registry list; [] when the registry is unavailable. */
function workspaceList(ctx) {
  try {
    const reg = ctx.get?.('workspaceRegistry');
    return reg?.list?.() ?? [];
  } catch {
    return [];
  }
}

/**
 * Resolve the workspace directory one request should act on: an explicit
 * ?workspaceId=/body.workspaceId match first, then the first registered
 * workspace. A genuinely empty/unreadable registry yields null so the handler
 * answers 503 workspace-unavailable (routes never fall back to the cwd).
 *
 * M4 isolation rule: an EXPLICIT id that is not registered yields null as
 * well — silently serving the first workspace would cross session data
 * (the exact bug M4 exists to prevent). Unknown sessions must be created
 * by the host registry first (the demo server creates per-request via its
 * own session endpoints; the DSH host assigns them per conversation).
 */
function resolveRequestWorkspace(ctx, request, body) {
  const list = workspaceList(ctx);
  let id;
  try {
    id = new URL(request.url).searchParams.get('workspaceId') || undefined;
  } catch { id = undefined; }
  if (!id && body && typeof body.workspaceId === 'string') id = body.workspaceId;
  if (id !== undefined) {
    const match = list.find((w) => w.id === id);
    if (match?.path) return match.path;
    return null; // explicit id but no such session — never fall back
  }
  return list[0]?.path ?? null;
}

/** Error Response for the no-workspace case. */
function workspaceUnavailable() {
  return json(503, { error: 'workspace-unavailable' });
}

/** Non-null workspace for tool execute(); throws a readable failure otherwise. */
function toolWorkspace() {
  if (!WORKSPACE) throw new Error('workspace-unavailable: no session workspace is registered');
  return WORKSPACE;
}

// ---------------------------------------------------------------------------
// study_teach — concept explanation with optional KB evidence
// ---------------------------------------------------------------------------

const studyTeach = {
  name: 'study_teach',
  description:
    'Explain a concept to the learner. If a knowledge base (kb) is provided, ' +
    'search it with BM25 for relevant evidence; the returned sources ' +
    '(kb + file + snippet + score) MUST be cited in the explanation and ' +
    'surfaced as dashboard sources. ' +
    'Structure the output as: core conclusion → derivation steps → comparison table → common pitfalls.',
  parameters: {
    type: 'object',
    properties: {
      concept: { type: 'string', description: 'The concept or topic to explain.' },
      kb: { type: 'string', description: 'Optional knowledge base name to search for evidence.' },
      route: {
        type: 'boolean',
        description: 'Cross-KB协同: when kb is omitted, route the concept to a KB by local rules first.',
      },
      depth: {
        type: 'string',
        enum: ['brief', 'normal', 'deep'],
        description: 'Explanation depth. Default: normal.',
      },
    },
    required: ['concept'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        concept: { type: 'string' },
        content: { type: 'string' },
        depth: { type: 'string' },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kb: { type: 'string' },
              file: { type: 'string' },
              snippet: { type: 'string' },
              score: { type: 'number' },
            },
          },
        },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  async execute(args) {
    const workspace = toolWorkspace();
    const concept = args.concept || '';
    const depth = args.depth || 'normal';
    let kb = args.kb;
    let routed = null;

    // M3 多库协同: no kb specified + route:true → local topic routing decides
    // which KB the evidence comes from (explicit map wins, then keywords).
    if (!kb && args.route === true) {
      try {
        routed = await routeTopic(workspace, concept);
        kb = routed.kb;
      } catch (err) {
        if (err?.code !== 'NO_KB') throw err;
        // no KB registered — proceed without evidence, as when kb is omitted
      }
    }

    let evidence = [];
    let content = '';

    if (kb) {
      const results = await searchDocs(workspace, kb, concept, depth === 'deep' ? 10 : 5);
      evidence = results.map((r) => ({
        kb,
        file: r.file,
        snippet: r.snippet,
        score: r.score,
      }));
    }

    // Tag every evidence entry with the KB so the agent can surface human-readable
    // sources aligned with the dashboard "来源" column.
    const taggedEvidence = evidence.map((e) => ({ ...e, kb }));

    if (depth === 'brief') {
      content = taggedEvidence.length > 0
        ? taggedEvidence.map((e) => `[${e.kb}] ${e.file}: ${e.snippet}`).join('\n')
        : `暂无知识库 "${kb}" 的来源摘要，请基于通用知识简要讲解 "${concept}"。`;
    } else {
      content = taggedEvidence.length > 0
        ? `来源文档（来自知识库 "${kb}"）：\n${taggedEvidence.map((e, i) => `--- 来源 ${i + 1}：${e.kb}/${e.file}（score=${e.score.toFixed(4)}) ---\n${e.snippet}`).join('\n\n')}`
        : `未指定知识库或知识库 "${kb}" 中未找到与 "${concept}" 相关的来源证据。请基于你的通用知识进行讲解。`;
    }

    const out = {
      ok: true,
      concept,
      content,
      evidence,
      depth,
    };
    if (routed) out.routed = routed; // {kb, routedBy, reason} — explainable routing
    return out;
  },
};

// ---------------------------------------------------------------------------
// study_quiz — return quiz config (questions are generated by the model)
// ---------------------------------------------------------------------------

const studyQuiz = {
  name: 'study_quiz',
  description:
    'Confirm quiz parameters for topic-based MCQ generation. This tool does NOT ' +
    'generate questions itself — the agent generates them and presents them via ' +
    'a deeptutor-quiz fence. Returns a validated config that the agent uses as ' +
    'a contract before generating questions.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'The topic to quiz on.' },
      count: {
        type: 'integer',
        description: 'Number of questions (1–20). Default: 5.',
      },
      difficulty: {
        type: 'string',
        enum: ['easy', 'medium', 'hard', 'mixed'],
        description: 'Difficulty level. Default: medium.',
      },
      kb: { type: 'string', description: 'Optional knowledge base to ground questions in.' },
    },
    required: ['topic'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        params: {
          type: 'object',
          properties: {
            topic: { type: 'string' },
            count: { type: 'integer' },
            difficulty: { type: 'string' },
            kb: { type: 'string' },
          },
        },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  async execute(args) {
    const count = clampInt(args.count, 1, 20, 5);
    const difficulty = ['easy', 'medium', 'hard', 'mixed'].includes(args.difficulty)
      ? args.difficulty
      : 'medium';
    return {
      ok: true,
      params: {
        topic: args.topic || '',
        count,
        difficulty,
        kb: args.kb || null,
      },
    };
  },
};

// ---------------------------------------------------------------------------
// study_kb — knowledge-base CRUD dispatcher
// ---------------------------------------------------------------------------

const studyKb = {
  name: 'study_kb',
  description:
    'Manage the study knowledge base: list KBs, create, delete, add documents, ' +
    'search, read documents, and route a topic across KBs. Actions: list, ' +
    'create, delete, add, search, file, routeTopic. With routeTopic (or ' +
    'search + route:true) the topic is routed by LOCAL rules first and ' +
    'evidence comes from the routed KB only.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'create', 'delete', 'add', 'search', 'file', 'routeTopic'],
        description: 'KB operation to perform.',
      },
      kb: { type: 'string', description: 'Knowledge base name (required for create/delete/add/search/file).' },
      query: { type: 'string', description: 'Search query (required for search).' },
      title: { type: 'string', description: 'Document title (required for add).' },
      content: { type: 'string', description: 'Document Markdown content (required for add).' },
      description: { type: 'string', description: 'KB description (used with create).' },
      k: { type: 'integer', description: 'Max search results (default: 5).' },
      file: { type: 'string', description: 'Filename slug (required for file action).' },
      route: {
        type: 'boolean',
        description: 'search only: route the query topic to a KB automatically (cross-KB协同).',
      },
      lookup: { type: 'string', description: 'routeTopic only: the topic to route.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        action: { type: 'string' },
        data: { type: 'object' },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  async execute(args) {
    const workspace = toolWorkspace();
    const action = args.action;
    const kb = args.kb || '';
    switch (action) {
      case 'list': {
        const items = listRegistries(workspace);
        return { ok: true, action, data: { knowledgeBases: items } };
      }
      case 'create': {
        const result = createRegistry(workspace, kb, args.description || '');
        return { ok: true, action, data: result };
      }
      case 'delete': {
        const result = deleteRegistry(workspace, kb);
        return { ok: true, action, data: result };
      }
      case 'add': {
        if (!kb) return { ok: false, action, error: 'kb is required for add' };
        if (!args.title) return { ok: false, action, error: 'title is required for add' };
        const result = addDoc(workspace, kb, args.title, args.content || '');
        return { ok: true, action, data: result };
      }
      case 'search': {
        if (!args.query) return { ok: false, action, error: 'query is required for search' };
        if (args.route === true) {
          // M3 多库协同：先判主题（本地规则）再定向检索；命中库随结果返回。
          const r = await routeTopic(workspace, args.query);
          const results = await searchDocs(workspace, r.kb, args.query, args.k || 5);
          return { ok: true, action, data: { query: args.query, routed: r, results } };
        }
        if (!kb) return { ok: false, action, error: 'kb is required for search (or pass route:true for cross-KB)' };
        const results = await searchDocs(workspace, kb, args.query, args.k || 5);
        return { ok: true, action, data: { query: args.query, results } };
      }
      case 'routeTopic': {
        if (!args.lookup) return { ok: false, action, error: 'lookup is required for routeTopic' };
        const r = await routeTopic(workspace, args.lookup);
        return { ok: true, action, data: { topic: args.lookup, ...r } };
      }
      case 'file': {
        if (!kb) return { ok: false, action, error: 'kb is required for file' };
        if (!args.file) return { ok: false, action, error: 'file is required for file' };
        const doc = readDoc(workspace, kb, args.file);
        return { ok: true, action, data: doc };
      }
      default:
        return { ok: false, action, error: `unknown action: ${action}` };
    }
  },
};

// ---------------------------------------------------------------------------
// study_review — read last graded quiz result
// ---------------------------------------------------------------------------

const studyReview = {
  name: 'study_review',
  description:
    'Read the most recent quiz grading result. Call this after the user submits ' +
    'answers to a quiz so the agent can summarize scores, highlight wrong items, ' +
    'and produce a deeptutor-dashboard fence with real data.',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        lastGrade: {
          type: 'object',
          properties: {
            score: { type: 'number' },
            total: { type: 'number' },
            wrongCount: { type: 'number' },
            wrongItems: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  question: { type: 'string' },
                  userAnswer: { type: 'number' },
                  correctAnswer: { type: 'string' },
                  explanation: { type: 'string' },
                },
              },
            },
          },
        },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  async execute() {
    const workspace = toolWorkspace();
    const grade = getLastGrade(workspace);
    if (!grade) return { ok: true, lastGrade: null };
    // 统一错题解析文案格式：「正确答案：<X>；解析：<explanation>」。
    // 模型据此转述时保持同一句式，避免每轮生成的解析风格漂移。
    return {
      ok: true,
      lastGrade: {
        score: grade.score ?? 0,
        total: grade.total ?? 0,
        wrongCount: grade.wrongCount ?? 0,
        wrongItems: (grade.perQuestion || [])
          .filter((q) => !q.correct)
          .slice(0, 3)
          .map((q) => ({
            id: q.id,
            question: q.stem,
            userAnswer: q.userAnswer,
            correctAnswer: q.correctAnswer,
            explanation: q.explanation,
            review:
              `正确答案：${q.correctAnswer || '（缺失）'}；解析：${(q.explanation || '（缺失）').trim()}`,
          })),
      },
    };
  },
};

// ---------------------------------------------------------------------------
// study_plan — today's explainable study plan (M3, local planner)
// ---------------------------------------------------------------------------

const studyPlan = {
  name: 'study_plan',
  description:
    'Generate today\'s study plan (讲解 → 出题 → 复习 sequence) from LOCAL data: ' +
    'the wrong-answer notebook, topic mastery (.study/mastery.json) and real KB ' +
    'retrieval. Every step carries an explainable reason citing real wrong-item ' +
    'ids, mastery values and KB sources — never invent data the plan does not ' +
    'include. Present the plan in a deeptutor-dashboard fence plan section, ' +
    'preserving each step\'s reason text.',
  parameters: {
    type: 'object',
    properties: {
      teachCount: { type: 'integer', description: 'Max teach steps (0–5). Default: 2.' },
      quizCount: { type: 'integer', description: 'Max quiz topics (0–5). Default: 2.' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        plan: { type: 'object' },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  async execute(args) {
    const workspace = toolWorkspace();
    const teachCount = clampInt(args.teachCount, 0, 5, 2);
    const quizCount = clampInt(args.quizCount, 0, 5, 2);
    try {
      const plan = await buildTodayPlan(workspace, { teachCount, quizCount });
      return { ok: true, plan };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  },
};

// ---------------------------------------------------------------------------
// study_mastery — read the topic-level mastery model (M3)
// ---------------------------------------------------------------------------

const studyMastery = {
  name: 'study_mastery',
  description:
    'Read topic-level mastery scores (ELO-lite, locally computed) and the ' +
    'mastery trend curve. Use it to ground dashboard mastery values and the ' +
    'masteryTrend field in REAL local numbers — never fabricate a percentage.',
  parameters: {
    type: 'object',
    properties: {
      topics: {
        type: 'array',
        items: { type: 'string' },
        description: 'Restrict to these topics. Default: all recorded topics.',
      },
      includeTrend: { type: 'boolean', description: 'Include the per-outcome trend points. Default: false.' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        scores: { type: 'array', items: { type: 'object' } },
        trend: { type: 'array', items: { type: 'object' } },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  async execute(args) {
    const workspace = toolWorkspace();
    try {
      const topics = Array.isArray(args.topics) ? args.topics.filter((t) => typeof t === 'string') : undefined;
      const scores = topicScores(workspace, topics);
      const out = { ok: true, scores };
      if (args.includeTrend) out.trend = masteryTrend(workspace, { topics: topics ?? undefined });
      return out;
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  },
};

// ---------------------------------------------------------------------------
// System prompt section
// ---------------------------------------------------------------------------

const CAPABILITY_SECTION = `## Study mode (pure-JS)

This workspace runs in **Study Mode**. When the user asks for tutoring, practice,
quiz, review, or any form of learning support, prefer the \`study_*\` tools over
improvising from memory.

**Tools available:**
- \`study_teach(concept, {kb?, depth?})\` — explain a concept grounded in the
  knowledge base via BM25 retrieval. Returns tagged sources
  ({kb, file, snippet, score}) that MUST be cited in your explanation —
  attribute each claim to its source as \`[kb/file]\`, and surface the same
  file names in the dashboard "sources" field.
- \`study_quiz(topic, {count?, difficulty?, kb?})\` — confirm quiz parameters.
  After calling this, generate 4-option MCQs and present them inside a
  \\\`deeptutor-quiz\\\` code fence. The fence schema:
  \`\`\`json
  {
    "topic": "...",
    "questions": [
      {
        "id": "q-001",
        "stem": "...",
        "options": ["A", "B", "C", "D"],
        "correctIndex": 0,
        "explanation": "..."
      }
    ]
  }
  \`\`\`
  Each question needs a non-empty id, stem and explanation, exactly 4
  non-empty option strings, and correctIndex in [0,3]. Submissions that fail
  this strict schema are rejected with HTTP 400 and a structured issues list
  (after one automatic retry) — read the issues, fix the questions and
  resubmit.
- \`study_kb(action, ...)\` — manage knowledge bases (list/create/delete/add/search/file).
  \`search\` also accepts \`route:true\`: the topic is routed to a KB by LOCAL
  rules first (explicit topic-map table, then keyword overlap), and evidence
  comes from the routed KB only — cite it as \`[routed-kb/file]\`.
- \`study_review()\` — read the latest quiz grade so you can summarize results.
- \`study_plan(teachCount?, quizCount?)\` — today's explainable plan
  (讲解→出题→复习). Each step comes with a reason citing real wrong-item ids,
  mastery values and KB sources — quote the reasons verbatim in your plan.
- \`study_mastery(topics?, includeTrend?)\` — real topic mastery scores
  (ELO-lite local model). Use these numbers for the dashboard mastery field;
  never fabricate a percentage.

**Rules (铁律):**
1. Quiz questions MUST be presented via a \\\`deeptutor-quiz\\\` fence — never just
   in chat text.
2. Grading happens through the \\\`/api/study/grade\\\` HTTP route (called by the
   client after the user submits), not by the model. The agent should call
   \`study_review()\` after grading to pick up real scores.
3. Wrong answers are automatically written to the wrong-answer notebook
   (\`.study/wrong-answers.json\`). Spaced-repetition intervals are managed
   server-side — do not invent interval logic.
4. Never fabricate mastery scores, gap counts, or dashboard data. Only use
   real results from \`study_review()\` or the grade route.
5. One \\\`deeptutor-dashboard\\\` fence per turn, filled only with actual run data.
   Shape: overview (string), mastery (0–100 number), status
   ("learning"|"review"|"assessment"), gaps [{title, detail, priority}],
   plan [{step, detail, done, reason}], question {stem, options, answerIndex,
   explanation}, flashcards [{front, back}], nextActions [string],
   sources [string], masteryTrend [{date, value, topic}] (M3, optional —
   read real points from \`study_mastery(topics, includeTrend)\`). Plan steps
   MUST carry \`reason\` quoting the cite text from \`study_plan\` verbatim.
   Never drop or rename existing fields; M3 fields are additive.
6. Do NOT use \`deeptutor_run\` or any CLI call — this plugin is now pure-JS and
   has no Python dependency.
`;

// ---------------------------------------------------------------------------
// HTTP routes (DSH ConnectionFetchRoute objects)
// ---------------------------------------------------------------------------

/**
 * Register the four study routes. Each route is one
 * { path, methods, requestBody, fetch } object; the handler receives a WHATWG
 * Request and returns a WHATWG Response. Registration of one failing route is
 * logged and does not take the tools or the other routes down.
 */
function registerRoutes(ctx) {
  const fetchRegistry = ctx.connection?.fetch;
  if (!fetchRegistry?.register) return;

  const routes = [
    // GET /api/study/health — .study/ writability probe.
    {
      path: '/api/study/health',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        const workspace = resolveRequestWorkspace(ctx, request, null);
        if (!workspace) return workspaceUnavailable();
        const studyDir = join(workspace, '.study');
        let writeable = false;
        try {
          mkdirSync(studyDir, { recursive: true });
          const testFile = join(studyDir, `.write-test-${Date.now()}`);
          writeFileSync(testFile, 'ok');
          unlinkSync(testFile);
          writeable = true;
        } catch (_) { /* ignore */ }

        // M4 readiness components — each answers ready/degraded independently:
        //   liveness   process alive (the handler itself ran); never gates the
        //              orchestrator restart decision on storage trouble.
        //   storage    .study/ exists AND a probe file round-trips (write+delete).
        //   sqlite     study.db migrated (or JSON-only fallback, which is a
        //              supported mode, not a failure: reason reported, ready=true).
        //   index      every registered KB's inverted index is loadable and the
        //              raw doc count matches the index's numDocs — a KB whose
        //              index.json is missing/corrupt/stale reads degraded.
        const storage = { ready: writeable, studyDir };
        if (!writeable) storage.reason = 'write probe failed on .study/';

        let sqlite = { ready: true, mode: store.storeExists?.(workspace) ? 'sqlite' : 'json-only' };
        try {
          const dbReady = store.storeReadiness(workspace);
          sqlite = { ready: dbReady.ready, mode: dbReady.mode, schemaVersion: dbReady.schemaVersion };
          if (dbReady.reason) sqlite.reason = dbReady.reason;
          if (!dbReady.ready) sqlite.reason = dbReady.reason || 'sqlite not ready';
        } catch (err) {
          sqlite = { ready: false, mode: 'unavailable', reason: err?.message || String(err) };
        }

        const kbs = [];
        let indexed = 0;
        let indexReady = true;
        try {
          for (const kb of listRegistries(workspace)) {
            const info = { kb: kb.name, docs: kb.docCount };
            try {
              const idx = readIndex(workspace, kb.name);
              if (!idx || typeof idx.numDocs !== 'number') {
                // A KB with zero docs legitimately has no index yet.
                if (kb.docCount > 0) { info.ready = false; info.reason = 'index missing'; indexReady = false; }
                else info.ready = true;
              } else if (idx.numDocs !== kb.docCount) {
                info.ready = false;
                info.reason = `index stale (${idx.numDocs} indexed vs ${kb.docCount} raw docs)`;
                indexReady = false;
              } else {
                info.ready = true;
                indexed++;
              }
            } catch (err) {
              info.ready = false;
              info.reason = err?.message || 'index unreadable';
              indexReady = false;
            }
            kbs.push(info);
          }
        } catch (_) { /* registry unreadable — kb entries degrade, readiness too */ indexReady = false; }

        const components = {
          liveness: { ready: true }, // the handler executed — the process answers
          storage,
          sqlite,
          index: { ready: indexReady, kbs, indexed },
        };
        const readiness = storage.ready && sqlite.ready && indexReady;

        // Backwards-compatible flat fields (writeable/ok/studyDir/retriever)
        // keep the round-6 contract for every existing consumer; the M4
        // grouped view rides along additively.
        return json(readiness ? 200 : 503, {
          writeable,
          studyDir,
          ok: readiness,
          retriever: getRetriever(),
          liveness: { ok: true, uptimeSec: Math.round(process.uptime()) },
          readiness: { ok: readiness, components },
        });
      }),
    },
    // GET  /api/study/wrong-answers — list all; ?due=1 returns only due items.
    // POST /api/study/wrong-answers — mastered | practice | answer.
    {
      path: '/api/study/wrong-answers',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        if (request.method === 'POST') {
          const body = await readBody(request);
          const workspace = resolveRequestWorkspace(ctx, request, body);
          if (!workspace) return workspaceUnavailable();
          const action = body.action;
          if (!action) throw new Error('action is required');

          // M4: the read-modify-write actions serialize per workspace so
          // concurrent redos/grade/practice calls cannot interleave and
          // loose updates in wrong-answers.json.
          return withWorkspaceLock(workspace, async () => {
            switch (action) {
              case 'mastered': {
                if (!body.id) throw new Error('id is required for mastered');
                return json(200, markMastered(workspace, body.id));
              }
              case 'practice': {
                if (!body.id) throw new Error('id is required for practice');
                return json(200, schedulePractice(workspace, body.id));
              }
              case 'answer': {
                if (!body.id) throw new Error('id is required for answer');
                const all = readWrongAnswers(workspace);
                const item = all?.items?.find((it) => it.id === body.id);
                if (!item) throw new Error(`Item ${body.id} not found`);
                const correct = body.answer === item.correctIndex;
                const result = gradedAnswer(workspace, body.id, correct);
                // M3: redo outcomes also move the topic mastery (source: 'redo').
                try {
                  recordOutcome(workspace, (item.topic || '').trim() || '未分组', correct, { source: 'redo' });
                } catch (_) { /* best-effort like grade-route mastery updates */ }
                return json(200, {
                  ...result,
                  questionId: body.id,
                  correct,
                  expectedAnswer: item.correctIndex,
                });
              }
              default:
                throw new Error(`unknown action: ${action}`);
            }
          });
        }

        const workspace = resolveRequestWorkspace(ctx, request, null);
        if (!workspace) return workspaceUnavailable();
        const url = new URL(request.url, 'http://localhost');
        const dueOnly = url.searchParams.get('due') === '1';
        const topicFilter = url.searchParams.get('topic') || undefined;
        const all = readWrongAnswers(workspace);
        const items = dueOnly
          ? dueToday(workspace, topicFilter ? { topic: topicFilter } : {})
          : (topicFilter ? all.items.filter((it) => it.topic.includes(topicFilter)) : all.items);
        return json(200, { workspace, items, version: all.version, count: items.length });
      }),
    },
    // POST /api/study/grade — grade a quiz submission ({questions, userAnswers}).
    {
      path: '/api/study/grade',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        const body = await readBody(request);
        const workspace = resolveRequestWorkspace(ctx, request, body);
        if (!workspace) return workspaceUnavailable();

        let payload = body.quiz ?? body;
        // Strict schema validation with one automatic retry. The retry only
        // applies mechanical, semantics-preserving repairs (e.g. synthesizing
        // a missing question id) reported by validateQuiz. Any issue that
        // would change quiz meaning (option count, correctIndex range,
        // missing stem/explanation/topic) is never auto-fixed: the caller
        // must regenerate a conforming payload, and the route answers 400
        // with the structured issues list instead of grading malformed input.
        let attempt = 0;
        let validated = null;
        while (attempt < 2) {
          attempt++;
          validated = validateQuiz(payload);
          if (validated.ok) break;
          if (attempt >= 2) break;
          // Retry ONLY when every issue is mechanically repairable; anything
          // semantic (option count, correctIndex range, empty required
          // fields) must not be "fixed" silently — fail with the issues list.
          if (validated.repairableIssues.length === 0 || validated.repairableIssues.length !== validated.issues.length) break;
          payload = { ...payload, questions: validated.normalized.questions };
        }

        if (!validated || !validated.ok) {
          return json(400, {
            ok: false,
            error: 'quiz-schema-validation-failed',
            issues: validated?.issues ?? ['unknown validation error'],
            message: ` Quiz 输出未通过 schema 强校验（${validated?.issues?.length ?? 0} 项不合格）。` +
              `请检查每个题目的 stem、options（4 项非空）、correctIndex ∈ [0,3]、explanation 必填。`,
          });
        }

        const questions = validated.normalized.questions;
        const quizTopic = validated.normalized.topic || '';
        const userAnswers = body.userAnswers || {}; // { [questionId]: selectedIndex }
        if (questions.length === 0) throw new Error('questions array is required');

        // M4: pure computation first (validation, per-question scoring), then
        // ONE locked section for every write the grade performs — wrong-item
        // notebook, mastery batch, last-grade summary and the SQLite mirrors.
        // Concurrent grades on the same workspace queue here instead of
        // interleaving their read-modify-write cycles.
        return withWorkspaceLock(workspace, () => {
        const perQuestion = [];
        const wrongItems = [];
        let score = 0;

        for (const q of questions) {
          const qId = q.id || `q-${perQuestion.length}`;
          const selected = userAnswers[qId];
          const correctIndex = q.correctIndex;
          const isCorrect = selected === correctIndex;
          if (isCorrect) score++;

          perQuestion.push({
            id: qId,
            stem: q.stem,
            topic: q.topic || '',
            correct: isCorrect,
            userAnswer: selected,
            correctAnswer: q.options?.[correctIndex] || '',
            explanation: q.explanation || '',
          });

          if (!isCorrect) {
            wrongItems.push({
              id: qId,
              topic: q.topic || quizTopic || '',
              question: q.stem,
              options: q.options?.slice(0, 4) || ['', '', '', ''],
              correctIndex,
              userAnswer: selected,
              correctAnswer: q.options?.[correctIndex] || '',
              explanation: q.explanation || '',
            });
          }
        }

        const total = questions.length;
        const wrongCount = total - score;
        const gradeResult = { score, total, wrongCount, perQuestion, wrongItems };

        // Write each wrong item to the notebook.
        for (const item of wrongItems) {
          try { addWrongAnswer(workspace, item); } catch (_) { /* ignore individual failures */ }
          // M2 dual-write: mirror the item into SQLite (best-effort; JSON
          // remains the source of truth during the verification period).
          try { dualWriteWrongAnswer(workspace, item); } catch (_) { /* diagnostics only */ }
        }

        // M3: update topic-level mastery (pure local ELO-lite, one batched
        // write for the whole quiz). Every graded question moves its topic —
        // correct and wrong alike — so mastery reflects practice, not just
        // failure. Failures never break the grade flow (instrumented via
        // masteryUpdated in the response for tests/diagnostics).
        let masteryUpdated = 0;
        try {
          const res = recordOutcomes(
            workspace,
            perQuestion.map((q) => (q.topic || '').trim() || '未分组'),
            perQuestion.map((q) => q.correct),
          );
          masteryUpdated = res?.applied ?? 0;
        } catch (_) { /* mastery is an auxiliary signal; grades stay authoritative */ }

        // Save summary for study_review.
        saveLastGrade(workspace, gradeResult);
        // M2 dual-write: append the grade into SQLite grade_history.
        try { dualWriteGrade(workspace, gradeResult); } catch (_) { /* diagnostics only */ }

        return json(200, { ...gradeResult, masteryUpdated });
        }); // end withWorkspaceLock(grade writes)
      }),
    },
    // GET  /api/study/kb — list KBs; ?docs=&kb= lists docs; ?file=&kb= reads a
    //      file; ?search=&kb= runs BM25 retrieval.
    // POST /api/study/kb — create | delete | setDefault | add.
    {
      path: '/api/study/kb',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        if (request.method === 'POST') {
          const body = await readBody(request);
          const workspace = resolveRequestWorkspace(ctx, request, body);
          if (!workspace) return workspaceUnavailable();
          const action = body.action;
          const kb = body.kb || '';

          // M4: registry/doc writes and the index rebuild serialize per
          // workspace; reads (search) stay outside the lock only when they
          // are pure reads — the switch's write cases queue, search does not.
          return withWorkspaceLock(workspace, async () => {
            switch (action) {
              case 'create': {
                if (!kb) throw new Error('kb name is required');
                const result = createRegistry(workspace, kb, body.description || '');
                try { syncKbRegistryFromJSON(workspace); } catch (_) { /* diagnostics only */ }
                return json(200, { ok: true, action, data: result });
              }
              case 'delete': {
                if (!kb) throw new Error('kb name is required');
                const result = deleteRegistry(workspace, kb);
                try { syncKbRegistryFromJSON(workspace); } catch (_) { /* diagnostics only */ }
                return json(200, { ok: true, action, data: result });
              }
              case 'setDefault': {
                if (!kb) throw new Error('kb name is required');
                const reg = readJsonSafe(join(workspace, '.study', 'kb', 'kb_registry.json'));
                if (!reg) throw new Error('No registry found');
                if (!reg.knowledgeBases.some((k) => k.name === sanitizeName(kb))) {
                  throw new Error(`KB "${kb}" not found`);
                }
                reg.knowledgeBases = reg.knowledgeBases.map((k) => ({
                  ...k,
                  isDefault: k.name === sanitizeName(kb),
                }));
                writeJsonAtomic(join(workspace, '.study', 'kb', 'kb_registry.json'), reg);
                return json(200, { ok: true, action, data: { kb: sanitizeName(kb) } });
              }
              case 'add': {
                if (!kb) throw new Error('kb name is required');
                if (!body.title) throw new Error('title is required');
                const result = addDoc(workspace, kb, body.title, body.content || '');
                try {
                  dualWriteKbDoc(workspace, kb, result.slug, { title: body.title });
                  syncKbRegistryFromJSON(workspace);
                } catch (_) { /* diagnostics only */ }
                return json(200, { ok: true, action, data: result });
              }
              case 'search': {
                if (body.route === true || !kb) {
                  // M3 多库协同：先判主题（本地路由）再定向检索
                  const query = body.query || '';
                  const r = await routeTopic(workspace, query);
                  const results = await searchDocs(workspace, r.kb, query, 10);
                  return json(200, { ok: true, action, data: { kb: r.kb, query, routed: r, results } });
                }
                const query = body.query || '';
                const results = await searchDocs(workspace, kb, query, 10);
                return json(200, { ok: true, action, data: { kb, query, results } });
              }
              default:
                throw new Error(`unknown action: ${action}`);
            }
          });
        }

        const workspace = resolveRequestWorkspace(ctx, request, null);
        if (!workspace) return workspaceUnavailable();
        const url = new URL(request.url, 'http://localhost');
        const docsParam = url.searchParams.get('docs');
        const fileParam = url.searchParams.get('file');
        const searchParam = url.searchParams.get('search');
        const kbParam = url.searchParams.get('kb');
        const routeParam = url.searchParams.get('route');

        // M3 多库协同: ?route=<topic> — route first, then search the routed KB.
        if (routeParam) {
          const r = await routeTopic(workspace, routeParam);
          const results = await searchDocs(workspace, r.kb, routeParam, 10);
          return json(200, { topic: routeParam, routed: r, kb: r.kb, query: routeParam, results });
        }
        if (docsParam && kbParam) {
          // List docs in a KB.
          const rawD = join(workspace, '.study', 'kb', sanitizeName(kbParam), 'raw');
          if (!existsSync(rawD)) throw new Error(`KB "${kbParam}" not found`);
          const files = readdirSync(rawD).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''));
          return json(200, { kb: kbParam, files });
        }
        if (searchParam && kbParam) {
          // BM25 retrieval inside one KB.
          const results = await searchDocs(workspace, kbParam, searchParam, 10);
          return json(200, { kb: kbParam, query: searchParam, results });
        }
        if (fileParam && kbParam) {
          // Read a single document.
          const doc = readDoc(workspace, kbParam, fileParam);
          return json(200, { kb: kbParam, file: fileParam, ...doc });
        }
        return json(200, { knowledgeBases: listRegistries(workspace) });
      }),
    },
    // GET /api/study/plan — today's explainable plan (M3 local planner).
    {
      path: '/api/study/plan',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        const body = request.method === 'POST' ? await readBody(request) : null;
        const workspace = resolveRequestWorkspace(ctx, request, body);
        if (!workspace) return workspaceUnavailable();
        const url = new URL(request.url, 'http://localhost');
        const teachCount = clampInt(url.searchParams.get('teachCount'), 0, 5, 2);
        const quizCount = clampInt(url.searchParams.get('quizCount'), 0, 5, 2);
        const plan = await buildTodayPlan(workspace, { teachCount, quizCount });
        return json(200, { ok: true, ...plan });
      }),
    },
    // GET /api/study/mastery — topic scores + optional trend (M3).
    {
      path: '/api/study/mastery',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        const workspace = resolveRequestWorkspace(ctx, request, null);
        if (!workspace) return workspaceUnavailable();
        const url = new URL(request.url, 'http://localhost');
        const topicsParam = (url.searchParams.get('topics') || '').split(',').map((t) => t.trim()).filter(Boolean);
        const topics = topicsParam.length > 0 ? topicsParam : undefined;
        const scores = topicScores(workspace, topics);
        const out = { ok: true, scores };
        if (url.searchParams.get('trend') === '1') {
          out.trend = masteryTrend(workspace, { topics });
        }
        return json(200, out);
      }),
    },
    // GET /api/study/topic-map — read | write the topic→kb mapping table (M3).
    {
      path: '/api/study/topic-map',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        // read the body ONCE — a second readBody on the same Request yields {}
        const body = request.method === 'POST' ? await readBody(request) : null;
        const workspace = resolveRequestWorkspace(ctx, request, body);
        if (!workspace) return workspaceUnavailable();
        if (request.method === 'GET') {
          return json(200, { ok: true, file: TOPIC_MAP_FILE, mapping: readTopicMapping(workspace) });
        }
        if (body.action === 'route' && typeof body.topic === 'string') {
          const r = await routeTopic(workspace, body.topic);
          return json(200, { ok: true, topic: body.topic, ...r });
        }
        // default: replace the mapping table wholesale (M4: locked — the
        // mapping write must not interleave with concurrent kb/grader writes)
        const mapping = body.mapping && typeof body.mapping === 'object' && !Array.isArray(body.mapping)
          ? body.mapping
          : null;
        if (!mapping) throw new Error('mapping object is required (or use {action:"route", topic:"..."})');
        return withWorkspaceLock(workspace, () => {
          const result = setTopicMapping(workspace, mapping);
          return json(200, { ok: true, ...result, file: TOPIC_MAP_FILE });
        });
      }),
    },
  ];
  for (const route of routes) {
    try {
      fetchRegistry.register(route);
    } catch (err) {
      // One bad route (e.g. a duplicate path owned by another plugin) must not
      // take the tools or the remaining routes down.
      console.error(`[deeptutor-study] failed to register route ${route.path}:`, err?.message || err);
    }
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clampInt(value, min, max, fallback) {
  // null (URL param absent) and undefined (tool arg omitted) mean "not
  // provided" — Number(null) would coerce to 0 and silently override the
  // fallback, so they must resolve to it instead.
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeName(name) {
  if (!name) return '';
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100);
}

// ---------------------------------------------------------------------------
// apply — the plugin entry point
// ---------------------------------------------------------------------------

export function apply(ctx) {
  // Resolve the user-session workspace from the workspace registry. The first
  // registered workspace is the plugin's primary data root; routes may still
  // pick another one per request via ?workspaceId=/body.workspaceId.
  const list = workspaceList(ctx);
  WORKSPACE = list[0]?.path ?? process.env.DSH_WORKSPACE ?? process.cwd();

  // Register tools.
  ctx.tools.register(studyTeach);
  ctx.tools.register(studyQuiz);
  ctx.tools.register(studyKb);
  ctx.tools.register(studyReview);
  ctx.tools.register(studyPlan);
  ctx.tools.register(studyMastery);

  // Register system prompt section.
  ctx.systemPrompt.section({
    name: 'deeptutor:study-mode',
    order: SECTION_ORDER,
    interpolate: false,
    text: () => CAPABILITY_SECTION,
  });

  // Register HTTP routes (if the connection service is available).
  if (ctx.connection && ctx.connection.fetch) {
    registerRoutes(ctx);
  }

  // Log startup confirmation (non-fatal).
  ctx.effect(() => {
    console.log(`[deeptutor-study] plugin loaded, workspace=${WORKSPACE}`);
    console.log(`[deeptutor-study] retriever=${getRetriever()}`);
  }, 'deeptutor:study:startup');
}
