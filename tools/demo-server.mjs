// tools/demo-server.mjs — Standalone local demo of the @local/deeptutor
// pure-JS Study Mode plugin.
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
import http from 'node:http';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
const WORKSPACE =
  process.env.DSH_WORKSPACE || path.join(__dirname, '..', '.demo-workspace');
mkdirSync(WORKSPACE, { recursive: true });

// --- Simulated DSH host context --------------------------------------------
const registeredTools = [];
const registeredRoutes = new Map();
const promptSections = [];
const workspaceRegistry = { list: () => [{ id: 'default', path: WORKSPACE }] };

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
<p>本页由 tools/demo-server.mjs 提供，直接驱动真实插件 <code>@local/deeptutor</code> 注册的 /api/study/* 路由。</p>
<fieldset><legend>健康检查</legend><button onclick="api('GET','/api/study/health')">GET /health</button></fieldset>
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
<button onclick="api('GET','/api/study/last-grade')">GET /last-grade（第 6 轮新增桥接路由）</button>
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
const out=document.getElementById('out');
async function api(m,p,body){try{const r=await fetch(p,{method:m,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});out.textContent=m+' '+p+'\\nHTTP '+r.status+'\\n'+JSON.stringify(await r.json(),null,2);}catch(e){out.textContent='ERR '+e;}}
function kbCreate(){api('POST','/api/study/kb',{action:'create',kb:'demo-kb',description:'演示知识库'});}
function kbAdd(){api('POST','/api/study/kb',{action:'add',kb:'demo-kb',title:'勾股定理',content:'勾股定理：直角三角形两直角边 a、b 与斜边 c 满足 a^2+b^2=c^2。常用勾股数有 3-4-5、5-12-13。'});}
function grade(){api('POST','/api/study/grade',{questions:[{id:'q1',stem:'3-4-5 是否为勾股数？',options:['是','否','无法判断','仅指等边'],correctIndex:0,explanation:'3^2+4^2=25=5^2',topic:'勾股定理'},{id:'q2',stem:'勾股定理适用于哪种三角形？',options:['任意','直角','钝角','等腰'],correctIndex:1,explanation:'仅直角三角形',topic:'勾股定理'}],userAnswers:{q1:0,q2:0}});}
function gradeBad(){api('POST','/api/study/grade',{topic:'勾股定理',questions:[{id:'badq',stem:'三选项题（不合格）',options:['A','B','C'],correctIndex:0,explanation:'缺一个选项'}],userAnswers:{badq:0}});}
function answerRightTo(i,k){api('POST','/api/study/wrong-answers',{action:'practice',id:'w'+(k+i)});}
function answerWrong(i,k){api('POST','/api/study/wrong-answers',{action:'answer',id:'w'+(k+i),answer:-1});}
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

// WHATWG Response -> node http res
async function sendResponse(nodeRes, response) {
  const body = await response.arrayBuffer();
  nodeRes.writeHead(response.status, [...response.headers.entries()].flat());
  nodeRes.end(Buffer.from(body));
}

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url, `http://${req.headers.host}`).pathname; } catch { /* ignore */ }
  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(DEMO_PAGE);
    return;
  }
  // Round-6: real last-grade route (delegates to the plugin's getLastGrade).
  if (req.method === 'GET' && pathname === '/api/study/last-grade') {
    const grade = getLastGrade(WORKSPACE);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, lastGrade: grade ?? null }));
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
  console.log(`[deeptutor-study-demo] workspace=${WORKSPACE}`);
  console.log(`[deeptutor-study-demo] tools=${registeredTools.join(', ')}`);
  console.log(`[deeptutor-study-demo] promptSections=${promptSections.join(', ')}`);
  console.log(`[deeptutor-study-demo] routes=${[...registeredRoutes.keys()].join(', ')}`);
  console.log('[deeptutor-study-demo] bridge=GET /api/study/last-grade (getLastGrade via src/wa.mjs, round-6 addition)');
console.log('[deeptutor-study-demo] M3 routes=/api/study/plan, /api/study/mastery, /api/study/topic-map, /api/study/kb?route=');
});
