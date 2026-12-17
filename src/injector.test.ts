import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "./store.js";
import { buildContextBlock } from "./injector.js";

describe("buildContextBlock", () => {
  let store: MemoryStore;
  let tmpDir: string;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-memory-injector-test-"));
    store = new MemoryStore(join(tmpDir, "test.db"));
  });

  after(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns empty for empty store", async () => {
    const { text, stats } = await buildContextBlock(store);
    assert.equal(text, "");
    assert.equal(stats.semantic, 0);
    assert.equal(stats.lessons, 0);
  });

  it("bounds both automatic searches and keeps the task after inherited history", async (t) => {
    const facts = t.mock.method(store, "searchSemantic");
    const lessons = t.mock.method(store, "searchLessons");
    const history = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
    const prompt = `${history} ${"repeat ".repeat(100)}latest request`;
    await buildContextBlock(store, undefined, prompt, { lessonInjection: "selective" });

    const [query] = facts.mock.calls[0].arguments;
    assert.equal(lessons.mock.calls[0].arguments[0], query);
    const terms = query.split(/\s+/);
    assert.equal(terms.length, 64);
    assert.equal(new Set(terms).size, terms.length);
    assert.deepEqual(terms.slice(-4), ["word199", "repeat", "latest", "request"]);
  });

  it("skips a word split by the recall window instead of searching for its suffix", async (t) => {
    const facts = t.mock.method(store, "searchSemantic");
    await buildContextBlock(store, undefined, `${"x".repeat(10000)} editor`);
    assert.equal(facts.mock.calls[0].arguments[0], "editor");
  });

  it("includes preferences in fallback mode (no prompt)", async () => {
    store.setSemantic("pref.editor", "vim", 0.9, "user");
    const { text, stats } = await buildContextBlock(store);
    assert.ok(text.includes("User Preferences"));
    assert.ok(text.includes("editor: vim"));
    assert.ok(stats.semantic > 0);
  });

  it("includes lessons with DON'T prefix for negative", async () => {
    store.addLesson("Use sed for daily notes", "vault", "user", true);
    const { text } = await buildContextBlock(store);
    assert.ok(text.includes("Learned Corrections"));
    assert.ok(text.includes("DON'T:"));
  });

  it("wraps in <memory> tags", async () => {
    const { text } = await buildContextBlock(store);
    assert.ok(text.startsWith("<memory>"));
    assert.ok(text.endsWith("</memory>"));
  });

  it("scopes project context to cwd in fallback mode", async () => {
    store.setSemantic("project.rosie.lang", "java", 0.9, "consolidation");
    store.setSemantic("project.other.lang", "python", 0.5, "consolidation");

    const { text } = await buildContextBlock(store, "/workplace/samfp/Rosie");
    assert.ok(text.includes("rosie.lang"));
    assert.ok(!text.includes("other.lang"));
  });

  it("fallback: excludes other-project facts even when user-set (confidence 0.95)", async () => {
    // User-set facts have confidence 0.95 — the old code included ALL such
    // facts via `|| p.confidence >= 0.9`, bleeding unrelated project context.
    store.setSemantic("project.rise.hosting", "GitLab — use glab CLI", 0.95, "user");
    store.setSemantic("project.ttrpg.npc", "Read Mechanics/Goons.md before generating combat stats", 0.95, "user");
    store.setSemantic("project.myapp.lang", "typescript", 0.95, "user");

    const { text } = await buildContextBlock(store, "/home/user/projects/myapp");
    assert.ok(text.includes("myapp.lang"), "should include current project fact");
    assert.ok(!text.includes("rise.hosting"), "should NOT include rise facts in myapp session");
    assert.ok(!text.includes("ttrpg.npc"), "should NOT include ttrpg facts in myapp session");
  });

  it("fallback: exact slug match — short slug does not match longer key segment", async () => {
    // Regression: old substring check `key.includes('pi')` matched 'project.pipefittingjobs.*'
    store.setSemantic("project.pipefittingjobs.source", "adzuna + jooble", 0.9, "user");
    store.setSemantic("project.pi-memory.store", "sqlite via node:sqlite", 0.9, "user");

    // In a session with cwd slug 'pi' (project named just 'pi'),
    // pipefittingjobs should NOT appear.
    // We simulate a cwd whose slug resolves to 'pi' exactly.
    const { text } = await buildContextBlock(store, "/home/user/projects/pi");
    assert.ok(!text.includes("pipefittingjobs.source"), "slug 'pi' should not match 'pipefittingjobs'");
    // pi-memory also shouldn't match 'pi' slug (different slug: 'pi-memory')
    assert.ok(!text.includes("pi-memory.store"), "slug 'pi' should not match 'pi-memory'");
  });

  // ─── Selective injection tests ───────────────────────────────────

  it("selective: searches by prompt and returns relevant entries", async () => {
    store.setSemantic("pref.commit_style", "conventional commits", 0.9, "user");
    store.setSemantic("project.rosie.di", "Dagger dependency injection", 0.95, "consolidation");
    store.setSemantic("tool.sed", "use for daily note insertion", 0.9, "consolidation");

    const { text, stats } = await buildContextBlock(store, undefined, "how do I make commits");
    assert.ok(text.includes("Relevant Memory"));
    assert.ok(text.includes("commit"));
    assert.ok(stats.semantic > 0);
  });

  it("selective: preserves FTS relevance order", async () => {
    store.setSemantic("pref.z_ordering_strong", "orderingprobe orderingprobe orderingprobe STRONG_MARKER", 0.9, "user");
    store.setSemantic("pref.a_ordering_weak", "orderingprobe WEAK_MARKER", 0.9, "user");

    const expected = store.searchSemantic("orderingprobe", 10).map(entry => entry.key);
    assert.equal(expected.length, 2);

    const { text } = await buildContextBlock(store, undefined, "orderingprobe");
    const markerFor = (key: string) => key.includes("strong") ? "STRONG_MARKER" : "WEAK_MARKER";
    assert.ok(text.indexOf(markerFor(expected[0])) < text.indexOf(markerFor(expected[1])));
  });

  it("selective: always includes lessons regardless of prompt", async () => {
    const { text } = await buildContextBlock(store, undefined, "something totally unrelated xyz");
    assert.ok(text.includes("Learned Corrections"));
    assert.ok(text.includes("DON'T:"));
  });

  it("selective: filters lessons by relevance when config is selective", async () => {
    // Add lessons in different categories
    store.addLesson("Always verify exploit PoC before submission", "bug-bounty", "user", false);
    store.addLesson("Use conventional commits for all projects", "general", "user", false);
    store.addLesson("Never fabricate competitor claims in blog posts", "writing", "user", true);

    // With selective mode and a bug bounty prompt, should get bug-bounty + general lessons
    // FTS matches "bounty" against the category field and "exploit" against rule text
    const { text: bbText } = await buildContextBlock(store, undefined, "found an exploit on the bug bounty target", { lessonInjection: "selective" });
    assert.ok(bbText.includes("verify exploit"), "should include bug-bounty lesson for bounty prompt");
    assert.ok(bbText.includes("conventional commits"), "should include general lessons");

    // With selective mode and a writing prompt, should get writing + general lessons
    const { text: writeText } = await buildContextBlock(store, undefined, "write a blog post about testing", { lessonInjection: "selective" });
    assert.ok(writeText.includes("fabricate"), "should include writing lesson for blog prompt");
    assert.ok(writeText.includes("conventional commits"), "should include general lessons");
  });

  it("selective: mode 'all' still includes all lessons", async () => {
    const { text } = await buildContextBlock(store, undefined, "something totally unrelated xyz", { lessonInjection: "all" });
    assert.ok(text.includes("Learned Corrections"));
    assert.ok(text.includes("DON'T:"));
  });

  it("selective: excludes other-project facts even when FTS text matches", async () => {
    // Simulate a scenario where a Prisma-related fact from project 'rise' could
    // match a prompt about prisma, but we're in a different project.
    store.setSemantic("project.rise.testing", "use fabricca (from @repo/prisma/testing) for fixtures", 0.95, "user");
    store.setSemantic("project.myapp.orm", "prisma with postgres", 0.95, "user");

    // In myapp context: prompt mentions prisma — should get myapp fact, not rise
    const { text } = await buildContextBlock(store, "/home/user/projects/myapp", "how do I set up prisma migrations");
    assert.ok(text.includes("myapp.orm"), "should include current project prisma fact");
    assert.ok(!text.includes("rise.testing"), "should NOT include rise's prisma fact in myapp session");
  });

  it("selective: includes project context when cwd matches", async () => {
    const { text } = await buildContextBlock(store, "/workplace/samfp/Rosie", "how do I build");
    // Should find rosie entries via project slug search
    assert.ok(text.includes("rosie"));
  });

  it("selective: returns only lessons when prompt matches nothing", async () => {
    const { text, stats } = await buildContextBlock(store, undefined, "zzzzqqqq xyzzy nonsense");
    // No semantic hits, but lessons should still be there
    assert.ok(text.includes("Learned Corrections"));
    assert.equal(stats.semantic, 0);
    assert.ok(stats.lessons > 0);
  });
});

describe("buildContextBlock recall tracking", () => {
  let store: MemoryStore;
  let tmpDir: string;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-memory-recall-test-"));
    store = new MemoryStore(join(tmpDir, "test.db"));
  });

  after(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reports what it included and leaves out what was already recalled", async () => {
    store.setSemantic("pref.shell", "zsh with starship prompt", 0.9, "user");
    store.addLesson("Run the shell linter before committing", "shell", "user", false);

    const first = await buildContextBlock(store, undefined, "which shell prompt?");
    assert.equal(first.included.semantic.length, 1);
    assert.equal(first.included.lessons.length, 1);

    const recalled = { semantic: new Set(first.included.semantic), lessons: new Set(first.included.lessons) };
    const second = await buildContextBlock(store, undefined, "which shell prompt?", undefined, recalled);
    assert.equal(second.text, "");
    assert.deepEqual(second.included, { semantic: [], lessons: [] });
  });

  it("does not count entries cut by the size cap as included", async () => {
    for (let i = 0; i < 12; i++) store.setSemantic(`pref.big${i}`, `bigvalue ${"x".repeat(900)} ${i}`, 0.9, "user");

    const first = await buildContextBlock(store, undefined, "bigvalue");
    assert.ok(first.text.endsWith("... (truncated)\n</memory>"));
    for (const id of first.included.semantic) assert.ok(first.text.includes(id.split("#")[0]!.split(".").slice(1).join(".")));

    const recalled = { semantic: new Set(first.included.semantic), lessons: new Set(first.included.lessons) };
    const second = await buildContextBlock(store, undefined, "bigvalue", undefined, recalled);
    assert.ok(second.included.semantic.length > 0, "entries cut off last time come back");
    for (const id of second.included.semantic) assert.ok(!recalled.semantic.has(id));
  });
});
