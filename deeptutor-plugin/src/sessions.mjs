/**
 * M4 — Workspace isolation + multi-session registry.
 *
 * Goal: turn the single-user demo workspace into a per-session isolated
 * workspace tree. A Study Server owns a ROOT directory; each session gets
 * its own subdirectory `<root>/sessions/<sessionId>`, and ALL `.study/`
 * data (wrong-answers.json schema v2, mastery.json, kb registry,
 * topic-map.json — every M3 file included) lives inside it, so two
 * concurrent sessions can never see each other's data.
 *
 * A registry maps session ids to workspace directories. It is the same
 * contract the plugin already consumes via ctx.get('workspaceRegistry')
 * (`{ list: () => [{id, path}] }`), extended with two things the multi-
 * session server needs:
 *
 *   - `resolve(sessionId)` → an absolute directory for that session,
 *     created on demand (mkdirSync recursive) — or null for unknown ids,
 *     so callers answer 503/404 instead of silently sharing the first
 *     workspace.
 *   - a list() view that reflects every created session in discovery
 *     order (first request wins the slot).
 *
 * Path traversal is the security boundary. A session id is accepted only
 * if it survives `sanitizeSessionId`: non-empty, ≤ 128 chars, limited to
 * [A-Za-z0-9_-]. Traversal payloads like `../other`, `a/b`, `a\b`, `..`,
 * url-encoded tricks (`%2e%2e` decoded earlier by the URL parser) never
 * match that set, so a hostile id cannot climb out of `<root>/sessions/`.
 * Belt-and-braces: `resolveWithin` (exported for tests/tools) re-checks
 * that ANY path a handler wants to expose stays inside its workspace root
 * via path.relative, independent of how the dir name was derived.
 */

import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve as resolvePath, sep, isAbsolute, relative } from 'node:path';

const SESSIONS_DIR = 'sessions';
const SESSION_ID_MAX = 128;

/**
 * Validate a session id. Returns the id when safe, null otherwise.
 * The allowlist is deliberately narrower than sanitizeName's blacklist:
 * a session id never needs spaces or CJK, and allowlisting is the only
 * pattern that cannot be bypassed by an encoding this module has not seen.
 * @param {string} id
 * @returns {string|null}
 */
export function sanitizeSessionId(id) {
  if (typeof id !== 'string') return null;
  if (id.length === 0 || id.length > SESSION_ID_MAX) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  if (id.startsWith('.') || id.endsWith('.')) return null;
  return id;
}

/** Ensure `child` stays inside `root` (both absolute). Returns abs child or null. */
export function resolveWithin(root, child) {
  if (typeof child !== 'string' || child.length === 0) return null;
  const absRoot = resolvePath(root);
  const abs = isAbsolute(child) ? resolvePath(child) : resolvePath(absRoot, child);
  const rel = relative(absRoot, abs);
  if (rel === '' || rel === '.') return abs; // root itself is inside
  if (rel.startsWith('..') || isAbsolute(rel) || rel.split(sep)[0] === '..') return null;
  // Windows case-insensitivity is already handled by path.relative (it
  // lowercases the drive prefix); everything else stays case-sensitive.
  return abs;
}

/**
 * Route-level guarded join: build `.../segments` under `workspace` and
 * return the absolute path ONLY when it stays inside that workspace —
 * belt-and-braces behind the allowlisted id/kb/slug sanitizers, so a
 * hostile name that ever slips past them still cannot escape.
 * Never creates directories; callers mkdir just before writing.
 * @returns {string|null} null → caller answers 400 Invalid path.
 */
export function resolveWorkspaceDir(workspace, ...segments) {
  return resolveWithin(workspace, join(...segments));
}

/**
 * Multi-session workspace registry.
 *
 * `list()` keeps the ({ id, path })[] shape the plugin's
 * workspaceList(ctx) expects, so the plugin needs no changes to work
 * per-session; the server wires ONE registry instance per process and
 * routes carry the session via ?workspaceId= / body.workspaceId.
 */
export class SessionRegistry {
  /**
   * @param {string} root  Directory the session tree lives under.
   */
  constructor(root) {
    this.root = resolvePath(root);
    this.sessionsDir = join(this.root, SESSIONS_DIR);
    /** @type {Map<string, string>} sessionId → abs workspace dir */
    this.sessions = new Map();
  }

  /**
   * List every created session in creation order — the plugin contract.
   * @returns {{id: string, path: string}[]}
   */
  list() {
    return [...this.sessions.entries()].map(([id, path]) => ({ id, path }));
  }

  /** True when the id is registered (or createSession already made it). */
  has(sessionId) {
    const id = sanitizeSessionId(sessionId);
    return id !== null && this.sessions.has(id);
  }

  /**
   * Create a session workspace (no-op when it already exists).
   * @returns {{id: string, path: string, created: boolean}|null} null when the id is unsafe.
   */
  createSession(sessionId) {
    const id = sanitizeSessionId(sessionId);
    if (!id) return null;
    const existing = this.sessions.get(id);
    if (existing) return { id, path: existing, created: false };
    const path = join(this.sessionsDir, id);
    // Double-check containment even though id is allowlisted (defense in
    // depth against future id-policy changes).
    const inside = resolveWithin(this.root, path);
    if (!inside) return null;
    mkdirSync(inside, { recursive: true });
    this.sessions.set(id, inside);
    return { id, path: inside, created: true };
  }

  /**
   * Resolve a session id to its workspace dir, creating the session on
   * demand (first touch wins). Unknown/unsafe ids resolve to null so
   * callers answer 503 workspace-unavailable / 400 invalid-session.
   * When `sessionId` is missing, fall back to the FIRST registered
   * session (the single-session demo contract) — or the default session
   * 'default' when nothing exists yet, so a bare request still works.
   * @param {string} [sessionId]
   * @returns {string|null}
   */
  resolve(sessionId) {
    if (sessionId !== undefined && sessionId !== null && sessionId !== '') {
      const s = this.createSession(sessionId);
      return s ? s.path : null;
    }
    if (this.sessions.size > 0) {
      return this.sessions.values().next().value;
    }
    const s = this.createSession('default');
    return s ? s.path : null;
  }

  /**
   * Adopt existing session directories on disk (crash recovery / restart).
   * Only directories that fit the id allowlist are adopted; foreign or
   * hostile directory names are ignored, keeping the registry a strict
   * superset of nothing.
   */
  loadFromDisk() {
    if (!existsSync(this.sessionsDir)) return 0;
    let adopted = 0;
    for (const name of readdirSync(this.sessionsDir)) {
      const id = sanitizeSessionId(name);
      if (!id) continue;
      const path = join(this.sessionsDir, id);
      if (!existsSync(path)) continue;
      if (!this.sessions.has(id)) {
        this.sessions.set(id, resolvePath(path));
        adopted++;
      }
    }
    return adopted;
  }
}
