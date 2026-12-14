// src/index.ts
import { Type } from "typebox";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// src/store.ts
import { createRequire } from "node:module";
import { mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";

// src/vector.ts
function cosine(a, b) {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    magA += x * x;
    magB += y * y;
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}
function fromBlob(b) {
  if (!b || b.byteLength === 0 || b.byteLength % 4 !== 0) return null;
  if (b.byteOffset % 4 === 0) {
    return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  }
  const copy = Uint8Array.prototype.slice.call(b);
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}

// src/store.ts
var _require = createRequire(import.meta.url);
var isBun = typeof globalThis.Bun !== "undefined";
var DatabaseSync = isBun ? _require("bun:sqlite").Database : _require("node:sqlite").DatabaseSync;
var MemoryStore = class {
  db;
  writeLock = Promise.resolve();
  hasFTS5 = false;
  constructor(dbPath) {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }
  migrate() {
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
    try {
      this.db.exec(`ALTER TABLE semantic ADD COLUMN last_accessed TEXT`);
    } catch {
    }
    try {
      this.db.exec(`ALTER TABLE lessons ADD COLUMN project TEXT`);
    } catch {
    }
    try {
      this.db.exec(`ALTER TABLE semantic ADD COLUMN embedding BLOB`);
    } catch {
    }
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
      this.db.exec(`INSERT INTO semantic_fts(semantic_fts) VALUES('rebuild')`);
      this.db.exec(`INSERT INTO lessons_fts(lessons_fts) VALUES('rebuild')`);
      this.hasFTS5 = true;
    } catch {
      this.hasFTS5 = false;
    }
  }
  /**
   * Serialize async callers so concurrent read-modify-write cycles
   * (e.g. two consolidation calls) don't clobber each other.
   */
  withLock(fn) {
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
  getSemantic(key) {
    const normalized = key.toLowerCase();
    return this.db.prepare("SELECT * FROM semantic WHERE key = ?").get(normalized);
  }
  setSemantic(key, value, confidence = 0.8, source = "consolidation") {
    const normalized = key.toLowerCase();
    this.withLock(() => {
      const existing = this.db.prepare("SELECT * FROM semantic WHERE key = ?").get(normalized);
      if (existing && existing.confidence > confidence) return;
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
  deleteSemantic(key) {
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
  setEmbedding(key, embedding) {
    const normalized = key.toLowerCase();
    const blob = Buffer.from(new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength));
    this.db.prepare("UPDATE semantic SET embedding = ? WHERE key = ?").run(blob, normalized);
  }
  /**
   * Return all semantic keys with their raw embedding BLOBs.
   * Used for in-memory cosine similarity at query time.
   * Entries without an embedding have embedding = null.
   */
  getAllEmbeddings() {
    return this.db.prepare("SELECT key, embedding FROM semantic ORDER BY updated_at DESC").all();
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
  searchSemanticByVector(queryVector, limit = 10, minScore = 0.15) {
    const scored = [];
    for (const row of this.getAllEmbeddings()) {
      const vec = fromBlob(row.embedding);
      if (!vec) continue;
      const score = cosine(queryVector, vec);
      if (score >= minScore) scored.push({ key: row.key, score });
    }
    if (scored.length === 0) return [];
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);
    const placeholders = top.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT * FROM semantic WHERE key IN (${placeholders})`).all(...top.map((t) => t.key));
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return top.map((t) => byKey.get(t.key)).filter((r) => r !== void 0);
  }
  /** How much of the store is embedded. Surfaced by memory_stats. */
  embeddingCoverage() {
    const rows = this.getAllEmbeddings();
    return {
      embedded: rows.filter((r) => fromBlob(r.embedding) !== null).length,
      total: rows.length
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
  entriesNeedingEmbedding(dimensions, limit = 500) {
    const stale = [];
    for (const row of this.getAllEmbeddings()) {
      const vec = fromBlob(row.embedding);
      if (vec === null || dimensions !== void 0 && vec.length !== dimensions) {
        stale.push(row.key);
        if (stale.length >= limit) break;
      }
    }
    if (stale.length === 0) return [];
    const placeholders = stale.map(() => "?").join(",");
    return this.db.prepare(`SELECT key, value FROM semantic WHERE key IN (${placeholders})`).all(...stale);
  }
  listSemantic(prefix, limit = 100) {
    if (prefix) {
      return this.db.prepare("SELECT * FROM semantic WHERE key LIKE ? ORDER BY updated_at DESC LIMIT ?").all(`${prefix}%`, limit);
    }
    return this.db.prepare("SELECT * FROM semantic ORDER BY updated_at DESC LIMIT ?").all(limit);
  }
  searchSemantic(query, limit = 10) {
    const terms = buildSearchTerms(query);
    if (terms.length === 0) return [];
    if (!this.hasFTS5 || CJK_CHAR.test(query)) {
      return this._searchSemanticFallback(terms, limit);
    }
    const ftsQuery = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
    try {
      const rows = this.db.prepare(`
        SELECT s.key, s.value, s.confidence, s.source, s.created_at, s.updated_at, s.last_accessed
        FROM semantic s
        JOIN semantic_fts fts ON s.rowid = fts.rowid
        WHERE semantic_fts MATCH ?
        ORDER BY bm25(semantic_fts)
        LIMIT ?
      `).all(ftsQuery, limit);
      if (rows.length > 0) return rows;
      return this._searchSemanticFallback(terms, limit);
    } catch {
      return this._searchSemanticFallback(terms, limit);
    }
  }
  _searchSemanticFallback(terms, limit) {
    if (terms.length === 0) return [];
    const all = this.db.prepare("SELECT * FROM semantic").all();
    return rankByTerms(all, terms, (entry) => `${entry.key} ${entry.value}`, limit);
  }
  touchAccessed(keys) {
    if (keys.length === 0) return;
    const stmt = this.db.prepare("UPDATE semantic SET last_accessed = datetime('now') WHERE key = ?");
    for (const key of keys) {
      stmt.run(key.toLowerCase());
    }
  }
  // ─── Lessons ─────────────────────────────────────────────────────
  addLesson(rule, category = "general", source = "consolidation", negative = false, project) {
    const trimmed = rule.trim();
    if (!trimmed) return { success: false, reason: "empty rule" };
    const normalizedCategory = category.trim().toLowerCase() || "general";
    return this.withLock(() => {
      const existing = this.db.prepare(
        "SELECT id FROM lessons WHERE LOWER(TRIM(rule)) = LOWER(?) AND is_deleted = 0"
      ).get(trimmed.toLowerCase());
      if (existing) return { success: false, reason: "duplicate", id: existing.id };
      const allRules = this.db.prepare("SELECT id, rule FROM lessons WHERE is_deleted = 0").all();
      for (const r of allRules) {
        if (jaccard(trimmed, r.rule) >= 0.7) {
          return { success: false, reason: "similar", id: r.id };
        }
      }
      const id = crypto.randomUUID();
      this.db.prepare(
        "INSERT INTO lessons (id, rule, category, source, negative, project) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(id, trimmed, normalizedCategory, source, negative ? 1 : 0, project ?? null);
      this.logEvent("create", "lesson", id, trimmed.slice(0, 100));
      return { success: true, id };
    });
  }
  getLesson(id) {
    const row = this.db.prepare("SELECT * FROM lessons WHERE id = ? AND is_deleted = 0").get(id);
    if (!row) return void 0;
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
  listLessons(category, limit = 50, project) {
    let rows;
    if (category && project) {
      const normalizedCategory = category.trim().toLowerCase();
      rows = this.db.prepare(
        "SELECT * FROM lessons WHERE category = ? AND (project = ? OR project IS NULL) AND is_deleted = 0 ORDER BY created_at DESC LIMIT ?"
      ).all(normalizedCategory, project, limit);
    } else if (category) {
      const normalizedCategory = category.trim().toLowerCase();
      rows = this.db.prepare("SELECT * FROM lessons WHERE category = ? AND is_deleted = 0 ORDER BY created_at DESC LIMIT ?").all(normalizedCategory, limit);
    } else if (project) {
      rows = this.db.prepare(
        "SELECT * FROM lessons WHERE (project = ? OR project IS NULL) AND is_deleted = 0 ORDER BY created_at DESC LIMIT ?"
      ).all(project, limit);
    } else {
      rows = this.db.prepare("SELECT * FROM lessons WHERE is_deleted = 0 ORDER BY created_at DESC LIMIT ?").all(limit);
    }
    return rows.map((r) => ({ ...r, negative: !!r.negative, project: r.project ?? null }));
  }
  /**
   * Search lessons by relevance to a query. Uses FTS5 when available,
   * falls back to substring matching. Returns lessons ranked by relevance.
   */
  searchLessons(query, limit = 20) {
    const terms = buildSearchTerms(query);
    if (terms.length === 0) return [];
    if (!this.hasFTS5 || CJK_CHAR.test(query)) {
      return this._searchLessonsFallback(terms, limit);
    }
    const ftsQuery = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
    try {
      const rows = this.db.prepare(`
        SELECT l.id, l.rule, l.category, l.source, l.negative, l.created_at, l.project
        FROM lessons l
        JOIN lessons_fts fts ON l.rowid = fts.rowid
        WHERE lessons_fts MATCH ? AND l.is_deleted = 0
        ORDER BY bm25(lessons_fts)
        LIMIT ?
      `).all(ftsQuery, limit);
      const mapped = rows.map((r) => ({ ...r, negative: !!r.negative, project: r.project ?? null }));
      if (mapped.length > 0) return mapped;
      return this._searchLessonsFallback(terms, limit);
    } catch {
      return this._searchLessonsFallback(terms, limit);
    }
  }
  _searchLessonsFallback(terms, limit) {
    if (terms.length === 0) return [];
    const all = this.db.prepare("SELECT * FROM lessons WHERE is_deleted = 0").all();
    const ranked = rankByTerms(all, terms, (entry) => `${entry.rule} ${entry.category}`, limit);
    return ranked.map((entry) => ({ ...entry, negative: !!entry.negative, project: entry.project ?? null }));
  }
  deleteLesson(id) {
    return this.withLock(() => {
      let result = this.db.prepare("UPDATE lessons SET is_deleted = 1 WHERE id = ? AND is_deleted = 0").run(id);
      if (result.changes === 0 && id.length < 36) {
        const matches = this.db.prepare("SELECT id FROM lessons WHERE id LIKE ? AND is_deleted = 0").all(`${id}%`);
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
  logEvent(eventType, memoryType, key, details = "") {
    this.db.prepare(
      "INSERT INTO events (event_type, memory_type, memory_key, details) VALUES (?, ?, ?, ?)"
    ).run(eventType, memoryType, key, details);
  }
  listEvents(limit = 50) {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit);
  }
  // ─── Stats ───────────────────────────────────────────────────────
  stats() {
    const semantic = this.db.prepare("SELECT COUNT(*) as c FROM semantic").get().c;
    const lessons = this.db.prepare("SELECT COUNT(*) as c FROM lessons WHERE is_deleted = 0").get().c;
    const events = this.db.prepare("SELECT COUNT(*) as c FROM events").get().c;
    return { semantic, lessons, events };
  }
  close() {
    this.db.close();
  }
};
var CJK_RUN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g;
var CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
function buildSearchTerms(query, maxTerms = 40) {
  const terms = [];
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
  return [...new Set(terms.filter((t) => /[\p{L}\p{N}]/u.test(t)))].slice(0, maxTerms);
}
function rankByTerms(rows, terms, textOf, limit) {
  if (rows.length === 0 || terms.length === 0) return [];
  const docs = rows.map((row) => textOf(row).toLowerCase());
  const weights = terms.map((term) => {
    let df = 0;
    for (const doc of docs) {
      if (doc.includes(term)) df++;
    }
    return df === 0 ? 0 : Math.log(1 + rows.length / df);
  });
  const scored = [];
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
  return scored.slice(0, limit).map((item) => item.row);
}
function jaccard(a, b) {
  const setA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const setB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (setA.size === 0 && setB.size === 0) return 1;
  const intersection = new Set([...setA].filter((x) => setB.has(x)));
  const union = /* @__PURE__ */ new Set([...setA, ...setB]);
  return intersection.size / union.size;
}

// src/injector.ts
import { createHash } from "node:crypto";
import os from "node:os";
var MAX_CONTEXT_CHARS = 8e3;
var SEARCH_LIMIT = 15;
var LESSON_SEARCH_LIMIT = 15;
var NOTHING_RECALLED = { semantic: /* @__PURE__ */ new Set(), lessons: /* @__PURE__ */ new Set() };
function semanticRecallId(entry) {
  return `${entry.key}#${createHash("sha256").update(entry.value).digest("hex").slice(0, 12)}`;
}
async function buildContextBlock(store, cwd, prompt, config, recalled = NOTHING_RECALLED) {
  if (prompt?.trim()) {
    return buildSelectiveBlock(store, prompt, cwd, config, recalled);
  }
  return buildFallbackBlock(store, cwd);
}
async function buildSelectiveBlock(store, prompt, cwd, config, recalled) {
  const sections = [];
  let semanticCount = 0;
  let lessonCount = 0;
  const mode = config?.lessonInjection ?? "all";
  const results = store.searchSemantic(prompt, SEARCH_LIMIT);
  const slug = cwd ? projectSlug(cwd) : "";
  if (slug) {
    const projectResults = store.searchSemantic(slug, 5);
    const seen2 = new Set(results.map((r) => r.key));
    for (const r of projectResults) {
      if (!seen2.has(r.key)) {
        results.push(r);
        seen2.add(r.key);
      }
    }
  }
  const filteredResults = slug ? results.filter((r) => {
    if (!r.key.startsWith("project.")) return true;
    const parts = r.key.split(".");
    return parts.length >= 2 && parts[1] === slug;
  }) : results;
  const seen = new Set(filteredResults.map((r) => r.key));
  const expandedPrefixes = /* @__PURE__ */ new Set();
  for (const r of [...filteredResults]) {
    const prefix = keyDomainPrefix(r.key);
    if (!prefix || expandedPrefixes.has(prefix)) continue;
    expandedPrefixes.add(prefix);
    for (const sibling of store.listSemantic(prefix, 5)) {
      if (!seen.has(sibling.key)) {
        filteredResults.push(sibling);
        seen.add(sibling.key);
      }
    }
  }
  const freshSemantic = filteredResults.filter((r) => !recalled.semantic.has(semanticRecallId(r)));
  const semanticLines = freshSemantic.map((r) => ({ id: semanticRecallId(r), line: formatSemantic(r) }));
  if (semanticLines.length > 0) {
    sections.push(formatSection("Relevant Memory", semanticLines.map((l) => l.line)));
    semanticCount = semanticLines.length;
  }
  const lessons = (mode === "selective" ? getRelevantLessons(store, prompt, cwd) : store.listLessons(void 0, 50, slug || void 0)).filter((l) => !recalled.lessons.has(l.id));
  const lessonLines = lessonSections(lessons, sections);
  lessonCount = lessons.length;
  if (sections.length === 0) {
    return { text: "", stats: { semantic: 0, lessons: 0 }, included: { semantic: [], lessons: [] } };
  }
  const text = capped(`<memory>
${sections.join("\n")}

${MEMORY_DRIFT_CAVEAT}
</memory>`);
  const included = { semantic: shownIn(text, semanticLines), lessons: shownIn(text, lessonLines) };
  store.touchAccessed(freshSemantic.filter((r) => included.semantic.includes(semanticRecallId(r))).map((r) => r.key));
  return { text, stats: { semantic: semanticCount, lessons: lessonCount }, included };
}
function lessonSections(lessons, sections) {
  const tag = (l) => l.category !== "general" ? ` [${l.category}]` : "";
  const corrections = lessons.filter((l) => l.negative).map((l) => ({ id: l.id, line: `DON'T: ${l.rule}${tag(l)}` }));
  const positives = lessons.filter((l) => !l.negative).map((l) => ({ id: l.id, line: `${l.rule}${tag(l)}` }));
  if (corrections.length > 0) sections.push(formatSection("Learned Corrections", corrections.map((l) => l.line)));
  if (positives.length > 0) sections.push(formatSection("Validated Approaches", positives.map((l) => l.line)));
  return [...corrections, ...positives];
}
function capped(text) {
  return text.length > MAX_CONTEXT_CHARS ? text.slice(0, MAX_CONTEXT_CHARS - 20) + "\n... (truncated)\n</memory>" : text;
}
function shownIn(text, lines) {
  return lines.filter((l) => text.includes(`
- ${l.line}
`)).map((l) => l.id);
}
function getRelevantLessons(store, prompt, cwd) {
  const seen = /* @__PURE__ */ new Set();
  const result = [];
  function add(lessons) {
    for (const l of lessons) {
      if (!seen.has(l.id)) {
        seen.add(l.id);
        result.push(l);
      }
    }
  }
  add(store.searchLessons(prompt, LESSON_SEARCH_LIMIT));
  const slug = cwd ? projectSlug(cwd) : "";
  if (slug) {
    add(store.searchLessons(slug, 5));
  }
  add(store.listLessons("general", 10));
  return result.slice(0, LESSON_SEARCH_LIMIT);
}
function buildFallbackBlock(store, cwd) {
  const sections = [];
  let semanticCount = 0;
  let lessonCount = 0;
  const prefs = store.listSemantic("pref.", 50);
  if (prefs.length > 0) {
    sections.push(formatSection("User Preferences", prefs.map(formatSemantic)));
    semanticCount += prefs.length;
  }
  const projects = store.listSemantic("project.", 50);
  const slug = cwd ? projectSlug(cwd) : "";
  const relevant = slug ? projects.filter((p) => {
    const parts = p.key.split(".");
    return parts.length >= 2 && parts[1] === slug;
  }) : projects;
  if (relevant.length > 0) {
    sections.push(formatSection("Project Context", relevant.map(formatSemantic)));
    semanticCount += relevant.length;
  }
  const tools = store.listSemantic("tool.", 20);
  if (tools.length > 0) {
    sections.push(formatSection("Tool Preferences", tools.map(formatSemantic)));
    semanticCount += tools.length;
  }
  const lessons = store.listLessons(void 0, 50, slug || void 0);
  lessonSections(lessons, sections);
  lessonCount = lessons.length;
  const user = store.listSemantic("user.", 10);
  if (user.length > 0) {
    sections.push(formatSection("User", user.map(formatSemantic)));
    semanticCount += user.length;
  }
  if (sections.length === 0) {
    return { text: "", stats: { semantic: 0, lessons: 0 }, included: { semantic: [], lessons: [] } };
  }
  const text = capped(`<memory>
${sections.join("\n")}

${MEMORY_DRIFT_CAVEAT}
</memory>`);
  return { text, stats: { semantic: semanticCount, lessons: lessonCount }, included: { semantic: [], lessons: [] } };
}
var STALE_WARNING_DAYS = 30;
var VERY_STALE_DAYS = 90;
function formatSection(title, items) {
  return `## ${title}
${items.map((i) => `- ${i}`).join("\n")}`;
}
function formatSemantic(entry) {
  const key = entry.key.split(".").slice(1).join(".");
  const ageDays = daysSince(entry.updated_at);
  const staleTag = ageDays >= VERY_STALE_DAYS ? ` \u26A0\uFE0F ${ageDays}d old \u2014 verify before acting on this` : ageDays >= STALE_WARNING_DAYS ? ` (${ageDays}d ago)` : "";
  return `${key}: ${entry.value}${staleTag}`;
}
function daysSince(dateStr) {
  try {
    const then = new Date(dateStr).getTime();
    const now = Date.now();
    return Math.floor((now - then) / (1e3 * 60 * 60 * 24));
  } catch {
    return 0;
  }
}
var MEMORY_DRIFT_CAVEAT = `## Before acting on memory
- Memory records can become stale. If a memory names a file, function, or flag \u2014 verify it still exists before recommending it. "The memory says X exists" is not the same as "X exists now."
- If a recalled memory conflicts with what you observe in the current code or project state, trust what you observe now.
- Memories about project state (deadlines, decisions, architecture) decay fastest \u2014 check if still relevant.`;
function keyDomainPrefix(key) {
  const parts = key.split(".");
  return parts.length >= 3 ? parts.slice(0, 2).join(".") : null;
}
function projectSlug(cwd) {
  const parts = cwd.split("/").filter(Boolean);
  const skip = /* @__PURE__ */ new Set(["workplace", "local", "home", "src", "scratch", os.userInfo().username]);
  for (const p of parts.reverse()) {
    if (!skip.has(p.toLowerCase()) && p.length > 1) return p.toLowerCase();
  }
  return "";
}

// src/embedder.ts
var DEFAULTS = {
  openai: { model: "text-embedding-3-small", dimensions: 512, baseUrl: "https://api.openai.com", sendDimensions: true },
  bedrock: {
    model: "amazon.titan-embed-text-v2:0",
    region: "us-east-1",
    profile: "default",
    dimensions: 512
  },
  ollama: { model: "nomic-embed-text", url: "http://localhost:11434" },
  mistral: { model: "mistral-embed", dimensions: 1024, baseUrl: "https://api.mistral.ai", sendDimensions: false },
  "openai-compatible": { model: "text-embedding-3-small", dimensions: 512, sendDimensions: false }
};
var API_KEY_ENV = {
  openai: "OPENAI_API_KEY",
  mistral: "MISTRAL_API_KEY"
};
function requireApiKey(type, configured) {
  const envVar = API_KEY_ENV[type];
  const key = configured || process.env[envVar] || "";
  if (!key) throw new Error(`${type} embeddings need an API key`);
  return key;
}
function createEmbedder(config) {
  const defaults = DEFAULTS[config.type] ?? {};
  const merged = { ...defaults, ...config };
  switch (merged.type) {
    case "openai":
      return new OpenAICompatibleEmbedder(
        requireApiKey("openai", merged.apiKey),
        merged.model,
        merged.dimensions,
        merged.baseUrl || "https://api.openai.com",
        merged.sendDimensions ?? true
      );
    case "mistral":
      return new OpenAICompatibleEmbedder(
        requireApiKey("mistral", merged.apiKey),
        merged.model,
        merged.dimensions,
        merged.baseUrl || "https://api.mistral.ai",
        merged.sendDimensions ?? false
      );
    case "openai-compatible": {
      if (!merged.baseUrl) throw new Error("openai-compatible requires baseUrl");
      return new OpenAICompatibleEmbedder(
        merged.apiKey || "",
        merged.model,
        merged.dimensions,
        merged.baseUrl,
        merged.sendDimensions ?? false
      );
    }
    case "bedrock":
      return new BedrockEmbedder(
        merged.profile,
        merged.region,
        merged.model,
        merged.dimensions
      );
    case "ollama":
      return new OllamaEmbedder(merged.url, merged.model);
    default:
      throw new Error(`Unknown embedder type: ${merged.type}`);
  }
}
function diagnoseEmbedderError(err, config, packageRoot) {
  const cfg = { ...DEFAULTS[config.type], ...config };
  const e = err ?? {};
  const message = String(e.message ?? err);
  const firstLine = message.split("\n")[0].slice(0, 200);
  const code = e.code ?? e.cause?.code;
  const settings = "the memory.embedding block in settings.json";
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /Cannot find (package|module)/.test(message)) {
    if (message.includes("@aws-sdk/")) {
      return {
        reason: "the AWS SDK that the bedrock provider needs is not installed (it is an optional dependency, so it was omitted or its install failed)",
        hint: `Run \`npm install --omit=dev --include=optional\` in ${packageRoot}, or switch memory.embedding.type to openai, mistral, ollama or openai-compatible, which need no SDK.`
      };
    }
    return {
      reason: `a module it needs is missing (${firstLine})`,
      hint: "Reinstall the package: `pi install npm:@samfp/pi-memory`."
    };
  }
  const needsKey = /^(\w+) embeddings need an API key$/.exec(message);
  if (needsKey) {
    const envVar = API_KEY_ENV[config.type] ?? "the provider's API key variable";
    return {
      reason: `no API key is configured for ${needsKey[1]} embeddings`,
      hint: `Set memory.embedding.apiKey, or export ${envVar} before starting pi.`
    };
  }
  if (config.type === "bedrock") {
    const where = `profile "${cfg.profile}", region ${cfg.region}`;
    if (e.name === "CredentialsProviderError" && /^Command failed:|credential_process (returned|did not return)/.test(message)) {
      const stderr = message.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
      const detail = message.startsWith("Command failed:") ? stderr.at(-1) ?? "no error output" : firstLine;
      return {
        reason: `the credential_process for ${where} failed (${detail.slice(0, 300)})`,
        hint: `Run \`aws sts get-caller-identity --profile ${cfg.profile}\` to see the full error. If the process relies on a login session, renew it, then run /reload or start a new session.`
      };
    }
    if (e.name === "CredentialsProviderError" || /could not (resolve|load) credentials/i.test(message)) {
      return {
        reason: `no AWS credentials were found for ${where}`,
        hint: `Configure that profile (for SSO: \`aws sso login --profile ${cfg.profile}\`), or set memory.embedding.profile to one that exists.`
      };
    }
    if (/expired/i.test(`${e.name} ${message}`)) {
      return {
        reason: `the AWS credentials for ${where} have expired`,
        hint: "Refresh them, then run /reload or start a new session."
      };
    }
    if (e.name === "AccessDeniedException" || e.name === "UnrecognizedClientException" || e.$metadata?.httpStatusCode === 403) {
      return {
        reason: `Bedrock refused ${cfg.model} for ${where} (${e.name ?? "403"})`,
        hint: `Check that the profile may call bedrock:InvokeModel and that access to ${cfg.model} is enabled in ${cfg.region}.`
      };
    }
    if (e.name === "ValidationException" || e.name === "ResourceNotFoundException") {
      return {
        reason: `Bedrock rejected the request for ${cfg.model} in ${cfg.region}: ${firstLine}`,
        hint: "Check memory.embedding.model, region and dimensions (Titan v2 accepts 256, 512 or 1024)."
      };
    }
  }
  const http = /^(?:Embeddings API|Ollama) (\d{3})\b/.exec(message);
  if (http) {
    const status = Number(http[1]);
    if (status === 401 || status === 403) {
      return {
        reason: `the embeddings API rejected the API key (HTTP ${status})`,
        hint: "Check memory.embedding.apiKey (or the provider's API key environment variable)."
      };
    }
    if (status === 404) {
      return config.type === "ollama" ? {
        reason: `Ollama has no model named ${cfg.model}`,
        hint: `Run \`ollama pull ${cfg.model}\`.`
      } : {
        reason: `the embeddings endpoint or model was not found (HTTP 404, model ${cfg.model})`,
        hint: "Check memory.embedding.baseUrl and memory.embedding.model."
      };
    }
    if (status === 429) {
      return {
        reason: "the embeddings API is rate limiting requests (HTTP 429)",
        hint: "This is usually transient; semantic results return once the limit resets."
      };
    }
  }
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || /fetch failed/i.test(message)) {
    const target = config.type === "ollama" ? cfg.url : cfg.baseUrl;
    return config.type === "ollama" ? {
      reason: `Ollama is not reachable at ${target}`,
      hint: `Start it (\`ollama serve\`) and pull the model (\`ollama pull ${cfg.model}\`), or fix memory.embedding.url.`
    } : {
      reason: `the embeddings endpoint ${target ?? ""} is not reachable (${code ?? firstLine})`,
      hint: "Check memory.embedding.baseUrl and your network connection."
    };
  }
  return { reason: firstLine, hint: `Check ${settings}.` };
}
function truncate(text, maxChars = 12e3) {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}
async function parallelMap(items, fn, concurrency, signal) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      if (signal?.aborted) throw new Error("Aborted");
      const idx = cursor++;
      results[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
  );
  return results;
}
var OpenAICompatibleEmbedder = class {
  constructor(apiKey, model, dimensions, baseUrl, sendDimensions) {
    this.apiKey = apiKey;
    this.model = model;
    this.dimensions = dimensions;
    this.sendDimensions = sendDimensions;
    this.endpoint = `${baseUrl.replace(/\/$/, "")}/v1/embeddings`;
  }
  apiKey;
  model;
  dimensions;
  sendDimensions;
  endpoint;
  async embed(text, signal) {
    const [result] = await this.embedBatch([text], signal);
    if (!result) throw new Error("Embedding failed");
    return result;
  }
  async embedBatch(texts, signal) {
    const BATCH = 100;
    const results = new Array(texts.length).fill(null);
    for (let i = 0; i < texts.length; i += BATCH) {
      if (signal?.aborted) throw new Error("Aborted");
      const batch = texts.slice(i, i + BATCH).map((t) => truncate(t));
      const body = {
        input: batch,
        model: this.model
      };
      if (this.dimensions && this.sendDimensions) {
        body.dimensions = this.dimensions;
      }
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal
      });
      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`Embeddings API ${res.status}: ${errBody.slice(0, 200)}`);
      }
      const json = await res.json();
      for (let k = 0; k < json.data.length; k++) {
        const item = json.data[k];
        results[i + (item.index ?? k)] = item.embedding;
      }
    }
    return results;
  }
};
var BedrockEmbedder = class {
  constructor(profile, region, model, dimensions) {
    this.profile = profile;
    this.region = region;
    this.model = model;
    this.dimensions = dimensions;
  }
  profile;
  region;
  model;
  dimensions;
  client = null;
  /**
   * Loaded on first use, not in the constructor. An eager import that fails
   * (optional AWS SDK absent) while nothing awaits it is an unhandled
   * rejection, and that crashes pi. The rejection is cached so later calls fail fast.
   */
  getClient() {
    this.client ??= (async () => {
      const { BedrockRuntimeClient } = await import("@aws-sdk/client-bedrock-runtime");
      const { fromIni } = await import("@aws-sdk/credential-providers");
      return new BedrockRuntimeClient({
        region: this.region,
        credentials: fromIni({ profile: this.profile })
      });
    })();
    return this.client;
  }
  async embed(text, signal) {
    const [result] = await this.embedBatch([text], signal);
    if (!result) throw new Error("Embedding failed");
    return result;
  }
  async embedBatch(texts, signal) {
    const client = await this.getClient();
    return parallelMap(
      texts,
      async (text) => {
        const { InvokeModelCommand } = await import("@aws-sdk/client-bedrock-runtime");
        const body = JSON.stringify({
          inputText: truncate(text),
          dimensions: this.dimensions,
          normalize: true
        });
        const cmd = new InvokeModelCommand({
          modelId: this.model,
          contentType: "application/json",
          accept: "application/json",
          body: new TextEncoder().encode(body)
        });
        const res = await client.send(cmd);
        const parsed = JSON.parse(new TextDecoder().decode(res.body));
        if (!parsed.embedding) throw new Error("No embedding in response");
        return parsed.embedding;
      },
      10,
      signal
    );
  }
};
var OllamaEmbedder = class {
  constructor(url, model) {
    this.url = url;
    this.model = model;
    this.url = url.replace(/\/$/, "");
  }
  url;
  model;
  async embed(text, signal) {
    const res = await fetch(`${this.url}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.model, input: truncate(text) }),
      signal
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Ollama ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = await res.json();
    return json.embeddings[0];
  }
  async embedBatch(texts, signal) {
    let firstError;
    const results = await parallelMap(
      texts,
      async (text) => {
        try {
          return await this.embed(text, signal);
        } catch (err) {
          firstError ??= err;
          return null;
        }
      },
      4,
      signal
    );
    if (texts.length > 0 && results.every((r) => r === null)) throw firstError;
    return results;
  }
};

// src/hybrid.ts
var RRF_K = 60;
function reciprocalRankFusion(lexical, semantic, identity, k = RRF_K) {
  const merged = /* @__PURE__ */ new Map();
  const contribute = (list, source) => {
    const seen = /* @__PURE__ */ new Set();
    list.forEach((item, rank) => {
      const id = identity(item);
      if (seen.has(id)) return;
      seen.add(id);
      const weight = 1 / (k + rank);
      const existing = merged.get(id);
      if (existing) {
        existing.score += weight;
        existing.sources.add(source);
      } else {
        merged.set(id, { item, score: weight, sources: /* @__PURE__ */ new Set([source]) });
      }
    });
  };
  contribute(lexical, "lexical");
  contribute(semantic, "semantic");
  return [...merged.values()].map(({ item, score, sources }) => ({
    item,
    score,
    // Stable order so assertions and output do not depend on Set iteration.
    sources: ["lexical", "semantic"].filter((s) => sources.has(s))
  })).sort((a, b) => b.score - a.score);
}

// src/consolidator.ts
var CONSOLIDATION_PROMPT = `You are a memory extraction system. Analyze this conversation and extract structured knowledge.

Extract ONLY concrete, reusable facts \u2014 not summaries of what happened. Focus on:

1. **User preferences** (key prefix: pref.) \u2014 coding style, tool preferences, workflow habits
   Example: { "key": "pref.commit_style", "value": "conventional commits", "confidence": 0.9 }

2. **Project patterns** (key prefix: project.<name>.) \u2014 languages, frameworks, architecture decisions
   Example: { "key": "project.rosie.di", "value": "Dagger dependency injection", "confidence": 0.95 }

3. **Tool preferences** (key prefix: tool.) \u2014 which tools to prefer/avoid, how to use them
   Example: { "key": "tool.sed", "value": "use for daily note insertion, not echo >>", "confidence": 0.9 }

4. **Corrections/lessons** \u2014 things the user corrected, mistakes to avoid
   Example: { "rule": "Use sed to insert after ## Notes heading, not echo >> which appends after Tags", "category": "vault", "negative": true }

5. **Validated approaches** \u2014 things the user explicitly confirmed worked well (positive signal)
   Example: { "rule": "When deploying wiki changes, draft first and let user preview before publishing", "category": "wiki-edit", "negative": false }

## What NOT to extract \u2014 these are derivable or ephemeral, and pollute memory:

- **Code patterns, architecture, file paths, project structure** \u2014 these can be derived by reading the current project state (grep, git, file reads)
- **Git history, recent changes, who-changed-what** \u2014 git log/blame are authoritative
- **Debugging solutions or fix recipes** \u2014 the fix is in the code; the commit message has context
- **Anything already documented in AGENTS.md, CLAUDE.md, or project config files**
- **Ephemeral task details** \u2014 in-progress work, temporary state, current conversation context
- **Activity summaries** \u2014 "today we worked on X" is not a lasting fact. Instead ask: what was *surprising* or *non-obvious* about it?
- **File contents or code snippets** \u2014 the file itself is the source of truth
- **Exact commands that worked once** \u2014 unless they encode a non-obvious pattern that the agent consistently gets wrong

These exclusions apply even if the user asks to save such things. If asked, extract what was *surprising* or *non-obvious* \u2014 that is the part worth keeping.

Rules:
- Only extract if confidence >= 0.8 (you're reasonably sure this is a lasting preference, not a one-off)
- Key format: lowercase, dots as separators, no spaces
- Keep values concise (under 200 chars)
- For corrections, set negative=true if it's something to AVOID
- For validated approaches (user confirmed something works), set negative=false

Respond with ONLY valid JSON matching this schema:
{
  "semantic": [{ "key": "string", "value": "string", "confidence": number }],
  "lessons": [{ "rule": "string", "category": "string", "negative": boolean }]
}

If nothing worth extracting, return: { "semantic": [], "lessons": [] }`;
function buildConsolidationPrompt(input, currentFacts, currentLessons) {
  const messages = [];
  let memorySection = "";
  if (currentFacts && currentFacts.length > 0 || currentLessons && currentLessons.length > 0) {
    const parts = ["## Current Memory State"];
    if (currentFacts && currentFacts.length > 0) {
      parts.push("The user already has these facts stored (avoid duplicating, update if changed):");
      let chars = 0;
      for (const f of currentFacts) {
        const line = `- ${f.key}: ${f.value.length > 120 ? f.value.slice(0, 120) + "\u2026" : f.value}`;
        if (chars + line.length > 1500) {
          parts.push("- ... (truncated)");
          break;
        }
        parts.push(line);
        chars += line.length;
      }
    }
    if (currentLessons && currentLessons.length > 0) {
      parts.push("\nAnd these lessons (avoid duplicating):");
      let chars = 0;
      for (const l of currentLessons) {
        const line = `- [${l.category}] ${l.rule.length > 120 ? l.rule.slice(0, 120) + "\u2026" : l.rule}`;
        if (chars + line.length > 500) {
          parts.push("- ... (truncated)");
          break;
        }
        parts.push(line);
        chars += line.length;
      }
    }
    memorySection = parts.join("\n") + "\n\n";
  }
  const maxPairs = 30;
  const len = Math.min(input.userMessages.length, maxPairs);
  for (let i = 0; i < len; i++) {
    const userMsg = input.userMessages[i];
    if (userMsg) messages.push(`User: ${truncate2(userMsg, 1e3)}`);
    const assistantMsg = input.assistantMessages[i];
    if (assistantMsg) messages.push(`Assistant: ${truncate2(assistantMsg, 500)}`);
  }
  return `${CONSOLIDATION_PROMPT}

${memorySection}${input.cwd ? `Working directory: ${input.cwd}
` : ""}
## Conversation

${messages.join("\n\n")}`;
}
function parseConsolidationResponse(text) {
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/) || text.match(/(\{[\s\S]*\})/);
  if (!jsonMatch) return { semantic: [], lessons: [] };
  try {
    const parsed = JSON.parse(jsonMatch[1].trim());
    const result = { semantic: [], lessons: [] };
    if (Array.isArray(parsed.semantic)) {
      for (const s of parsed.semantic) {
        if (typeof s.key === "string" && typeof s.value === "string" && typeof s.confidence === "number") {
          if (s.confidence >= 0.8 && isValidKey(s.key) && s.value.length <= 500) {
            result.semantic.push({ key: s.key, value: s.value, confidence: s.confidence });
          }
        }
      }
    }
    if (Array.isArray(parsed.lessons)) {
      for (const l of parsed.lessons) {
        if (typeof l.rule === "string" && l.rule.trim().length > 0) {
          result.lessons.push({
            rule: l.rule.trim(),
            category: typeof l.category === "string" ? l.category : "general",
            negative: !!l.negative
          });
        }
      }
    }
    return result;
  } catch {
    return { semantic: [], lessons: [] };
  }
}
function applyExtracted(store, extracted, source = "consolidation", project) {
  let semanticCount = 0;
  let lessonCount = 0;
  for (const s of extracted.semantic) {
    if (isDerivableOrEphemeral(s.key, s.value)) continue;
    store.setSemantic(s.key, s.value, s.confidence, "consolidation");
    semanticCount++;
  }
  for (const l of extracted.lessons) {
    if (isDerivableLesson(l.rule)) continue;
    const lessonProject = source === "user" ? void 0 : project;
    const result = store.addLesson(l.rule, l.category, source, l.negative, lessonProject);
    if (result.success) lessonCount++;
  }
  return { semantic: semanticCount, lessons: lessonCount };
}
var VALID_KEY_RE = /^[a-z][a-z0-9._-]*$/;
function isValidKey(key) {
  return VALID_KEY_RE.test(key) && key.length <= 100 && key.length >= 2;
}
function isDerivableOrEphemeral(key, value) {
  const kl = key.toLowerCase();
  const vl = value.toLowerCase();
  if (kl.includes("filepath") || kl.includes("file_path") || kl.includes("directory")) return true;
  if (/^project\.\w+\.(path|dir|location|structure|layout|architecture)$/.test(kl)) return true;
  if (kl.includes("commit") || kl.includes("git.history") || kl.includes("git.recent")) return true;
  if (vl.startsWith("today ") || vl.startsWith("we worked on") || vl.startsWith("this session")) return true;
  if (vl.includes("```") && vl.length > 300) return true;
  if (kl.includes("current_task") || kl.includes("in_progress") || kl.includes("investigating")) return true;
  return false;
}
function isDerivableLesson(rule) {
  const rl = rule.toLowerCase();
  if (/file .+ is (at|in|located) /.test(rl)) return true;
  if (/^the (project|codebase|repo) (uses|is written in) /.test(rl)) return true;
  if (/^(we|i|the agent) (fixed|deployed|updated|changed|modified|ran|executed) /.test(rl)) return true;
  if (/^when (encountering|bash fails|edit fails|.*error)/.test(rl) && /\b(run:|fix with:)/.test(rl)) return true;
  if (/^run: /.test(rl)) return true;
  if (rl.includes("command exited with code") && rl.length < 100) return true;
  return false;
}
function truncate2(text, max) {
  return text.length > max ? text.slice(0, max) + "\u2026" : text;
}

// src/index.ts
function ok(text) {
  return { content: [{ type: "text", text }], details: {} };
}
function stripQuotes(v) {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if (first === '"' && last === '"' || first === "'" && last === "'") {
      try {
        if (first === '"') return JSON.parse(s);
      } catch {
      }
      return s.slice(1, -1);
    }
  }
  return v;
}
var PACKAGE_ROOT = (() => {
  try {
    return resolve(fileURLToPath(new URL("..", import.meta.url)));
  } catch {
    return "the pi-memory package directory";
  }
})();
var DEFAULT_MEMORY_DIR = join(homedir(), ".pi", "memory");
var DEFAULT_DB_PATH = join(DEFAULT_MEMORY_DIR, "memory.db");
var GLOBAL_SETTINGS_PATH = join(homedir(), ".pi", "agent", "settings.json");
var DEFAULT_CONSOLIDATION_MODEL = "claude-sonnet-4-20250514";
function warnUnknownKeys(block, blockName, knownKeys) {
  if (!block || typeof block !== "object") return;
  const unknown = Object.keys(block).filter((k) => !knownKeys.includes(k));
  if (unknown.length === 0) return;
  console.error(
    `pi-memory: ignoring unknown key(s) in settings.json "${blockName}" block: ${unknown.join(", ")} (expected: ${knownKeys.join(", ")})`
  );
}
var PI_MEMORY_KNOWN_KEYS = ["localPath", "lessonInjection", "consolidationModel", "perTurnInjection", "injectionMode", "embedding"];
var PI_TOTAL_RECALL_KNOWN_KEYS = ["localPath"];
function resolveDbPath(cwd) {
  try {
    const localSettingsPath = join(cwd, ".pi", "settings.json");
    const raw = readFileSync(localSettingsPath, "utf-8");
    const settings = JSON.parse(raw);
    const piMemory = settings?.["pi-memory"];
    warnUnknownKeys(piMemory, "pi-memory", PI_MEMORY_KNOWN_KEYS);
    if (piMemory && typeof piMemory === "object" && typeof piMemory.localPath === "string" && piMemory.localPath) {
      return resolve(cwd, piMemory.localPath, "memory.db");
    }
    const piTotalRecall = settings?.["pi-total-recall"];
    warnUnknownKeys(piTotalRecall, "pi-total-recall", PI_TOTAL_RECALL_KNOWN_KEYS);
    if (piTotalRecall && typeof piTotalRecall === "object" && typeof piTotalRecall.localPath === "string" && piTotalRecall.localPath) {
      return resolve(cwd, piTotalRecall.localPath, "memory", "memory.db");
    }
  } catch {
  }
  return DEFAULT_DB_PATH;
}
function mergeMemorySettings(config, memorySettings) {
  if (!memorySettings || typeof memorySettings !== "object") return;
  const m = memorySettings;
  if (m.lessonInjection === "all" || m.lessonInjection === "selective") {
    config.lessonInjection = m.lessonInjection;
  }
  if (typeof m.perTurnInjection === "boolean") {
    config.perTurnInjection = m.perTurnInjection;
  }
  if (m.injectionMode === "system-prompt" || m.injectionMode === "message" || m.injectionMode === "off") {
    config.injectionMode = m.injectionMode;
  }
  if (typeof m.consolidationModel === "string" && m.consolidationModel.trim()) {
    config.consolidationModel = m.consolidationModel.trim();
  }
  config.embedding = parseEmbeddingSettings(m.embedding) ?? config.embedding;
}
var EMBEDDER_TYPES = ["openai", "bedrock", "ollama", "mistral", "openai-compatible"];
var EMBEDDING_KNOWN_KEYS = [
  "type",
  "apiKey",
  "model",
  "baseUrl",
  "sendDimensions",
  "profile",
  "region",
  "url",
  "dimensions"
];
function parseEmbeddingSettings(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const e = raw;
  warnUnknownKeys(e, "pi-memory.embedding", EMBEDDING_KNOWN_KEYS);
  const type = typeof e.type === "string" ? e.type.trim() : "";
  if (!EMBEDDER_TYPES.includes(type)) {
    console.error(
      `pi-memory: ignoring embedding block, "type" must be one of ${EMBEDDER_TYPES.join(", ")} (got ${JSON.stringify(e.type)})`
    );
    return void 0;
  }
  const out = { type };
  for (const k of ["apiKey", "model", "baseUrl", "profile", "region", "url"]) {
    const v = e[k];
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  if (typeof e.dimensions === "number" && Number.isFinite(e.dimensions) && e.dimensions > 0) {
    out.dimensions = e.dimensions;
  }
  if (typeof e.sendDimensions === "boolean") out.sendDimensions = e.sendDimensions;
  return out;
}
function readSettingsConfig(cwd) {
  const config = {};
  try {
    const raw = readFileSync(GLOBAL_SETTINGS_PATH, "utf-8");
    const settings = JSON.parse(raw);
    mergeMemorySettings(config, settings?.memory);
  } catch {
  }
  if (cwd) {
    try {
      const raw = readFileSync(join(cwd, ".pi", "settings.json"), "utf-8");
      const settings = JSON.parse(raw);
      mergeMemorySettings(config, settings?.memory ?? settings?.["pi-memory"]);
    } catch {
    }
  }
  return config;
}
var RECALL_MESSAGE_TYPE = "pi-memory-recall";
function recalledInContext(sessionManager) {
  const entries = sessionManager.buildContextEntries?.() ?? sessionManager.getBranch?.() ?? [];
  const semantic = /* @__PURE__ */ new Set();
  const lessons = /* @__PURE__ */ new Set();
  for (const entry of entries) {
    if (entry.type !== "custom_message" || entry.customType !== RECALL_MESSAGE_TYPE) continue;
    const ids = entry.details;
    for (const id of ids?.semantic ?? []) semantic.add(id);
    for (const id of ids?.lessons ?? []) lessons.add(id);
  }
  return { semantic, lessons };
}
function index_default(pi) {
  let store = null;
  let pendingUserMessages = [];
  let pendingAssistantMessages = [];
  let sessionCwd = "";
  let sessionId;
  let cachedCtx = null;
  let resolvedDbPath = DEFAULT_DB_PATH;
  let injectorConfig = readSettingsConfig();
  let embedder = null;
  let embedFailure = null;
  let notifiedReasons = /* @__PURE__ */ new Set();
  function reportEmbedFailure(err, ctx = cachedCtx) {
    const cfg = injectorConfig.embedding;
    if (!cfg) return;
    embedFailure = diagnoseEmbedderError(err, cfg, PACKAGE_ROOT);
    if (notifiedReasons.has(embedFailure.reason)) return;
    notifiedReasons.add(embedFailure.reason);
    const text = `pi-memory: semantic search unavailable: ${embedFailure.reason}. ${embedFailure.hint} Keyword search still works.`;
    try {
      if (ctx?.hasUI) {
        ctx.ui.notify(text, "warning");
        return;
      }
    } catch {
    }
    console.error(text);
  }
  function getEmbedder() {
    if (embedder !== null) return embedder || null;
    const cfg = injectorConfig.embedding;
    if (!cfg) {
      embedder = false;
      return null;
    }
    try {
      embedder = createEmbedder(cfg);
      return embedder;
    } catch (err) {
      reportEmbedFailure(err);
      embedder = false;
      return null;
    }
  }
  function embedEntry(key, value, ctx) {
    const emb = getEmbedder();
    if (!emb || !store) return;
    const text = `${key.split(".").slice(1).join(" ")} ${value}`.trim();
    emb.embed(text).then((vec) => {
      embedFailure = null;
      if (vec && vec.length > 0 && store) store.setEmbedding(key.toLowerCase(), Float32Array.from(vec));
    }).catch((err) => reportEmbedFailure(err, ctx));
  }
  const DEFAULT_EMBED_DIMENSIONS = 512;
  async function backfillEmbeddings(ctx, max = 64, batch = 16) {
    const emb = getEmbedder();
    if (!emb || !store) return;
    const dims = injectorConfig.embedding?.dimensions ?? DEFAULT_EMBED_DIMENSIONS;
    const todo = store.entriesNeedingEmbedding(dims, max);
    if (todo.length === 0) return;
    for (let i = 0; i < todo.length; i += batch) {
      const slice = todo.slice(i, i + batch);
      const texts = slice.map((e) => `${e.key.split(".").slice(1).join(" ")} ${e.value}`.trim());
      try {
        const vectors = await emb.embedBatch(texts);
        embedFailure = null;
        vectors.forEach((vec, j) => {
          const entry = slice[j];
          if (vec && vec.length > 0 && entry && store) {
            store.setEmbedding(entry.key.toLowerCase(), Float32Array.from(vec));
          }
        });
      } catch (err) {
        reportEmbedFailure(err, ctx);
        return;
      }
    }
  }
  async function searchMemory(query, limit, ctx) {
    if (!store) return [];
    const pool = Math.max(limit * 2, 20);
    const lexical = store.searchSemantic(query, pool);
    const emb = getEmbedder();
    if (!emb) return lexical.slice(0, limit);
    let semantic = [];
    try {
      const vec = await emb.embed(query);
      embedFailure = null;
      if (vec && vec.length > 0) {
        semantic = store.searchSemanticByVector(Float32Array.from(vec), pool);
      }
    } catch (err) {
      reportEmbedFailure(err, ctx);
      return lexical.slice(0, limit);
    }
    if (semantic.length === 0) return lexical.slice(0, limit);
    return reciprocalRankFusion(lexical, semantic, (e) => e.key).slice(0, limit).map((r) => r.item);
  }
  pi.on("session_start", async (_event, ctx) => {
    try {
      sessionCwd = ctx.cwd;
      cachedCtx = ctx;
      sessionId = ctx.sessionId ?? ctx.session?.id;
      resolvedDbPath = resolveDbPath(sessionCwd);
      injectorConfig = readSettingsConfig(sessionCwd);
      store = new MemoryStore(resolvedDbPath);
      embedder = null;
      embedFailure = null;
      notifiedReasons = /* @__PURE__ */ new Set();
      void backfillEmbeddings(ctx);
      pendingUserMessages = [];
      pendingAssistantMessages = [];
      try {
        const branch = ctx.sessionManager.getBranch();
        for (const entry of branch) {
          if (entry.type !== "message") continue;
          const msg = entry.message;
          if (!msg) continue;
          if (msg.role === "user") {
            const text = extractText(msg.content);
            if (text) pendingUserMessages.push(text);
          } else if (msg.role === "assistant") {
            const text = extractText(msg.content);
            if (text) pendingAssistantMessages.push(text);
          }
        }
      } catch {
      }
      const stats = store.stats();
      if (stats.semantic + stats.lessons > 0) {
        ctx.ui.setStatus("pi-memory", `Memory: ${stats.semantic} facts, ${stats.lessons} lessons`);
        setTimeout(() => {
          try {
            ctx.ui.setStatus("pi-memory", "");
          } catch {
          }
        }, 5e3);
      }
      if (injectorConfig.perTurnInjection === false && injectorConfig.injectionMode !== "off") {
        try {
          const alreadyInjected = ctx.sessionManager.getEntries().some(
            (e) => e.type === "custom_message" && e.customType === "pi-memory-context"
          );
          if (!alreadyInjected) {
            const { text, stats: injStats } = await buildContextBlock(
              store,
              sessionCwd,
              void 0,
              // no prompt → fallback: dump all relevant memory
              injectorConfig
            );
            if (text) {
              pi.sendMessage({
                customType: "pi-memory-context",
                content: text,
                display: false,
                details: injStats
              });
            }
          }
        } catch {
        }
      }
    } catch (err) {
      ctx.ui.notify(`pi-memory: failed to open store: ${err.message}`, "warning");
    }
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (!store) return;
    if (injectorConfig.perTurnInjection === false || injectorConfig.injectionMode === "off") return;
    if (injectorConfig.injectionMode === "system-prompt") {
      const { text: text2 } = await buildContextBlock(store, ctx.cwd, event.prompt, injectorConfig);
      return text2 ? { systemPrompt: `${event.systemPrompt}

${text2}` } : void 0;
    }
    if (!event.prompt?.trim()) return;
    const { text, included } = await buildContextBlock(store, ctx.cwd, event.prompt, injectorConfig, recalledInContext(ctx.sessionManager));
    if (!text) return;
    return { message: { customType: RECALL_MESSAGE_TYPE, content: text, display: false, details: included } };
  });
  pi.on("agent_end", async (event, _ctx) => {
    for (const msg of event.messages) {
      if (msg.role === "user" && "content" in msg) {
        const text = extractText(msg.content);
        if (text) {
          pendingUserMessages.push(text);
          if (pendingUserMessages.length > 60) pendingUserMessages.shift();
        }
      } else if (msg.role === "assistant" && "content" in msg) {
        const text = extractText(msg.content);
        if (text) {
          pendingAssistantMessages.push(text);
          if (pendingAssistantMessages.length > 60) pendingAssistantMessages.shift();
        }
      }
    }
  });
  pi.on("session_before_switch", async (_event, ctx) => {
    if (!store) return;
    if (pendingUserMessages.length >= 3) {
      ctx.ui.setStatus("pi-memory", "\u{1F9E0} Consolidating memory...");
      try {
        await consolidateSession();
      } catch {
      } finally {
        try {
          ctx.ui.setStatus("pi-memory", "");
        } catch {
        }
      }
    }
    pendingUserMessages = [];
    pendingAssistantMessages = [];
  });
  pi.on("session_shutdown", async () => {
    if (!store) return;
    try {
      if (cachedCtx && pendingUserMessages.length >= 3) {
        cachedCtx.ui.setStatus("pi-memory", "\u{1F9E0} Consolidating memory...");
      }
      if (pendingUserMessages.length >= 3) {
        try {
          await consolidateSession();
        } catch {
        }
      }
    } finally {
      if (cachedCtx) {
        try {
          cachedCtx.ui.setStatus("pi-memory", "");
        } catch {
        }
      }
      store.close();
      store = null;
    }
  });
  async function consolidateSession() {
    if (!store) return;
    const input = {
      userMessages: pendingUserMessages,
      assistantMessages: pendingAssistantMessages,
      cwd: sessionCwd,
      sessionId
    };
    const currentFacts = store.listSemantic(void 0, 200).map((f) => ({ key: f.key, value: f.value }));
    const currentLessons = store.listLessons(void 0, 100).map((l) => ({ rule: l.rule, category: l.category }));
    const prompt = buildConsolidationPrompt(input, currentFacts, currentLessons);
    const EXEC_TIMEOUT_MS = 45e3;
    const HARD_TIMEOUT_MS = 6e4;
    let backstopHandle;
    try {
      const execPromise = pi.exec("pi", [
        "-p",
        prompt,
        "--print",
        "--no-extensions",
        "--no-tools",
        "--no-session",
        "--model",
        injectorConfig.consolidationModel ?? DEFAULT_CONSOLIDATION_MODEL
      ], {
        timeout: EXEC_TIMEOUT_MS,
        cwd: sessionCwd
      });
      const result = await Promise.race([
        execPromise,
        new Promise((_, reject) => {
          backstopHandle = setTimeout(
            () => reject(new Error("consolidation backstop timeout")),
            HARD_TIMEOUT_MS
          );
        })
      ]);
      if (result.code === 0 && result.stdout) {
        const extracted = parseConsolidationResponse(result.stdout);
        const slug = sessionCwd ? projectSlug(sessionCwd) : void 0;
        const applied = applyExtracted(store, extracted, `session:${sessionId ?? "unknown"}`, slug || void 0);
        if (applied.semantic + applied.lessons > 0) {
          console.error(`pi-memory: consolidated ${applied.semantic} facts, ${applied.lessons} lessons`);
        }
      }
    } catch {
    } finally {
      if (backstopHandle) clearTimeout(backstopHandle);
    }
  }
  pi.registerTool({
    name: "memory_search",
    label: "Memory Search",
    description: "Search persistent memory for facts, preferences, and project patterns the user has established across sessions.",
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
      limit: Type.Optional(Type.Number({ description: "Max results (default 10)" }))
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (!store) return ok("Memory store not initialized");
      const searchParams = params;
      const results = await searchMemory(searchParams.query, searchParams.limit ?? 10, ctx);
      if (results.length === 0) {
        return ok("No matching memories found.");
      }
      const text = results.map(
        (r) => `${r.key}: ${r.value} (confidence: ${r.confidence}, source: ${r.source})`
      ).join("\n");
      return ok(text);
    }
  });
  pi.registerTool({
    name: "memory_remember",
    label: "Memory Remember",
    description: "Store a fact, preference, or lesson in persistent memory. Use dotted keys like pref.editor, project.rosie.lang, tool.sed.usage. For corrections, use type='lesson'.",
    parameters: Type.Object({
      type: Type.String({ description: "'fact' for key-value, 'lesson' for a correction" }),
      key: Type.Optional(Type.String({ description: "Dotted key for facts (e.g. pref.commit_style)" })),
      value: Type.Optional(Type.String({ description: "Value for facts" })),
      rule: Type.Optional(Type.String({ description: "Rule text for lessons" })),
      category: Type.Optional(Type.String({ description: "Category for lessons (default: general)" })),
      negative: Type.Optional(Type.Boolean({ description: "True if this is something to AVOID" }))
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (!store) return ok("Memory store not initialized");
      const input = params;
      const rememberParams = {
        ...input,
        type: stripQuotes(input.type),
        key: stripQuotes(input.key),
        value: stripQuotes(input.value),
        rule: stripQuotes(input.rule),
        category: stripQuotes(input.category)
      };
      if (rememberParams.type !== "fact" && rememberParams.type !== "lesson") {
        return ok(`Invalid type: ${rememberParams.type}. Must be 'fact' or 'lesson'.`);
      }
      if (rememberParams.type === "fact") {
        if (!rememberParams.key || !rememberParams.value) {
          return ok("Both key and value required for facts");
        }
        store.setSemantic(rememberParams.key, rememberParams.value, 0.95, "user");
        embedEntry(rememberParams.key, rememberParams.value, ctx);
        return ok(`Remembered: ${rememberParams.key} = ${rememberParams.value}`);
      }
      if (rememberParams.type === "lesson") {
        if (!rememberParams.rule) {
          return ok("Rule text required for lessons");
        }
        const result = store.addLesson(rememberParams.rule, rememberParams.category ?? "general", "user", rememberParams.negative ?? false);
        if (result.success) {
          return ok(`Lesson learned: ${rememberParams.rule}`);
        }
        return ok(`Already known (${result.reason}): ${rememberParams.rule}`);
      }
      return ok("Unknown type");
    }
  });
  pi.registerTool({
    name: "memory_forget",
    label: "Memory Forget",
    description: "Remove a fact or lesson from persistent memory.",
    parameters: Type.Object({
      type: Type.String(),
      key: Type.Optional(Type.String({ description: "Key for facts" })),
      id: Type.Optional(Type.String({ description: "ID for lessons" }))
    }),
    async execute(_id, params, _signal, _update, _ctx) {
      if (!store) return ok("Memory store not initialized");
      const input = params;
      const forgetParams = {
        ...input,
        type: stripQuotes(input.type),
        key: stripQuotes(input.key),
        id: stripQuotes(input.id)
      };
      if (forgetParams.type !== "fact" && forgetParams.type !== "lesson") {
        return ok(`Invalid type: ${forgetParams.type}. Must be 'fact' or 'lesson'.`);
      }
      if (forgetParams.type === "fact" && forgetParams.key) {
        const deleted = store.deleteSemantic(forgetParams.key);
        return ok(deleted ? `Forgot: ${forgetParams.key}` : `Not found: ${forgetParams.key}`);
      }
      if (forgetParams.type === "lesson" && forgetParams.id) {
        const deleted = store.deleteLesson(forgetParams.id);
        return ok(deleted ? `Forgot lesson ${forgetParams.id}` : `Not found: ${forgetParams.id}`);
      }
      return ok("Provide key (for facts) or id (for lessons)");
    }
  });
  pi.registerTool({
    name: "memory_lessons",
    label: "Memory Lessons",
    description: "List learned corrections and lessons from past sessions.",
    parameters: Type.Object({
      category: Type.Optional(Type.String({ description: "Filter by category" })),
      limit: Type.Optional(Type.Number({ description: "Max results (default 50)" }))
    }),
    async execute(_id, params, _signal, _update, _ctx) {
      if (!store) return ok("Memory store not initialized");
      const lessonsParams = params;
      const lessons = store.listLessons(lessonsParams.category, lessonsParams.limit ?? 50);
      if (lessons.length === 0) {
        return ok("No lessons learned yet.");
      }
      const text = lessons.map(
        (l) => `${l.negative ? "\u274C" : "\u2705"} [${l.category}] ${l.rule} (id: ${l.id.slice(0, 8)})`
      ).join("\n");
      return ok(text);
    }
  });
  pi.registerTool({
    name: "memory_stats",
    label: "Memory Stats",
    description: "Show memory statistics \u2014 how many facts, lessons, and events are stored.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, _ctx) {
      if (!store) return ok("Memory store not initialized");
      const stats = store.stats();
      const lines = [
        `Memory: ${stats.semantic} semantic facts, ${stats.lessons} active lessons, ${stats.events} events logged`,
        `DB: ${resolvedDbPath}`
      ];
      const cfg = injectorConfig.embedding;
      if (cfg) {
        const cov = store.embeddingCoverage();
        lines.push(
          `Search: hybrid (FTS5 + ${cfg.type}${cfg.model ? `/${cfg.model}` : ""}), ${cov.embedded}/${cov.total} embedded`
        );
        if (embedFailure) {
          lines.push(
            `Semantic search is failing: ${embedFailure.reason}. ${embedFailure.hint} Results come from keyword search until this is fixed.`
          );
        }
      } else {
        lines.push("Search: FTS5 keyword only (set memory.embedding to enable semantic search)");
      }
      return ok(lines.join("\n"));
    }
  });
  pi.registerCommand("memory-consolidate", {
    description: "Manually trigger memory consolidation for the current session",
    async handler(_args, ctx) {
      if (!store) {
        ctx.ui.notify("Memory store not initialized", "warning");
        return;
      }
      if (pendingUserMessages.length < 2) {
        ctx.ui.notify("Not enough conversation to consolidate (need at least 2 user messages)", "warning");
        return;
      }
      ctx.ui.notify("Consolidating session memory...", "info");
      try {
        await consolidateSession();
        const stats = store.stats();
        ctx.ui.notify(`Memory updated: ${stats.semantic} facts, ${stats.lessons} lessons`, "info");
      } catch (err) {
        ctx.ui.notify(`Consolidation failed: ${err.message}`, "error");
      }
    }
  });
}
function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
  }
  return "";
}
export {
  DEFAULT_CONSOLIDATION_MODEL,
  MemoryStore,
  buildContextBlock,
  index_default as default,
  projectSlug,
  readSettingsConfig,
  resolveDbPath
};
//# sourceMappingURL=index.js.map
