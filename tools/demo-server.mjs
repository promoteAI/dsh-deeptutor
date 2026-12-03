// tools/demo-server.mjs — Standalone local demo of the @local/deeptutor
// pure-JS Study Mode plugin. Since M4 it is a MULTI-SESSION Study Server:
// every session gets its own isolated workspace directory under
// `<root>/sessions/<sessionId>/` and all `.study/` data lives inside it.
//
// This is NOT a stub: it loads the real plugin entry (apply() from
// @local/deeptutor/index.js), simulates the DSH host context
// (tools.register / systemPrompt.section / connection.fetch.register /
// get('workspaceRegistry')), and mounts the plugin's own /api/study/* route
// handlers (WHATWG Request -> Response) onto a real node:http server.
//
// Usage:
//   node tools/demo-server.mjs
//   DEMO_PORT=18880 DSH_WORKSPACE=C:/tmp/study-demo node tools/demo-server.mjs
// Multi-session (M4):
//   - default session  → <root>/sessions/default
//   - ?workspaceId=s2 / body.workspaceId=s2 → <root>/sessions/s2 (auto-created)
//   - DSH_WORKSPACE is the SESSION TREE ROOT in this mode (kept for
//     compatibility: when the env var points at an existing workspace that is
//     NOT laid out as a session tree, it is used directly as the single
//     default session's directory — the pre-M4 behavior).
import http from 'node:http';
import path from 'node:path';
import { mkdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SessionRegistry, sanitizeSessionId } from '../deeptutor-plugin/src/sessions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT =
  process.env.DEEPTUTOR_PLUGIN_ROOT ||
  path.join(
    __dirname, '..', 'node_modules', '@local', 'deeptutor'
  );
const { apply } = await import(
  'file:///' + path.join(PLUGIN_ROOT, 'index.js').replace(/\\/g, '/')
);
// Round-6 addition: bridge GET /api/study/last-grade by reusing the REAL
// plugin implementation (getLastGrade from src/wa.mjs), not a stub. In the
// full DSH host this data is served to the study_review tool; the demo
// bridge previously mounted only the four plugin routes, so /last-grade
// returned 404. This route makes the study_review data source reachable
// over HTTP with the same {ok, lastGrade} shape as the study_review output.
const { getLastGrade } = await import(
  'file:///' + path.join(PLUGIN_ROOT, 'src', 'wa.mjs').replace(/\\/g, '/')
);

const HOST = process.env.DEMO_HOST || '127.0.0.1';
const PORT = Number(process.env.DEMO_PORT || 18880); // deliberately avoids the target site port 18802
const SESSION_ROOT =
  process.env.DSH_WORKSPACE || path.join(__dirname, '..', '.demo-workspace');
mkdirSync(SESSION_ROOT, { recursive: true });

// --- M4: multi-session workspace registry ----------------------------------
// Distinguishes legacy layout (DSH_WORKSPACE already IS a workspace with a
// .study dir) from the session-tree root: a root that has no sessions/ dir
// and already carries .study keeps working as the single default workspace.
const legacySingle = existsSync(path.join(SESSION_ROOT, '.study')) &&
  !existsSync(path.join(SESSION_ROOT, 'sessions'));
const registry = new SessionRegistry(SESSION_ROOT);
if (legacySingle) {
  // Pre-M4 workspace: register it directly as the 'default' session path.
  registry.createSession('default');
  registry.sessions.set('default', path.resolve(SESSION_ROOT));
} else {
  registry.loadFromDisk(); // crash recovery / restart keeps session workspaces
  // The single-session contract ("a bare request works") holds in M4 too:
  // the default session exists from startup, so plugin routes that resolve
  // list()[0] always find a workspace.
  registry.createSession('default');
}
const workspaceRegistry = {
  list: () => registry.list(),
};

// --- Simulated DSH host context --------------------------------------------
const registeredTools = [];
const registeredRoutes = new Map();
const promptSections = [];

const ctx = {
  get(key) {
    if (key === 'workspaceRegistry') return workspaceRegistry;
    return undefined;
  },
  tools: {
    register(tool) {
      registeredTools.push(tool.name);
    },
  },
  systemPrompt: {
    section(section) {
      promptSections.push(section.name);
    },
  },
  connection: {
    fetch: {
      register(route) {
        registeredRoutes.set(route.path, route);
      },
    },
  },
  effect(fn) {
    try { fn?.(); } catch { /* non-fatal */ }
  },
};

apply(ctx);

// Each registered route is { path, methods, fetch(request) -> Response }.
// Real handlers take a WHATWG Request and return a WHATWG Response.

const DEMO_PAGE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>DeepTutor 学习模式演示</title>
<style>
body{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#222}
h1{font-size:1.4rem} fieldset{margin:1rem 0;border:1px solid #ccc;border-radius:8px}
button{margin:.2rem;padding:.35rem .8rem} pre{background:#f5f5f5;padding:.6rem;overflow:auto;white-space:pre-wrap}
input,textarea{width:100%;box-sizing:border-box;margin:.2rem 0}
</style></head><body>
<h1>DeepTutor 学习模式（demo @ ${HOST}:${PORT}）</h1>
<p>本页由 tools/demo-server.mjs 提供，直接驱动真实插件 <code>@local/deeptutor</code> 注册的 /api/study/* 路由。M4 起支持多会话：<code>?workspaceId=&lt;会话&gt;</code> 或表单内切换。</p>
<fieldset><legend>会话（M4）</legend>
<input id="sid" placeholder="会话 id（A-Za-z0-9_-），留空 = default" oninput="syncSession()">
<span id="cur-session"></span>
<button onclick="newSession()">打开新会话</button>
<button onclick="api('GET','/api/study/sessions')">GET /sessions（会话列表）</button>
</fieldset>
<fieldset><legend>健康检查（M4 readiness）</legend>
<button onclick="api('GET','/api/study/health')">GET /health（liveness+readiness）</button>
<button onclick="api('GET','/api/study/ready')">GET /ready</button>
<button onclick="api('GET','/api/study/live')">GET /live</button>
</fieldset>
<fieldset><legend>知识库</legend>
<button onclick="kbCreate()">建库 demo-kb</button>
<button onclick="kbAdd()">写入文档（勾股定理）</button>
<button onclick="api('GET','/api/study/kb?docs=1&amp;kb=demo-kb')">文档列表</button>
<button onclick="api('GET','/api/study/kb?search=勾股&amp;kb=demo-kb')">BM25 检索“勾股”</button>
<button onclick="api('GET','/api/study/kb')">库列表</button>
</fieldset>
<fieldset><legend>出题与判分</legend>
<button onclick="api('POST','/api/study/quiz',{topic:'勾股定理',count:2,difficulty:'medium',kb:'demo-kb'})">study_quiz 参数确认</button>
<button onclick="grade()">POST /grade（1 对 1 错）</button>
<button onclick="gradeBad()">POST /grade（畸形 quiz：3 选项 → 期待 400 结构化报错）</button>
<button onclick="api('GET','/api/study/wrong-answers')">错题本</button>
<button onclick="api('GET','/api/study/wrong-answers?due=1')">今日到期（?due=1）</button>
<button onclick="api('GET','/api/study/wrong-answers?due=1&topic=%E5%8B%BE%E8%82%A1')">到期+topic 筛选（?due=1&topic=勾股）</button>
<button onclick="answerRightTo(0,2)">错题答对→间隔进阶</button>
<button onclick="answerWrong(0,2)">错题答错→回退</button>
</fieldset>
<fieldset><legend>最近成绩（study_review 数据源）</legend>
<button onclick="api('GET','/api/study/last-grade')">GET /last-grade（round-6 桥接路由）</button>
</fieldset>
<fieldset><legend>今日计划与掌握度（M3）</legend>
<button onclick="api('GET','/api/study/plan')">GET /plan（可解释学习计划）</button>
<button onclick="api('GET','/api/study/mastery?trend=1')">GET /mastery?trend=1（掌握度+曲线）</button>
<button onclick="api('POST','/api/study/topic-map',{mapping:{'勾股定理':'demo-kb'}})">写入主题映射表</button>
<button onclick="api('GET','/api/study/topic-map')">GET /topic-map（映射表）</button>
<button onclick="api('GET','/api/study/kb?route=' + encodeURIComponent('勾股定理'))">跨库路由检索 ?route=勾股定理</button>
</fieldset>
<pre id="out">等待操作…</pre>
<script>
let SID='';
function syncSession(){
  const params=new URLSearchParams(location.search);
  SID=params.get('workspaceId')||'';
  document.getElementById('cur-session').textContent= SID?('当前会话: '+SID):'当前会话: default';
}
function ws(){return SID?('&workspaceId='+encodeURIComponent(SID)):'';}
function newSession(){
  const sid=prompt('新会话 id（仅 A-Za-z0-9_-）');
  if(!sid) return;
  location.search='?workspaceId='+encodeURIComponent(sid);
}
async function api(m,p,body){try{const sep=p.includes('?')?'&':'?';const r=await fetch(p+sep+'workspaceId='+encodeURIComponent(SID),{method:m,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});out.textContent=m+' '+p+'（会话 '+(SID||'default')+'）\\nHTTP '+r.status+'\\n'+JSON.stringify(await r.json(),null,2);}catch(e){out.textContent='ERR '+e;}}
const out=document.getElementById('out');
function kbCreate(){api('POST','/api/study/kb',{action:'create',kb:'demo-kb',description:'演示知识库'});}
function kbAdd(){api('POST','/api/study/kb',{action:'add',kb:'demo-kb',title:'勾股定理',content:'勾股定理：直角三角形两直角边 a、b 与斜边 c 满足 a^2+b^2=c^2。常用勾股数有 3-4-5、5-12-13。'});}
function grade(){api('POST','/api/study/grade',{questions:[{id:'q1',stem:'3-4-5 是否为勾股数?',options:['是','否','无法判断','仅指等边'],correctIndex:0,explanation:'3^2+4^2=25=5^2',topic:'勾股定理'},{id:'q2',stem:'勾股定理适用于哪种三角形?',options:['任意','直角','钝角','等腰'],correctIndex:1,explanation:'仅直角三角形',topic:'勾股定理'}],userAnswers:{q1:0,q2:0}});}
function gradeBad(){api('POST','/api/study/grade',{topic:'勾股定理',questions:[{id:'badq',stem:'三选项题（不合格）',options:['A','B','C'],correctIndex:0,explanation:'缺一个选项'}],userAnswers:{badq:0}});}
syncSession();
</script></body></html>`;

// node:http -> WHATWG Request bridge
function toRequest(req) {
  const url = `http://${req.headers.host || `${HOST}:${PORT}`}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v != null) headers.set(k, v);
  }
  const method = req.method || 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(url, {
    method,
    headers,
    body: hasBody ? req : undefined,
    duplex: 'half',
  });
}

// WHATWG Response -> node http res.
// M4: stream bodies > STREAM_THRESHOLD instead of buffering the whole
// response in memory (large retrieval payloads stay flat in RSS).
const STREAM_THRESHOLD = Number(process.env.DEMO_STREAM_THRESHOLD || 256 * 1024);

async function sendResponse(nodeRes, response) {
  const headers = [...response.headers.entries()];
  const contentType = response.headers.get('content-type') || '';
  // Large JSON/text bodies stream; tiny ones still buffer (cheaper path).
  if (response.body && typeof response.body.getReader === 'function') {
    try {
      const reader = response.body.getReader();
      // Decide after the first chunk: we need SOME data to know it's worth
      // streaming, and status/headers must go out with the first byte.
      const first = await reader.read();
      const buf = first.value ?? Buffer.alloc(0);
      const stream = !first.done && buf.length >= STREAM_THRESHOLD;
      nodeRes.writeHead(response.status, headers.flat());
      if (first.done) { nodeRes.end(); return; }
      if (!stream) {
        // Small: collect the rest and end once (keeps Content-Length semantics).
        const parts = [Buffer.from(buf)];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(Buffer.from(value));
        }
        nodeRes.end(Buffer.concat(parts));
        return;
      }
      // Large: pipe the rest chunk by chunk (chart: no full-body buffering).
      nodeRes.write(Buffer.from(buf));
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        nodeRes.write(Buffer.from(value));
      }
      nodeRes.end();
      return;
    } catch (err) {
      if (!nodeRes.headersSent) {
        nodeRes.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      }
      nodeRes.end(JSON.stringify({ error: true, message: err?.message || String(err) }));
      return;
    }
  }
  const body = await response.arrayBuffer();
  nodeRes.writeHead(response.status, headers.flat());
  nodeRes.end(Buffer.from(body));
}

// --- M4: demo-server-owned endpoints (thin, no domain logic) ---------------

/** Session list + creation info for the demo page (no domain logic). */
function sessionsPayload() {
  return {
    ok: true,
    count: registry.list().length,
    sessions: registry.list().map((s) => ({ id: s.id, path: s.path })),
  };
}

// --- Static asset cache (M4) ------------------------------------------------
// The demo page is generated (contains host/port), so it is not cached;
// future static files under assets/ would be. Cache headers:
const STATIC_CACHE_CONTROL = 'public, max-age=3600';

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  let searchParams;
  try {
    const u = new URL(req.url, `http://${req.headers.host}`);
    pathname = u.pathname;
    searchParams = u.searchParams;
  } catch { /* ignore */ }

  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(DEMO_PAGE);
    return;
  }

  // Reject session ids that could escape the tree BEFORE anything resolves.
  const sidParam = searchParams.get('workspaceId');
  if (sidParam !== null && sanitizeSessionId(sidParam) === null) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: true, message: `invalid workspaceId: ${sidParam.slice(0, 64)}` }));
    return;
  }
  // Host-side session materialization: a safe, previously unknown id gets
  // its workspace here (the demo's open-a-new-session UX). The plugin
  // intentionally refuses unknown explicit ids; hosts decide creation.
  if (sidParam && !registry.has(sidParam)) {
    registry.createSession(sidParam);
  }

  // --- health family (M4) ---
  // /api/study/live  — pure liveness: the process answers. No workspace IO.
  if (req.method === 'GET' && pathname === '/api/study/live') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, uptimeSec: Math.round(process.uptime()) }));
    return;
  }
  // /api/study/ready — readiness only: storage writable + indexes ready.
  // Implemented by re-reading the plugin health route's grouped payload.
  if (req.method === 'GET' && pathname === '/api/study/ready') {
    try {
      const response = await registeredRoutes.get('/api/study/health').fetch(toRequest(req));
      const payload = await response.json();
      const ready = payload.readiness?.ok === true;
      res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: ready, components: payload.readiness?.components ?? {} }));
    } catch (err) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    }
    return;
  }

  // --- session list (M4, demo-owned; the plugin has no session concept) ---
  if (req.method === 'GET' && pathname === '/api/study/sessions') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(sessionsPayload()));
    return;
  }

  // Round-6: real last-grade route (delegates to the plugin's getLastGrade).
  if (req.method === 'GET' && pathname === '/api/study/last-grade') {
    const sid = sanitizeSessionId(sidParam || 'default') || 'default';
    const ws = sidParam ? registry.resolve(sidParam) : registry.resolve();
    if (!ws) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: true, message: `invalid workspaceId: ${String(sidParam).slice(0, 64)}` }));
      return;
    }
    const grade = getLastGrade(ws);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, lastGrade: grade ?? null, workspaceId: sid }));
    return;
  }

  const route = registeredRoutes.get(pathname);
  if (!route || !route.methods.includes(req.method)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: true, message: `no route: ${req.method} ${pathname}` }));
    return;
  }
  try {
    const response = await route.fetch(toRequest(req));
    await sendResponse(res, response);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: true, message: err?.message || String(err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[deeptutor-study-demo] listening on http://${HOST}:${PORT}`);
  console.log(`[deeptutor-study-demo] session-root=${SESSION_ROOT}${legacySingle ? ' (legacy single-workspace layout)' : ''}`);
  console.log(`[deeptutor-study-demo] sessions=${registry.list().map((s) => s.id).join(', ') || '(none yet — first request creates "default")'}`);
  console.log(`[deeptutor-study-demo] tools=${registeredTools.join(', ')}`);
  console.log(`[deeptutor-study-demo] promptSections=${promptSections.join(', ')}`);
  console.log(`[deeptutor-study-demo] routes=${[...registeredRoutes.keys()].join(', ')}`);
  console.log('[deeptutor-study-demo] bridge=GET /api/study/last-grade (getLastGrade via src/wa.mjs, round-6 addition)');
  console.log('[deeptutor-study-demo] M3 routes=/api/study/plan, /api/study/mastery, /api/study/topic-map, /api/study/kb?route=');
  console.log('[deeptutor-study-demo] M4: multi-session (?workspaceId=), /api/study/live, /api/study/ready, /api/study/sessions, streaming responses >256KiB, ETag on /');
});
