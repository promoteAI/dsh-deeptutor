/**
 * Integration smoke test — end-to-end learning loop against a throwaway
 * workspace, without HTTP or a live DSH runtime.
 *
 * Run: node --test tests/integration/smoke.mjs
 *
 * Scenario:
 *   1. create a temp workspace directory
 *   2. drive apply(ctx) with a captured ctx.tools.register + a fake
 *      workspaceRegistry (the plugin must resolve the session workspace from
 *      the registry, NOT process.cwd()) + captured fetch routes
 *   3. study_kb create / add / search returns BM25 evidence for the added doc
 *   4. study_quiz confirms the quiz config
 *   5. drive the REAL /api/study/grade route handler with a WHATWG Request
 *      and read the WHATWG Response: wrong answers persist
 *   6. verify spaced-repetition interval advancement (wrong→1, correct
 *      1→3→7→21 with auto-master; wrong at any point resets)
 *   7. study_review picks up the last grade summary
 *   8. cleanup the temp workspace
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_ROOT = fileURLToPath(new URL('../../deeptutor-plugin/', import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;

test('study mode end-to-end smoke', async () => {
  // -- 1. temp workspace ----------------------------------------------------
  const ws = mkdtempSync(path.join(tmpdir(), 'study-smoke-'));
  // The plugin must NOT fall back to cwd/env when the registry has a workspace.
  const prevWorkspaceEnv = process.env.DSH_WORKSPACE;
  delete process.env.DSH_WORKSPACE;
  const prevCwd = process.cwd();

  try {
    const wa = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'src', 'wa.mjs')));

    // -- 2. apply(ctx) registers tools + fetch routes; capture them ---------
    const host = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'index.js')));
    assert.equal(typeof host.apply, 'function', 'index.js exports apply(ctx)');
    assert.deepEqual(
      [...host.inject],
      ['tools', 'systemPrompt', 'connection', 'workspaceRegistry'],
      'inject declares workspaceRegistry',
    );

    const registeredTools = [];
    let promptSection = null;
    const registeredRoutes = new Map();
    host.apply({
      tools: { register: (t) => registeredTools.push(t) },
      systemPrompt: { section: (s) => { promptSection = s; } },
      connection: {
        fetch: {
          // Mirror the DSH ConnectionFetchRoute contract: one object per path
          // owning all its methods; duplicate paths throw (as in the host).
          register: (route) => {
            assert.equal(typeof route, 'object', 'route is an object');
            assert.equal(typeof route.path, 'string', 'route.path');
            assert.ok(Array.isArray(route.methods) && route.methods.length > 0, 'route.methods');
            assert.ok(
              route.methods.every((m) => m === 'GET' || m === 'HEAD' || m === 'POST'),
              'methods are GET/HEAD/POST',
            );
            assert.ok(
              route.requestBody === 'buffered' || route.requestBody === 'streaming',
              'requestBody mode',
            );
            assert.equal(typeof route.fetch, 'function', 'route.fetch');
            assert.ok(!registeredRoutes.has(route.path), `duplicate route path ${route.path}`);
            registeredRoutes.set(route.path, route);
            return async () => {};
          },
        },
      },
      // Fake workspaceRegistry: list() returns Workspace-shaped records.
      get: (name) => (name === 'workspaceRegistry' ? { list: () => [{ id: 'ws-1', path: ws }] } : undefined),
      effect: () => {},
    });

    assert.ok(registeredRoutes.has('/api/study/health'), 'health route');
    assert.ok(registeredRoutes.has('/api/study/wrong-answers'), 'wrong-answers route');
    assert.ok(registeredRoutes.has('/api/study/grade'), 'grade route');
    assert.ok(registeredRoutes.has('/api/study/kb'), 'kb route');
    assert.deepEqual(
      [...registeredRoutes.get('/api/study/wrong-answers').methods].sort(),
      ['GET', 'POST'],
      'wrong-answers owns GET+POST in ONE route object',
    );
    assert.deepEqual(registeredRoutes.get('/api/study/grade').methods, ['POST'], 'grade owns POST');

    const tools = Object.fromEntries(registeredTools.map((t) => [t.name, t]));
    assert.ok(tools.study_teach, 'study_teach registered');
    assert.ok(tools.study_quiz, 'study_quiz registered');
    assert.ok(tools.study_kb, 'study_kb registered');
    assert.ok(tools.study_review, 'study_review registered');
    assert.ok(promptSection, 'system prompt section registered');
    assert.ok(promptSection.text().includes('study_kb'), 'prompt section mentions study tools');

    // Each tool's parameters must be a valid object-root JSON Schema.
    for (const t of registeredTools) {
      const p = t.parameters;
      assert.equal(p.type, 'object', `${t.name}: parameters root is object`);
      assert.equal(typeof p.properties, 'object', `${t.name}: parameters.properties`);
      assert.ok(
        p.required === undefined || (Array.isArray(p.required) && p.required.every((r) => typeof r === 'string')),
        `${t.name}: required is an array of names`,
      );
      // No shorthand-map leftovers (property nodes must not carry boolean `required`).
      for (const [, node] of Object.entries(p.properties)) {
        assert.notEqual(node.required, true, `${t.name}: property nodes carry no boolean required`);
      }
    }

    // -- 3. study_kb create + add (workspace resolved from the registry) ----
    const created = await tools.study_kb.execute({
      action: 'create',
      kb: '物理',
      description: '高中物理核心知识点',
    });
    assert.equal(created.ok, true, 'study_kb create succeeds');
    assert.ok(
      existsSync(path.join(ws, '.study', 'kb', 'kb_registry.json')),
      'registry persisted under the RESOLVED workspace (not cwd)',
    );

    const added = await tools.study_kb.execute({
      action: 'add',
      kb: '物理',
      title: '傅里叶变换',
      content:
        '# 傅里叶变换\n\n' +
        '傅里叶变换（Fourier transform）把信号从时域映射到频域：任何周期信号都可以分解为不同频率正弦波的叠加。\n',
    });
    assert.equal(added.ok, true, 'study_kb add succeeds');

    const rawDir = path.join(ws, '.study', 'kb', '物理', 'raw');
    assert.ok(existsSync(rawDir), 'raw dir created');
    assert.equal(readdirSync(rawDir).length, 1, 'one md file stored');
    assert.ok(existsSync(path.join(ws, '.study', 'kb', '物理', 'index.json')), 'index rebuilt on add');

    // -- 4. study_kb search returns evidence --------------------------------
    const searchRes = await tools.study_kb.execute({
      action: 'search',
      kb: '物理',
      query: '傅里叶变换 频域',
    });
    assert.equal(searchRes.ok, true);
    assert.ok(searchRes.data.results.length >= 1, 'search hits the added doc');
    assert.ok(searchRes.data.results[0].snippet.includes('傅里叶'), 'snippet carries matching text');

    // study_teach also surfaces KB evidence
    const teach = await tools.study_teach.execute({ concept: '傅里叶变换', kb: '物理' });
    assert.equal(teach.ok, true);
    assert.ok(teach.evidence.length >= 1, 'study_teach returns KB evidence');

    // -- 5. study_quiz confirms the config ----------------------------------
    const quiz = await tools.study_quiz.execute({
      topic: '电磁感应',
      count: 3,
      difficulty: 'easy',
      kb: '物理',
    });
    assert.equal(quiz.ok, true);
    assert.deepEqual(quiz.params, { topic: '电磁感应', count: 3, difficulty: 'easy', kb: '物理' });

    // -- 6. drive the REAL grade route handler with a Request ---------------
    const questions = [
      {
        id: 'q-001',
        stem: '法拉第电磁感应定律指出，感应电动势与什么成正比？',
        options: ['磁通量的变化率', '磁感应强度', '回路电阻', '电流大小'],
        correctIndex: 0,
        explanation: 'E = -dΦ/dt：磁通量变化越快，感应电动势越大。',
      },
      {
        id: 'q-002',
        stem: '傅里叶变换的基本假设是信号具有什么特征？',
        options: ['周期性', '随机性', '非线性', '离散性'],
        correctIndex: 0,
        explanation: '傅里叶分析建立在周期信号可分解为正弦波叠加之上。',
      },
      {
        id: 'q-003',
        stem: '楞次定律的核心内容是？',
        options: ['感应电流阻碍磁通变化', '磁通量守恒', '电动势恒定', '电阻决定电流'],
        correctIndex: 0,
        explanation: '感应电流的效果总是反抗引起它的磁通量变化。',
      },
    ];
    // q-001 picked 0 → correct. q-002 picked 2 → wrong. q-003 picked 1 → wrong.
    const userAnswers = { 'q-001': 0, 'q-002': 2, 'q-003': 1 };

    const gradeRoute = registeredRoutes.get('/api/study/grade');
    const gradeResponse = await gradeRoute.fetch(new Request('http://host/api/study/grade', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions, userAnswers }),
    }));
    assert.equal(gradeResponse.status, 200, 'grade route answered 200');
    assert.match(gradeResponse.headers.get('content-type') || '', /application\/json/);
    const gradeResult = await gradeResponse.json();

    assert.equal(gradeResult.score, 1, 'one of three answers is correct');
    assert.equal(gradeResult.total, 3);
    assert.equal(gradeResult.wrongCount, 2, 'two wrong answers to file');
    assert.equal(gradeResult.perQuestion.length, 3);
    assert.ok(gradeResult.perQuestion.every((p) => 'correct' in p && 'userAnswer' in p && 'correctAnswer' in p && 'explanation' in p));
    assert.equal(gradeResult.wrongItems.length, 2);

    // The grade route wrote every wrong item to the notebook.
    assert.ok(existsSync(path.join(ws, '.study', 'wrong-answers.json')), 'notebook persisted');
    let store = wa.readWrongAnswers(ws);
    assert.equal(store.version, 2);
    assert.equal(store.items.length, 2, 'both wrong answers recorded');
    for (const item of store.items) {
      assert.ok(item.id, 'item has an id');
      assert.equal(item.intervalDays, 1, 'fresh wrong item starts at 1 day');
      assert.equal(item.mastered, false);
      assert.ok(new Date(item.dueAt).getTime() > Date.now() - 5000, 'dueAt ≈ now + 1 day');
    }

    // GET wrong-answers route returns the client contract shape.
    const listResponse = await registeredRoutes.get('/api/study/wrong-answers').fetch(
      new Request('http://host/api/study/wrong-answers'),
    );
    assert.equal(listResponse.status, 200);
    const listBody = await listResponse.json();
    assert.equal(listBody.workspace, ws, 'route reports the resolved workspace');
    assert.equal(listBody.version, 2);
    assert.equal(listBody.count, 2);
    assert.equal(listBody.items.length, 2);

    // Health route reports the study dir under the resolved workspace.
    const healthBody = await (await registeredRoutes.get('/api/study/health').fetch(
      new Request('http://host/api/study/health'),
    )).json();
    assert.equal(healthBody.writeable, true);
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.studyDir, path.join(ws, '.study'));

    // -- 7. spaced repetition advancement (via the answer action route) -----
    const firstId = store.items[0].id;
    const waRoute = registeredRoutes.get('/api/study/wrong-answers');
    const readItem = () => wa.readWrongAnswers(ws).items.find((it) => it.id === firstId);

    const answerRoute = async (body) => (await waRoute.fetch(new Request('http://host/api/study/wrong-answers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))).json();

    // correctIndex of stored item; derive pick values from it.
    const correctPick = readItem().correctIndex;
    const wrongPick = correctPick === 0 ? 1 : 0;

    let r = await answerRoute({ action: 'answer', id: firstId, answer: correctPick });
    assert.equal(r.intervalDays, 3, '1st correct: 1 → 3 days');
    r = await answerRoute({ action: 'answer', id: firstId, answer: correctPick });
    assert.equal(r.intervalDays, 7, '2nd correct: 3 → 7 days');
    assert.ok(
      new Date(readItem().dueAt).getTime() > Date.now() + 6 * DAY_MS,
      'dueAt pushed out by about a week',
    );
    r = await answerRoute({ action: 'answer', id: firstId, answer: correctPick });
    assert.equal(r.intervalDays, 21, '3rd correct: 7 → 21 days (last rung)');
    assert.equal(readItem().mastered, true, 'correct at 21 days auto-masters');

    // A wrong answer resets everything.
    r = await answerRoute({ action: 'answer', id: firstId, answer: wrongPick });
    assert.equal(r.intervalDays, 1, 'wrong answer resets the interval to 1');
    assert.equal(readItem().mastered, false, 'wrong answer clears mastery');
    assert.ok(new Date(readItem().dueAt).getTime() <= Date.now() + 5000, 'dueAt ≈ now');

    // The other item can be marked mastered manually via the route.
    const secondId = store.items[1].id;
    await answerRoute({ action: 'mastered', id: secondId });
    assert.equal(wa.readWrongAnswers(ws).items.find((it) => it.id === secondId).mastered, true);

    // -- 8. study_review reads the real grade -------------------------------
    const review = await tools.study_review.execute();
    assert.equal(review.ok, true);
    assert.equal(review.lastGrade.score, 1);
    assert.equal(review.lastGrade.total, 3);
    assert.equal(review.lastGrade.wrongCount, 2);
    assert.equal(review.lastGrade.wrongItems.length, 2, 'wrong items surfaced to the agent');
    assert.ok(review.lastGrade.wrongItems[0].question.length > 0, 'wrong item carries the stem');

    // -- 9. workspace state sanity ------------------------------------------
    // M3: grading now also maintains .study/mastery.json (topic mastery,
    // independent file — wrong-answers.json schema v2 untouched).
    const studyDir = path.join(ws, '.study');
    assert.deepEqual(
      readdirSync(studyDir).sort(),
      ['kb', 'last-grade.json', 'mastery.json', 'wrong-answers.json'],
      'expected .study layout',
    );
    assert.deepEqual(
      readdirSync(path.join(studyDir, 'kb')).filter((f) => f !== 'kb_registry.json').sort(),
      ['物理'],
      'only the study KB exists on disk',
    );

    // -- 10. no registry workspace → routes answer 503 ----------------------
    const noWsRoutes = new Map();
    host.apply({
      tools: { register: () => {} },
      systemPrompt: { section: () => {} },
      connection: {
        fetch: { register: (route) => { noWsRoutes.set(route.path, route); return async () => {}; } },
      },
      get: () => ({ list: () => [] }), // registry present but empty
      effect: () => {},
    });
    const emptyResponse = await noWsRoutes.get('/api/study/wrong-answers').fetch(
      new Request('http://host/api/study/wrong-answers'),
    );
    assert.equal(emptyResponse.status, 503, 'no workspace → 503');
    assert.deepEqual(await emptyResponse.json(), { error: 'workspace-unavailable' });
  } finally {
    process.chdir(prevCwd);
    if (prevWorkspaceEnv === undefined) delete process.env.DSH_WORKSPACE;
    else process.env.DSH_WORKSPACE = prevWorkspaceEnv;
    rmSync(ws, { recursive: true, force: true });
  }
});
