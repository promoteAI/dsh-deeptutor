# Pure-JS Study Mode

A self-contained study-mode plugin for DeepSeek Harness, built in **pure
JavaScript** (Node ESM on the host, a plain module-loader artifact on the
client). It ports the study loop of [DeepTutor](https://github.com/HKUDS/DeepTutor)
— explain → quiz → grade → wrong-answer notebook → knowledge base — without
connecting to the DeepTutor runtime: no pip, no CLI, no Python, no downloads.
Content production (explanations, question authoring) is done by the DSH
session model; the plugin itself owns retrieval, grading, and memory.

## What you get

- **Four `study_*` agent tools** (registered globally by the plugin row, so
  every agent has them; the 学习模式 preset additionally focuses the persona on
  them):
  - `study_teach(concept, {kb?, depth?})` — BM25 retrieval over a knowledge
    base; returns evidence snippets (file, snippet, score) for a structured
    explanation.
  - `study_quiz(topic, {count?, difficulty?, kb?})` — validates the quiz
    contract (count 1–20, difficulty easy/medium/hard/mixed). The tool does
    not author questions; the agent writes 4-option MCQs and presents them in
    a ` ```deeptutor-quiz ` fence.
  - `study_kb(action, ...)` — knowledge-base CRUD: `list`, `create`, `delete`,
    `add`, `search`, `file`. Adds rebuild the BM25 index immediately.
  - `study_review()` — reads the most recent grade (`.study/last-grade.json`)
    so the agent summarizes real scores, never invented ones.
- **Server-side grading.** The quiz fence's submit button POSTs
  `{questions, userAnswers}` to the host route `/api/study/grade`. The host
  computes per-question verdicts, writes every wrong item into the wrong-answer
  notebook, and saves the summary for `study_review`. The model never grades —
  there is no path for it to answer on the user's behalf.
- **Wrong-answer notebook with spaced repetition.** Fresh wrong items start at
  a 1-day interval. Each correct redo advances the ladder **1 → 3 → 7 → 21
  days**; a correct answer at 21 days auto-marks the item mastered. Any wrong
  redo resets the interval to 1 day, re-due immediately, and clears mastery.
  Manual "mastered" and "practice again" actions are available in the sidebar.
- **Chat fences.** ` ```deeptutor-quiz ` renders an interactive quiz (answers
  and explanations hidden until submit; per-question verdicts afterwards).
  ` ```deeptutor-dashboard ` renders the learning panel (overview, mastery,
  gaps, plan, practice question, flashcards, next steps, sources). Streaming
  or invalid JSON degrades to a plain code block.
- **Three sidebar pages** (icon in the sidebar panel list + page in the main
  area, ids `deeptutor-wrongbook`, `deeptutor-knowledge`, `deeptutor-review`):
  - 错题本 / Wrong Answers — grouped by topic, due/mastered/total stats,
    in-page redo (graded server-side), spaced-repetition badges.
  - 知识库 / Knowledge Base — list/create/delete KBs, paste-import documents,
    preview raw Markdown, live BM25 search per KB.
  - 温习 / Review — pick a KB, see its overview, pre-fill the chat input with
    "帮我温习 <kb>" so the agent teaches and quizzes in conversation.

## Data location

All state lives under the user session workspace (resolved from the DSH
workspace registry, not the harness process cwd):

```
<workspace>/.study/
  kb/<kb-name>/raw/<doc>.md        # document sources (UTF-8 Markdown)
  kb/<kb-name>/index.json          # BM25 inverted index (character 2-gram), rebuilt on write
  kb/kb_registry.json              # KB registry: name, description, default flag, timestamps
  wrong-answers.json               # wrong-answer notebook (schema v2, spaced-repetition fields)
  last-grade.json                  # latest grade summary consumed by study_review
```

Every JSON write is tmp+rename atomic, so concurrent grading cannot corrupt
the files.

## HTTP routes

Registered on the shared API channel via
`ctx.connection.fetch.register({path, methods, requestBody, fetch})`
(same-origin; only the owner principal reaches them):

- `GET /api/study/health` — writability probe → `{writeable, studyDir, ok}`.
- `GET /api/study/wrong-answers` — `{workspace, items, version, count}`;
  `?due=1` filters to due items. `POST` actions: `mastered`, `practice`,
  `answer` (in-page redo, graded server-side).
- `POST /api/study/grade` — `{score, total, wrongCount, perQuestion, wrongItems}`.
- `GET/POST /api/study/kb` — GET lists KBs, or docs (`?docs=&kb=`), or one
  document (`?file=&kb=`), or BM25 hits (`?search=&kb=`); POST runs
  `create` / `delete` / `setDefault` / `add`.

When no session workspace is registered, routes answer
`503 {error:'workspace-unavailable'}`.

## The 学习模式 preset

The bundle patch also contributes an agent preset (`学习模式`, order 5): the
standard tool set plus this plugin, with a persona that routes learning
requests through the `study_*` tools and enforces the fence rules. Switch to it
from the session preset switcher. The tools, fences, and sidebar pages are
registered by the global plugin row, so they work in any preset too.

## How to activate

Install the bundle (plugin manager), restart the host if the JS was replaced
in place, then start any session and ask for tutoring — e.g. 「帮我彻底理解傅里叶变换，
安排练习并跟踪我的掌握度」. No environment setup of any kind is required.

## Testing

```bash
node --test tests/host/test-idx.mjs        # BM25 indexer
node --test tests/host/test-wa.mjs         # spaced repetition
node --test tests/host/test-kb.mjs         # knowledge-base storage
node --test tests/host/study-tools.test.mjs
node --test tests/integration/smoke.mjs    # end-to-end loop
```
