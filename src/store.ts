/**
 * SQLite-backed memory store.
 * Three tables:
 * - semantic: key-value facts (preferences, project patterns, corrections)
 * - lessons: learned corrections with dedup
 * - events: audit log of all memory operations
 *
 * Supports both Node ≥22 (node:sqlite / DatabaseSync) and Bun (bun:sqlite / Database).
 * The two APIs have the same synchronous surface; only the import path differs.
 */
import { createRequire } from "node:module";
import { mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { cosine, fromBlob } from "./vector.js";

// node:module / createRequire is available in both Node and Bun.
const _require = createRequire(import.meta.url);

// Detect Bun at runtime — it exposes a global `Bun` object.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const isBun = typeof (globalThis as any).Bun !== "undefined";

/**
 * Synchronous SQLite database constructor.
 * - Node ≥22 : `DatabaseSync` from `node:sqlite`
 * - Bun      : `Database`     from `bun:sqlite`
 *
 * Both expose the same synchronous `prepare / exec / close` surface used below.
 * The only difference in practice: `.get()` returns `null` (Bun) vs `undefined`
 * (Node) for no-row queries — both are falsy, so all callers are unaffected.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const DatabaseSync: new (path: string) => any = isBun
  ? _require("bun:sqlite").Database
  : _require("node:sqlite").DatabaseSync;

// ─── Types ───────────────────────────────────────────────────────────

export interface SemanticEntry {
  key: string;
  value: string;
  confidence: number;
  source: "user" | "consolidation" | "correction";
  created_at: string;
  updated_at: string;
  last_accessed?: string;
}

export interface LessonEntry {
  id: string;
  rule: string;
  category: string;
  source: string;
  negative: boolean;
  created_at: string;
  /** Project slug this lesson was extracted from, or null for user-authored / global lessons */
  project: string | null;
}

export interface MemoryEvent {
  id: number;
  event_type: string;
  memory_type: string;
  memory_key: string;
  details: string;
  created_at: string;
}

// ─── Store ───────────────────────────────────────────────────────────

export class MemoryStore {
  private db: InstanceType<typeof DatabaseSync>;
  private writeLock: Promise<void> = Promise.resolve();
  private hasFTS5: boolean = false;

  constructor(dbPath: string) {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS semantic (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.8,
        source TEXT NOT NULL DEFAULT 'consolidation',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS lessons (
        id TEXT PRIMARY KEY,
        rule TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        source TEXT NOT NULL DEFAULT 'consolidation',
        negative INTEGER NOT NULL DEFAULT 0,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        memory_type TEXT NOT NULL,
        memory_key TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // Migration: add last_accessed column if missing
    try {
      this.db.exec(`ALTER TABLE semantic ADD COLUMN last_accessed TEXT`);
    } catch {
      // Column already exists — ignore
    }
    // Migration: add project column to lessons if missing
    try {
      this.db.exec(`ALTER TABLE lessons ADD COLUMN project TEXT`);
    } catch {
      // Column already exists — ignore
    }
    // Migration: add embedding column for semantic vector search
    try {
      this.db.exec(`ALTER TABLE semantic ADD COLUMN embedding BLOB`);
    } catch {
      // Column already exists — ignore
    }

    // FTS5 virtual tables for semantic + lesson search (optional — node:sqlite may lack FTS5)
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS semantic_fts USING fts5(key, value, content='semantic', content_rowid='rowid');

        CREATE TRIGGER IF NOT EXISTS semantic_ai AFTER INSERT ON semantic BEGIN
          INSERT INTO semantic_fts(rowid, key, value) VALUES (new.rowid, new.key, new.value);
        END;
        CREATE TRIGGER IF NOT EXISTS semantic_ad AFTER DELETE ON semantic BEGIN
          INSERT INTO semantic_fts(semantic_fts, rowid, key, value) VALUES('delete', old.rowid, old.key, old.value);
        END;
        CREATE TRIGGER IF NOT EXISTS semantic_au AFTER UPDATE ON semantic BEGIN
          INSERT INTO semantic_fts(semantic_fts, rowid, key, value) VALUES('delete', old.rowid, old.key, old.value);
          INSERT INTO semantic_fts(rowid, key, value) VALUES (new.rowid, new.key, new.value);
        END;
      `);

      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(rule, category, content='lessons', content_rowid='rowid');

        CREATE TRIGGER IF NOT EXISTS lessons_fts_ai AFTER INSERT ON lessons BEGIN
          INSERT INTO lessons_fts(rowid, rule, category) VALUES (new.rowid, new.rule, new.category);
        END;
        CREATE TRIGGER IF NOT EXISTS lessons_fts_ad AFTER DELETE ON lessons BEGIN
          INSERT INTO lessons_fts(lessons_fts, rowid, rule, category) VALUES('delete', old.rowid, old.rule, old.category);
        END;
        CREATE TRIGGER IF NOT EXISTS lessons_fts_au AFTER UPDATE ON lessons BEGIN
          INSERT INTO lessons_fts(lessons_fts, rowid, rule, category) VALUES('delete', old.rowid, old.rule, old.category);
          INSERT INTO lessons_fts(rowid, rule, category) VALUES (new.rowid, new.rule, new.category);
        END;
      `);

      // Rebuild FTS indexes from existing data (idempotent)
      this.db.exec(`INSERT INTO semantic_fts(semantic_fts) VALUES('rebuild')`);
      this.db.exec(`INSERT INTO lessons_fts(lessons_fts) VALUES('rebuild')`);
      this.hasFTS5 = true;
    } catch {
      // FTS5 not available (node:sqlite compiled without SQLITE_ENABLE_FTS5).
      // Search will use substring fallback — fine for typical memory store sizes.
      this.hasFTS5 = false;
    }
  }

  /**
   * Serialize async callers so concurrent read-modify-write cycles
   * (e.g. two consolidation calls) don't clobber each other.
   */
  private withLock<T>(fn: () => T): T {
    // DatabaseSync is synchronous, so we just need to ensure
    // transactional integrity. Wrap in a SQLite transaction.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ─── Semantic ────────────────────────────────────────────────────

  getSemantic(key: string): SemanticEntry | undefined {
    const normalized = key.toLowerCase();
    return this.db.prepare("SELECT * FROM semantic WHERE key = ?").get(normalized) as unknown as SemanticEntry | undefined;
  }

  setSemantic(key: string, value: string, confidence: number = 0.8, source: SemanticEntry["source"] = "consolidation"): void {
    const normalized = key.toLowerCase();
    this.withLock(() => {
      const existing = this.db.prepare("SELECT * FROM semantic WHERE key = ?").get(normalized) as unknown as SemanticEntry | undefined;
      if (existing && existing.confidence > confidence) return; // higher confidence wins

      this.db.prepare(`
        INSERT INTO semantic (key, value, confidence, source, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          confidence = excluded.confidence,
          source = excluded.source,
          updated_at = datetime('now')
      `).run(normalized, value, confidence, source);

      this.logEvent(existing ? "update" : "create", "semantic", normalized);
    });
  }

  deleteSemantic(key: string): boolean {
    const normalized = key.toLowerCase();
    return this.withLock(() => {
      const result = this.db.prepare("DELETE FROM semantic WHERE key = ?").run(normalized);
      if (result.changes > 0) this.logEvent("delete", "semantic", normalized);
      return result.changes > 0;
    });
  }

  /**
   * Store a pre-computed embedding for a key.
   * Converts Float32Array → Buffer for SQLite BLOB storage.
   */
  setEmbedding(key: string, embedding: Float32Array): void {
    const normalized = key.toLowerCase();
    const blob = Buffer.from(new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength));
    this.db.prepare("UPDATE semantic SET embedding = ? WHERE key = ?").run(blob, normalized);
  }

  /**
   * Return all semantic keys with their raw embedding BLOBs.
   * Used for in-memory cosine similarity at query time.
   * Entries without an embedding have embedding = null.
   */
  getAllEmbeddings(): Array<{ key: string; embedding: Buffer | null }> {
    return this.db
      .prepare("SELECT key, embedding FROM semantic ORDER BY updated_at DESC")
      .all() as unknown as Array<{ key: string; embedding: Buffer | null }>;
  }

  /**
   * Rank stored entries by cosine similarity against a query vector.
   *
   * Entries without an embedding are skipped rather than scored 0, so a
   * partially-embedded store -- the normal case, since embeddings are written
   * lazily as facts arrive -- does not drag un-embedded entries below lexical
   * results they would have won on merit.
   *
   * `minScore` drops weak matches, so RRF is not handed noise to reward for
   * being "found by two paths".
   *
   * The default is calibrated against amazon.titan-embed-text-v2:0 at 512
   * dimensions, measured rather than assumed:
   *
   *   paraphrases of a stored fact   0.219 - 0.248
   *   loosely related text           0.235
   *   unrelated text                -0.025 - 0.082
   *
   * Titan's usable range is much narrower than raw cosine suggests, so 0.15
   * sits mid-gap with roughly equal margin on both sides. A higher-contrast
   * model may want a higher floor; pass `minScore` explicitly if you change
   * providers.
   */
  searchSemanticByVector(
    queryVector: Float32Array,
    limit: number = 10,
    minScore: number = 0.15,
  ): SemanticEntry[] {
    const scored: Array<{ key: string; score: number }> = [];
    for (const row of this.getAllEmbeddings()) {
      const vec = fromBlob(row.embedding);
      if (!vec) continue;
      const score = cosine(queryVector, vec);
      if (score >= minScore) scored.push({ key: row.key, score });
    }
    if (scored.length === 0) return [];

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);

    // Re-fetch full rows in one statement, then restore similarity order:
    // SQL `IN (...)` does not preserve the order of its value list.
    const placeholders = top.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM semantic WHERE key IN (${placeholders})`)
      .all(...top.map((t) => t.key)) as unknown as SemanticEntry[];
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return top
      .map((t) => byKey.get(t.key))
      .filter((r): r is SemanticEntry => r !== undefined);
  }

  /** How much of the store is embedded. Surfaced by memory_stats. */
  embeddingCoverage(): { embedded: number; total: number } {
    const rows = this.getAllEmbeddings();
    return {
      embedded: rows.filter((r) => fromBlob(r.embedding) !== null).length,
      total: rows.length,
    };
  }

  /**
   * Entries needing an embedding: absent, unreadable, or -- when `dimensions`
   * is given -- the wrong width.
   *
   * The width check matters for stores written before #31: that backend used
   * 384-dim MiniLM vectors, while a Bedrock Titan config produces 512. Since
   * cosine() returns 0 for mismatched lengths, a stale-width vector is not
   * merely useless, it is invisible -- and without this check it would never be
   * replaced, because the column is non-null.
   */
  entriesNeedingEmbedding(
    dimensions?: number,
    limit: number = 500,
  ): Array<{ key: string; value: string }> {
    const stale: string[] = [];
    for (const row of this.getAllEmbeddings()) {
      const vec = fromBlob(row.embedding);
      if (vec === null || (dimensions !== undefined && vec.length !== dimensions)) {
        stale.push(row.key);
        if (stale.length >= limit) break;
      }
    }
    if (stale.length === 0) return [];

    const placeholders = stale.map(() => "?").join(",");
    return this.db
      .prepare(`SELECT key, value FROM semantic WHERE key IN (${placeholders})`)
      .all(...stale) as unknown as Array<{ key: string; value: string }>;
  }

  listSemantic(prefix?: string, limit: number = 100): SemanticEntry[] {
    if (prefix) {
      return this.db.prepare("SELECT * FROM semantic WHERE key LIKE ? ORDER BY updated_at DESC LIMIT ?")
        .all(`${prefix}%`, limit) as unknown as SemanticEntry[];
    }
    return this.db.prepare("SELECT * FROM semantic ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as unknown as SemanticEntry[];
  }

  searchSemantic(query: string, limit: number = 10): SemanticEntry[] {
    // FTS5 tokenizes on whitespace/punctuation, so an unspaced CJK run (e.g.
    // a natural Chinese sentence) becomes a single token and never matches a
    // substring. Split CJK runs into bigrams and rank by substring IDF.
    const terms = buildSearchTerms(query);
    if (terms.length === 0) return [];

    if (!this.hasFTS5 || CJK_CHAR.test(query)) {
      return this._searchSemanticFallback(terms, limit);
    }

    // Build FTS5 query — quote each term for safety
    const ftsQuery = terms.map(t => `"${t.replace(/"/g, '""')}"`).join(" OR ");

    try {
      // SAFETY: the SELECT list matches SemanticEntry's fields exactly; the
      // SQLite wrapper is untyped, so this cast is the column contract.
      const rows = this.db.prepare(`
        SELECT s.key, s.value, s.confidence, s.source, s.created_at, s.updated_at, s.last_accessed
        FROM semantic s
        JOIN semantic_fts fts ON s.rowid = fts.rowid
        WHERE semantic_fts MATCH ?
        ORDER BY bm25(semantic_fts)
        LIMIT ?
      `).all(ftsQuery, limit) as unknown as SemanticEntry[];
      if (rows.length > 0) return rows;
      return this._searchSemanticFallback(terms, limit);
    } catch {
      // FTS query failed — fall back to substring matching
      return this._searchSemanticFallback(terms, limit);
    }
  }

  private _searchSemanticFallback(terms: string[], limit: number): SemanticEntry[] {
    if (terms.length === 0) return [];
    // SAFETY: SELECT * on semantic returns the SemanticEntry columns.
    const all = this.db.prepare("SELECT * FROM semantic").all() as unknown as SemanticEntry[];
    return rankByTerms(all, terms, entry => `${entry.key} ${entry.value}`, limit);
  }

  touchAccessed(keys: string[]): void {
    if (keys.length === 0) return;
    const stmt = this.db.prepare("UPDATE semantic SET last_accessed = datetime('now') WHERE key = ?");
    for (const key of keys) {
      stmt.run(key.toLowerCase());
    }
  }

  // ─── Lessons ─────────────────────────────────────────────────────

  addLesson(rule: string, category: string = "general", source: string = "consolidation", negative: boolean = false, project?: string): { success: boolean; id?: string; reason?: string } {
    const trimmed = rule.trim();
    if (!trimmed) return { success: false, reason: "empty rule" };

    const normalizedCategory = category.trim().toLowerCase() || "general";

    return this.withLock(() => {
      // Exact-match dedup (case-insensitive)
      const existing = this.db.prepare(
        "SELECT id FROM lessons WHERE LOWER(TRIM(rule)) = LOWER(?) AND is_deleted = 0"
      ).get(trimmed.toLowerCase()) as { id: string } | undefined;
      if (existing) return { success: false as const, reason: "duplicate" as const, id: existing.id };

      // Jaccard dedup
      const allRules = this.db.prepare("SELECT id, rule FROM lessons WHERE is_deleted = 0").all() as { id: string; rule: string }[];
      for (const r of allRules) {
        if (jaccard(trimmed, r.rule) >= 0.7) {
          return { success: false as const, reason: "similar" as const, id: r.id };
        }
      }

      const id = crypto.randomUUID();
      this.db.prepare(
        "INSERT INTO lessons (id, rule, category, source, negative, project) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(id, trimmed, normalizedCategory, source, negative ? 1 : 0, project ?? null);

      this.logEvent("create", "lesson", id, trimmed.slice(0, 100));
      return { success: true as const, id };
    });
  }

  getLesson(id: string): LessonEntry | undefined {
    const row = this.db.prepare("SELECT * FROM lessons WHERE id = ? AND is_deleted = 0").get(id) as any;
    if (!row) return undefined;
    return { ...row, negative: !!row.negative };
  }

  /**
   * List lessons, optionally filtered by category and/or project.
   *
   * Project filtering:
   * - If `project` is provided, returns lessons where `project = slug` OR `project IS NULL`
   *   (NULL = user-authored or pre-migration lessons, treated as global).
   * - If `project` is not provided, returns all lessons (no project filter).
   */
  listLessons(category?: string, limit: number = 50, project?: string): LessonEntry[] {
    let rows: any[];
    if (category && project) {
      const normalizedCategory = category.trim().toLowerCase();
      rows = this.db.prepare(
        "SELECT * FROM lessons WHERE category = ? AND (project = ? OR project IS NULL) AND is_deleted = 0 ORDER BY created_at DESC LIMIT ?"
      ).all(normalizedCategory, project, limit);
    } else if (category) {
      const normalizedCategory = category.trim().toLowerCase();
      rows = this.db.prepare("SELECT * FROM lessons WHERE category = ? AND is_deleted = 0 ORDER BY created_at DESC LIMIT ?")
        .all(normalizedCategory, limit);
    } else if (project) {
      rows = this.db.prepare(
        "SELECT * FROM lessons WHERE (project = ? OR project IS NULL) AND is_deleted = 0 ORDER BY created_at DESC LIMIT ?"
      ).all(project, limit);
    } else {
      rows = this.db.prepare("SELECT * FROM lessons WHERE is_deleted = 0 ORDER BY created_at DESC LIMIT ?")
        .all(limit);
    }
    return rows.map(r => ({ ...r, negative: !!r.negative, project: r.project ?? null }));
  }

  /**
   * Search lessons by relevance to a query. Uses FTS5 when available,
   * falls back to substring matching. Returns lessons ranked by relevance.
   */
  searchLessons(query: string, limit: number = 20): LessonEntry[] {
    const terms = buildSearchTerms(query);
    if (terms.length === 0) return [];

    if (!this.hasFTS5 || CJK_CHAR.test(query)) {
      return this._searchLessonsFallback(terms, limit);
    }

    const ftsQuery = terms.map(t => `"${t.replace(/"/g, '""')}"`).join(" OR ");

    try {
      const rows = this.db.prepare(`
        SELECT l.id, l.rule, l.category, l.source, l.negative, l.created_at, l.project
        FROM lessons l
        JOIN lessons_fts fts ON l.rowid = fts.rowid
        WHERE lessons_fts MATCH ? AND l.is_deleted = 0
        ORDER BY bm25(lessons_fts)
        LIMIT ?
      `).all(ftsQuery, limit) as any[];
      const mapped = rows.map(r => ({ ...r, negative: !!r.negative, project: r.project ?? null }));
      if (mapped.length > 0) return mapped;
      return this._searchLessonsFallback(terms, limit);
    } catch {
      return this._searchLessonsFallback(terms, limit);
    }
  }

  private _searchLessonsFallback(terms: string[], limit: number): LessonEntry[] {
    if (terms.length === 0) return [];
    const all = this.db.prepare("SELECT * FROM lessons WHERE is_deleted = 0").all() as any[];
    const ranked = rankByTerms(all, terms, entry => `${entry.rule} ${entry.category}`, limit);
    return ranked.map(entry => ({ ...entry, negative: !!entry.negative, project: entry.project ?? null }));
  }

  deleteLesson(id: string): boolean {
    return this.withLock(() => {
      // Support both full UUIDs and prefix matches (e.g. first 8 chars)
      let result = this.db.prepare("UPDATE lessons SET is_deleted = 1 WHERE id = ? AND is_deleted = 0").run(id);
      if (result.changes === 0 && id.length < 36) {
        // Try prefix match — ensure it's unambiguous
        const matches = this.db.prepare("SELECT id FROM lessons WHERE id LIKE ? AND is_deleted = 0").all(`${id}%`) as { id: string }[];
        if (matches.length === 1) {
          result = this.db.prepare("UPDATE lessons SET is_deleted = 1 WHERE id = ? AND is_deleted = 0").run(matches[0].id);
          if (result.changes > 0) this.logEvent("delete", "lesson", matches[0].id);
          return true;
        }
      }
      if (result.changes > 0) this.logEvent("delete", "lesson", id);
      return result.changes > 0;
    });
  }

  // ─── Events ──────────────────────────────────────────────────────

  private logEvent(eventType: string, memoryType: string, key: string, details: string = ""): void {
    this.db.prepare(
      "INSERT INTO events (event_type, memory_type, memory_key, details) VALUES (?, ?, ?, ?)"
    ).run(eventType, memoryType, key, details);
  }

  listEvents(limit: number = 50): MemoryEvent[] {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as unknown as MemoryEvent[];
  }

  // ─── Stats ───────────────────────────────────────────────────────

  stats(): { semantic: number; lessons: number; events: number } {
    const semantic = (this.db.prepare("SELECT COUNT(*) as c FROM semantic").get() as any).c;
    const lessons = (this.db.prepare("SELECT COUNT(*) as c FROM lessons WHERE is_deleted = 0").get() as any).c;
    const events = (this.db.prepare("SELECT COUNT(*) as c FROM events").get() as any).c;
    return { semantic, lessons, events };
  }

  close(): void {
    this.db.close();
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────

// FTS5's unicode61 tokenizer treats an unspaced CJK run as one token, so a
// natural sentence query matches nothing. Split each run into character
// bigrams (a single character stays as-is) and keep non-CJK tokens as words.
const CJK_RUN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g;
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

function buildSearchTerms(query: string, maxTerms: number = 40): string[] {
  const terms: string[] = [];
  for (const chunk of query.trim().split(/\s+/).filter(Boolean)) {
    const cjkRuns = chunk.match(CJK_RUN);
    if (cjkRuns && cjkRuns.length > 0) {
      for (const run of cjkRuns) {
        if (run.length === 1) {
          terms.push(run);
        } else {
          for (let i = 0; i < run.length - 1; i++) {
            terms.push(run.slice(i, i + 2));
          }
        }
      }
      const rest = chunk.replace(CJK_RUN, " ").trim().toLowerCase();
      if (rest) {
        terms.push(...rest.split(/\s+/).filter(Boolean));
      }
    } else {
      terms.push(chunk.toLowerCase());
    }
  }
  // Drop punctuation-only tokens (e.g. "，") that would match almost everything.
  return [...new Set(terms.filter(t => /[\p{L}\p{N}]/u.test(t)))].slice(0, maxTerms);
}

/**
 * Rank rows by IDF-weighted substring matches over the given terms.
 * Rare terms (low document frequency) contribute more, and rows matching more
 * distinct terms rank higher. Used for CJK queries and as the fallback when
 * FTS5 is unavailable.
 */
function rankByTerms<T>(
  rows: T[],
  terms: string[],
  textOf: (row: T) => string,
  limit: number,
): T[] {
  if (rows.length === 0 || terms.length === 0) return [];
  const docs = rows.map(row => textOf(row).toLowerCase());
  const weights = terms.map(term => {
    let df = 0;
    for (const doc of docs) {
      if (doc.includes(term)) df++;
    }
    return df === 0 ? 0 : Math.log(1 + rows.length / df);
  });

  const scored: Array<{ row: T; score: number; hits: number }> = [];
  for (let i = 0; i < docs.length; i++) {
    let score = 0;
    let hits = 0;
    for (let j = 0; j < terms.length; j++) {
      if (weights[j] > 0 && docs[i].includes(terms[j])) {
        score += weights[j];
        hits++;
      }
    }
    if (hits > 0) scored.push({ row: rows[i], score, hits });
  }
  scored.sort((a, b) => b.score - a.score || b.hits - a.hits);
  return scored.slice(0, limit).map(item => item.row);
}

function jaccard(a: string, b: string): number {
  const setA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const setB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (setA.size === 0 && setB.size === 0) return 1;
  const intersection = new Set([...setA].filter(x => setB.has(x)));
  const union = new Set([...setA, ...setB]);
  return intersection.size / union.size;
}
