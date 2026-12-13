import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createClient } from "@libsql/client";
import { getDatabase } from "../src/lib/database";
import { listItems } from "../src/lib/collection";
import { commitImport, previewImport } from "../src/lib/import-items";
import { deriveTitleFromUrl, MAX_IMPORT_BYTES, parseImportInput } from "../src/lib/import-parser";
import { MAX_LINK_TITLE_LENGTH } from "../src/lib/link-url";
import { saveReview } from "../src/lib/reviews";
import { saveLink } from "../src/lib/save-link";
import { copyDatabase } from "./migrate-cloud";

function sampleEnrichedXArchive() {
  return JSON.stringify({
    export_metadata: {
      schema_version: 2,
      tool: "xarchive",
      exported_at: "2026-09-10T00:00:00Z",
    },
    enrichment_metadata: {
      model: "offline-test",
      generated_at: "2026-09-12T00:00:00Z",
    },
    bookmarks: [
      {
        tweet_id: "001891234567890123456",
        sort_index: "1999999999999999902",
        full_text: "Indexing strategies for write-heavy SQLite tables using WAL mode.",
        author: { screen_name: "db_notes", name: "Ada Lovelace" },
        enrichment: {
          auto_title: "SQLite WAL indexing patterns for write-heavy workloads",
          auto_gist: "Explains WAL checkpoint sizing and covering indexes.",
          original_post_url: "https://x.com/db_notes/status/1891234567890123456",
        },
      },
      {
        tweet_id: "1891234567890123456",
        sort_index: "1999999999999999901",
        full_text: "Duplicate entry inside same export.",
        author: { screen_name: "db_notes", name: "Ada Lovelace" },
        enrichment: {
          auto_title: "Duplicate should be counted not inserted twice",
          auto_gist: "Duplicate",
        },
      },
      {
        tweet_id: "not-a-number",
        full_text: "Bad ID row",
        author: { screen_name: "bad_row", name: "" },
      },
      {
        tweet_id: "1891234567890123457",
        sort_index: "1999999999999999900",
        full_text: "Short raw bookmark without enrichment object\nSecond line ignored for title",
        author: { screen_name: "raw_author", name: "" },
      },
    ],
  });
}

test("import parser handles xarchive schema 2 and bulk URL formats cleanly", async (t) => {
  await t.test("parses enriched and raw xarchive bookmarks while preserving exact decimal IDs", () => {
    const result = parseImportInput({ mode: "xarchive", payload: sampleEnrichedXArchive() });
    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.batch.mode, "xarchive");
    assert.equal(result.batch.items.length, 2);
    assert.equal(result.batch.duplicateInInputCount, 1);
    assert.equal(result.batch.invalidRows.length, 1);
    assert.equal(result.batch.invalidRows[0].location, "Bookmark 3");
    assert.ok(result.batch.exportProvenance?.sha256);

    const first = result.batch.items[0];
    assert.equal(first.id, "x-1891234567890123456");
    assert.equal(first.externalId, "1891234567890123456");
    assert.equal(first.sourceSortIndex, "1999999999999999902");
    assert.equal(first.title, "SQLite WAL indexing patterns for write-heavy workloads");
    assert.equal(first.author, "Ada Lovelace (@db_notes)");
    assert.equal(first.gist, "Explains WAL checkpoint sizing and covering indexes.");
    assert.equal(JSON.parse(first.sourceSnapshot ?? "{}").enrichment, undefined);
    assert.ok(first.enrichmentSnapshot);

    const second = result.batch.items[1];
    assert.equal(second.externalId, "1891234567890123457");
    assert.equal(second.author, "@raw_author");
    assert.equal(second.title, "Short raw bookmark without enrichment object");
    assert.equal(second.gist, null);
    assert.equal(second.enrichmentSnapshot, null);
    assert.equal(second.originalUrl, "https://x.com/i/web/status/1891234567890123457");
  });

  await t.test("rejects malformed xarchive exports and oversized payloads", () => {
    assert.equal(parseImportInput({ mode: "xarchive", payload: "{not-json" }).ok, false);
    assert.equal(
      parseImportInput({
        mode: "xarchive",
        payload: JSON.stringify({ export_metadata: { schema_version: 1 }, bookmarks: [] }),
      }).ok,
      false,
    );
    assert.equal(
      parseImportInput({
        mode: "xarchive",
        payload: JSON.stringify({ export_metadata: { schema_version: 2 }, bookmarks: [] }),
      }).ok,
      false,
    );
    assert.equal(
      parseImportInput({
        mode: "urls",
        payload: "a".repeat(MAX_IMPORT_BYTES + 1),
      }).ok,
      false,
    );
  });

  await t.test("parses bulk URLs with markdown, pipe/tab titles, deduping, and validation", () => {
    const bulk = [
      "# Reading list comments are ignored",
      "",
      "https://example.org/guides/query-planner-internals",
      "[SQLite Deep Dive](https://youtu.be/dQw4w9WgXcQ?t=45)",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ | Duplicate video",
      "https://x.com/ada/status/00987654321 | Pipe titled post",
      "https://twitter.com/ada/status/987654321",
      "Tab titled site\thttps://example.net/notes",
      "file:///etc/passwd",
      "https://user:secret@example.com/private",
      `https://example.com/too-long | ${"x".repeat(MAX_LINK_TITLE_LENGTH + 1)}`,
    ].join("\n");

    const result = parseImportInput({ mode: "urls", payload: bulk });
    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.batch.items.length, 4);
    assert.equal(result.batch.duplicateInInputCount, 2);
    assert.equal(result.batch.invalidRows.length, 3);

    assert.equal(result.batch.items[0].source, "website");
    assert.equal(result.batch.items[0].title, "example.org — query planner internals");
    assert.equal(result.batch.items[1].source, "youtube");
    assert.equal(result.batch.items[1].externalId, "dQw4w9WgXcQ");
    assert.equal(result.batch.items[1].title, "SQLite Deep Dive");
    assert.equal(result.batch.items[1].originalUrl, "https://youtu.be/dQw4w9WgXcQ?t=45");
    assert.equal(result.batch.items[2].source, "x");
    assert.equal(result.batch.items[2].externalId, "987654321");
    assert.equal(result.batch.items[2].title, "Pipe titled post");
    assert.equal(result.batch.items[3].title, "Tab titled site");
  });

  await t.test("deriveTitleFromUrl builds clean fallback titles offline", () => {
    assert.equal(
      deriveTitleFromUrl(new URL("https://x.com/kernel_dev/status/12345"), "x", "12345"),
      "X post by @kernel_dev",
    );
    assert.equal(
      deriveTitleFromUrl(new URL("https://x.com/i/web/status/12345"), "x", "12345"),
      "X post 12345",
    );
    assert.equal(
      deriveTitleFromUrl(new URL("https://youtu.be/abc12345678"), "youtube", "abc12345678"),
      "YouTube video (abc12345678)",
    );
    assert.equal(
      deriveTitleFromUrl(new URL("https://www.postgresql.org/"), "website", "https://www.postgresql.org/"),
      "postgresql.org",
    );
  });
});

test("in-app import previews dry-run, commits atomically, preserves reviews, and keeps cloud migration compatible", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "followthrough-import-"));
  const keys = ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "VERCEL", "DATABASE_PATH"] as const;
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) delete process.env[key];
  process.env.DATABASE_PATH = join(directory, "collection.sqlite");

  try {
    const database = await getDatabase();

    await t.test("previewImport does not mutate the database and detects existing items", async () => {
      const manual = await saveLink(
        "https://x.com/db_notes/status/1891234567890123456",
        "My custom manual title",
      );
      assert.equal(manual.ok, true);
      if (!manual.ok) return;

      const reviewed = await saveReview(
        manual.item.id,
        { rating: 5, takeaway: "Keep this exact personal takeaway intact." },
        "finish",
      );
      assert.equal(reviewed.ok, true);

      const previewRes = await previewImport({ mode: "xarchive", payload: sampleEnrichedXArchive() });
      assert.equal(previewRes.ok, true);
      if (!previewRes.ok) return;

      assert.equal(previewRes.preview.newCount, 1);
      assert.equal(previewRes.preview.existingCount, 1);
      assert.equal(previewRes.preview.duplicateInInputCount, 1);
      assert.equal(previewRes.preview.invalidCount, 1);
      assert.equal(previewRes.preview.newSample[0].title, "Short raw bookmark without enrichment object");
      assert.equal(previewRes.preview.existingSample[0].title, "SQLite WAL indexing patterns for write-heavy workloads");

      // Confirm preview made zero writes.
      assert.equal((await database.execute("SELECT count(*) AS total FROM source_items")).rows[0].total, 1);
      assert.equal((await database.execute("SELECT count(*) AS total FROM bootstrap_exports")).rows[0].total, 0);
    });

    await t.test("commitImport inserts only new items and never overwrites existing reviews or titles", async () => {
      const commitRes = await commitImport({ mode: "xarchive", payload: sampleEnrichedXArchive() });
      assert.equal(commitRes.ok, true);
      if (!commitRes.ok) return;

      assert.equal(commitRes.summary.insertedCount, 1);
      assert.equal(commitRes.summary.skippedExistingCount, 1);
      assert.equal(commitRes.summary.duplicateInInputCount, 1);
      assert.equal(commitRes.summary.invalidCount, 1);
      assert.equal(commitRes.summary.firstInsertedItem?.externalId, "1891234567890123457");
      assert.equal(commitRes.summary.firstInsertedItem?.status, "to_explore");

      const allItems = await listItems();
      assert.equal(allItems.length, 2);

      const preserved = allItems.find((item) => item.externalId === "1891234567890123456");
      assert.ok(preserved);
      assert.equal(preserved.title, "My custom manual title");
      assert.equal(preserved.status, "finished");
      assert.equal(preserved.rating, 5);
      assert.equal(preserved.takeaway, "Keep this exact personal takeaway intact.");

      // Provenance recorded in bootstrap_exports.
      assert.equal((await database.execute("SELECT count(*) AS total FROM bootstrap_exports")).rows[0].total, 1);

      // Repeat commit is completely idempotent.
      const repeat = await commitImport({ mode: "xarchive", payload: sampleEnrichedXArchive() });
      assert.equal(repeat.ok, true);
      if (repeat.ok) {
        assert.equal(repeat.summary.insertedCount, 0);
        assert.equal(repeat.summary.skippedExistingCount, 2);
        assert.equal(repeat.summary.firstInsertedItem, null);
      }
    });

    await t.test("xarchive import orders newly inserted bookmarks newest sort_index first in default listItems view", async () => {
      const orderingPayload = JSON.stringify({
        export_metadata: { schema_version: 2, tool: "xarchive" },
        bookmarks: [
          {
            tweet_id: "1990000000000000001",
            sort_index: "1999999999999999910",
            full_text: "Older bookmark listed first in oldest-first export",
            author: { screen_name: "older_acct", name: "Older" },
          },
          {
            tweet_id: "1990000000000000002",
            sort_index: "1999999999999999920",
            full_text: "Newest bookmark listed last in oldest-first export",
            author: { screen_name: "newer_acct", name: "Newer" },
          },
        ],
      });

      const res = await commitImport({ mode: "xarchive", payload: orderingPayload });
      assert.equal(res.ok, true);
      if (!res.ok) return;

      assert.equal(res.summary.insertedCount, 2);
      assert.equal(res.summary.firstInsertedItem?.externalId, "1990000000000000002");
      const all = await listItems();
      const idxNewer = all.findIndex((item) => item.externalId === "1990000000000000002");
      const idxOlder = all.findIndex((item) => item.externalId === "1990000000000000001");
      assert.ok(idxNewer >= 0 && idxOlder > idxNewer);
    });

    await t.test("bulk URL import commits websites and YouTube links and deduplicates against existing items", async () => {
      const payload = [
        "https://example.org/docs/wal-mode | WAL Mode Docs",
        "[Systems Talk](https://www.youtube.com/watch?v=abc12345678)",
        "https://twitter.com/raw_author/status/1891234567890123457 | Already imported via xarchive",
      ].join("\n");

      const previewRes = await previewImport({ mode: "urls", payload });
      assert.equal(previewRes.ok, true);
      if (previewRes.ok) {
        assert.equal(previewRes.preview.newCount, 2);
        assert.equal(previewRes.preview.existingCount, 1);
      }

      const commitRes = await commitImport({ mode: "urls", payload });
      assert.equal(commitRes.ok, true);
      if (!commitRes.ok) return;

      assert.equal(commitRes.summary.insertedCount, 2);
      assert.equal(commitRes.summary.skippedExistingCount, 1);
      assert.equal(commitRes.summary.firstInsertedItem?.title, "WAL Mode Docs");
      assert.equal((await listItems()).length, 6);
    });

    await t.test("imported collection passes strict cloud migration copyDatabase verification", async () => {
      const target = createClient({ url: pathToFileURL(join(directory, "cloud-target.sqlite")).href });
      try {
        const counts = await copyDatabase(database, target);
        assert.equal(counts.source_items, 6);
        assert.equal(counts.generated_enrichment, 6);
        assert.equal(counts.personal_reviews, 6);
        assert.equal(counts.bootstrap_exports, 1);
      } finally {
        target.close();
      }
    });
  } finally {
    (await getDatabase()).close();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    await rm(directory, { recursive: true, force: true });
  }
});
