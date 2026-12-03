/**
 * Knowledge-base storage module.
 *
 * Data layout inside a workspace:
 *   <workspace>/.study/kb/<kbName>/raw/<slug>.md        # Document source
 *   <workspace>/.study/kb/<kbName>/index.json            # Inverted index
 *   <workspace>/.study/kb/kb_registry.json               # Registry of KB names
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { buildIndex, attachRawDocs } from './idx.mjs';
import { createRetriever } from './retriever.mjs';

// ---------------------------------------------------------------------------
// Retriever (M2): the KB module depends on the pluggable retriever interface,
// never on a concrete implementation. Default: BM25 (wraps src/idx.mjs).
// Override with setRetriever(name) or setRetriever(instance).
// ---------------------------------------------------------------------------

let activeRetriever = createRetriever(
  // Config-driven selection (M2): an explicit DEEPTUTOR_RETRIEVER env wins,
  // so operators can swap implementations without touching callers. Unknown
  // names fall back to BM25 inside createRetriever.
  process.env.DEEPTUTOR_RETRIEVER || 'bm25',
);

/**
 * Swap the retriever used by searchDocs. Accepts a retriever instance or a
 * factory name ('bm25' | 'vector' | 'hybrid'). Unknown names fall back to
 * BM25 inside createRetriever, so a bad config cannot break retrieval.
 */
export function setRetriever(nameOrInstance) {
  activeRetriever =
    nameOrInstance && typeof nameOrInstance.search === 'function'
      ? nameOrInstance
      : createRetriever(nameOrInstance);
  return activeRetriever;
}

/** The retriever currently in effect. */
export function getRetriever() {
  return activeRetriever.name;
}

// ---------------------------------------------------------------------------
// Filesystem helpers (atomic writes using tmp+rename)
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

/** Atomic write of raw text (tmp + rename), used for markdown documents. */
function writeTextAtomic(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = join(dirname(filePath), `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    writeFileSync(tmpPath, text, 'utf8');
    try {
      if (existsSync(filePath)) unlinkSync(filePath);
    } catch (_) { /* ignore */ }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch (_) { /* ignore */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Path construction
// ---------------------------------------------------------------------------

function studyRoot(workspace) {
  return join(workspace, '.study');
}

function kbDir(workspace, kbName) {
  return join(studyRoot(workspace), 'kb', sanitizeName(kbName));
}

function rawDir(workspace, kbName) {
  return join(kbDir(workspace, kbName), 'raw');
}

function indexPath(workspace, kbName) {
  return join(kbDir(workspace, kbName), 'index.json');
}

/**
 * Load a KB's inverted index (M4: used by the readiness probe to verify
 * every registered KB's index is readable and in sync with its raw docs).
 * Returns the parsed index object or null when the file is absent/corrupt.
 * Read-only: never rebuilds.
 */
export function readIndex(workspace, kbName) {
  const raw = readJsonSafe(indexPath(workspace, sanitizeName(kbName)));
  if (!raw || typeof raw !== 'object') return null;
  return raw;
}

function registryPath(workspace) {
  return join(studyRoot(workspace), 'kb', 'kb_registry.json');
}

function sanitizeName(name) {
  if (!name) return '';
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100);
}

function titleToSlug(title) {
  return title
    .replace(/[^\w一-鿿\s-]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 120)
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * List all registered knowledge bases with summary info.
 */
export function listRegistries(workspace) {
  const reg = readJsonSafe(registryPath(workspace));
  if (!reg || !Array.isArray(reg.knowledgeBases)) return [];

  return reg.knowledgeBases.map((kb) => {
    const rawD = rawDir(workspace, kb.name);
    let docCount = 0;
    if (existsSync(rawD)) {
      try {
        docCount = readdirSync(rawD).filter((f) => f.endsWith('.md')).length;
      } catch { /* ignore */ }
    }
    return {
      name: kb.name,
      description: kb.description || '',
      createdAt: kb.createdAt || '',
      updatedAt: kb.updatedAt || '',
      docCount,
      isDefault: kb.isDefault === true,
    };
  });
}

/**
 * Create a new knowledge base entry in the registry.
 */
export function createRegistry(workspace, name, description = '') {
  const reg = readJsonSafe(registryPath(workspace)) || { knowledgeBases: [], defaultKb: null };
  const safeName = sanitizeName(name);
  if (!safeName) throw new Error('Invalid KB name');
  if (reg.knowledgeBases.some((kb) => kb.name === safeName)) {
    throw new Error(`Knowledge base "${safeName}" already exists`);
  }
  const now = new Date().toISOString();
  reg.knowledgeBases.push({ name: safeName, description, createdAt: now, updatedAt: now, isDefault: false });
  writeJsonAtomic(registryPath(workspace), reg);
  return { name: safeName, createdAt: now };
}

/**
 * Delete a knowledge base (registry entry + all data on disk).
 */
export function deleteRegistry(workspace, name) {
  const safeName = sanitizeName(name);
  const reg = readJsonSafe(registryPath(workspace));
  if (!reg || !reg.knowledgeBases) throw new Error('No registry found');

  const idx = reg.knowledgeBases.findIndex((kb) => kb.name === safeName);
  if (idx === -1) throw new Error(`Knowledge base "${safeName}" not found`);

  reg.knowledgeBases.splice(idx, 1);
  if (reg.defaultKb === safeName) {
    reg.defaultKb = reg.knowledgeBases[0]?.name || null;
  }
  writeJsonAtomic(registryPath(workspace), reg);

  const kbDirPath = kbDir(workspace, safeName);
  try { rmSync(kbDirPath, { recursive: true, force: true }); } catch (_) { /* ignore */ }

  return { ok: true, name: safeName };
}

/**
 * Add a document to a knowledge base. Creates dirs and rebuilds the BM25 index.
 */
export function addDoc(workspace, kbName, title, content) {
  const safeName = sanitizeName(kbName);
  const reg = readJsonSafe(registryPath(workspace));
  if (!reg || !reg.knowledgeBases?.some((kb) => kb.name === safeName)) {
    throw new Error(`Knowledge base "${safeName}" does not exist`);
  }

  const slug = titleToSlug(title);
  const filePath = join(rawDir(workspace, safeName), `${slug}.md`);
  writeTextAtomic(filePath, content);

  rebuildIndex(workspace, safeName);

  reg.knowledgeBases = reg.knowledgeBases.map((kb) =>
    kb.name === safeName ? { ...kb, updatedAt: new Date().toISOString() } : kb,
  );
  writeJsonAtomic(registryPath(workspace), reg);

  return { ok: true, path: filePath, slug };
}

/**
 * Read every document of a KB as {path, content}[] — the input shape the
 * retriever interface consumes. Kept public so callers that drive a
 * retriever directly (e.g. hybrid search with an embed fn) reuse one loader.
 */
export function kbDocs(workspace, kbName) {
  const safeName = sanitizeName(kbName);
  const rawD = rawDir(workspace, safeName);
  if (!existsSync(rawD)) return [];
  return readdirSync(rawD)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ path: f, content: readFileSync(join(rawD, f), 'utf8') }));
}

/**
 * Search a knowledge base through the active retriever. The signature stays
 * `(workspace, kbName, query, k)` so existing callers (tools, routes, e2e)
 * are unaffected by the retriever swap; vector/hybrid options ride on the
 * module-level retriever instance (setRetriever), not on this call.
 */
export async function searchDocs(workspace, kbName, query, k = 5) {
  const safeName = sanitizeName(kbName);
  const docs = kbDocs(workspace, safeName);
  if (docs.length === 0) return [];
  // await also passes sync results (BM25) through unchanged — the unified
  // contract is "search may be async", so every caller must await.
  const hits = await activeRetriever.search(docs, safeName, query, { k });
  return hits;
}

/**
 * Read a document file from a knowledge base.
 */
export function readDoc(workspace, kbName, file) {
  const safeName = sanitizeName(kbName);
  const rawD = rawDir(workspace, safeName);
  if (!existsSync(rawD)) return { text: '', truncated: false };

  const candidates = [file, `${file}.md`, titleToSlug(file)];
  const found = readdirSync(rawD)
    .filter((f) =>
      candidates.some(
        (c) => f === c || f === `${c}.md` || titleToSlug(f.replace(/\.md$/, '')) === c,
      ),
    )
    .at(0);

  if (!found) return { text: '', truncated: false };
  const text = readFileSync(join(rawD, found), 'utf8');
  const TRUNCATE = 8000;
  return { text, truncated: text.length > TRUNCATE };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function rebuildIndex(workspace, kbName) {
  const rawD = rawDir(workspace, kbName);
  mkdirSync(rawD, { recursive: true });
  const files = readdirSync(rawD).filter((f) => f.endsWith('.md'));
  const docs = files.map((f) => ({
    path: f,
    content: readFileSync(join(rawD, f), 'utf8'),
  }));
  const index = buildIndex(docs);
  attachRawDocs(index, docs);
  writeJsonAtomic(indexPath(workspace, kbName), index);
}
