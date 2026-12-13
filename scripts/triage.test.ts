import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createClient } from "@libsql/client";
import { listItems } from "../src/lib/collection";
import { getDatabase } from "../src/lib/database";
import { commitImport } from "../src/lib/import-items";
import { archiveItems, saveReview } from "../src/lib/reviews";
import { classifyTriageBucket, pickDailySprint } from "../src/lib/triage";
import type { CollectionItem } from "../src/lib/types";
import { copyDatabase } from "./migrate-cloud";

function itemStub(id: string, triageBucket: CollectionItem["triageBucket"], status: CollectionItem["status"] = "to_explore"): CollectionItem {
  return {
    id, source: "x", externalId: id, sourceSortIndex: null, title: id, author: "@u",
    savedText: "text", gist: null, originalUrl: `https://x.com/u/status/${id}`,
    addedAt: "2026-12-13T10:00:00.000Z", status, rating: null, takeaway: null, isDemo: false, triageBucket,
  };
}

test("classifyTriageBucket handles actionable, deep_read, quick_watch, low_context, and overrides", () => {
  assert.equal(classifyTriageBucket({
    source: "x", title: "Obsidian Journal and Kanban Workflow", savedText: "kanban board with tmux",
    gist: "Obsidian kanban workflow.", originalUrl: "https://x.com/u/status/1",
  }), "actionable");
  assert.equal(classifyTriageBucket({
    source: "x", title: "Vercel Labs UI", savedText: "",
    gist: "Links to GitHub repo vercel-labs/ui.", originalUrl: "https://x.com/vercel/status/2",
  }), "actionable");
  assert.equal(classifyTriageBucket({
    source: "x", title: "Critical Thinking", savedText: "", gist: "Addy Osmani X Article",
    originalUrl: "https://x.com/a/status/3", enrichmentSnapshot: JSON.stringify({ primary_type: "x_article" }),
  }), "deep_read");
  assert.equal(classifyTriageBucket({
    source: "x", title: "Saved Video Post Without Caption (@u)", savedText: "", gist: "Media only",
    originalUrl: "https://x.com/u/status/4", enrichmentSnapshot: JSON.stringify({ primary_type: "video" }),
  }), "low_context");
  assert.equal(classifyTriageBucket({
    source: "x", title: "UFC Upsets", savedText: "UFC upsets clip", gist: "UFC upsets.",
    originalUrl: "https://x.com/u/status/5",
  }), "quick_watch");
  assert.equal(classifyTriageBucket({
    source: "x", title: "Any", savedText: "Any", gist: null, originalUrl: "https://x.com/u/status/6",
    enrichmentSnapshot: JSON.stringify({ triage_bucket: "deep_read" }),
  }), "deep_read");
});

test("pickDailySprint picks a balanced 5-item mix and rotates cleanly on offset", () => {
  const pool = [
    itemStub("a1", "actionable"), itemStub("a2", "actionable"),
    itemStub("d1", "deep_read"), itemStub("d2", "deep_read"),
    itemStub("q1", "quick_watch"), itemStub("q2", "quick_watch"), itemStub("q3", "quick_watch"),
    itemStub("l1", "low_context"), itemStub("l2", "low_context"),
    itemStub("done", "actionable", "finished"),
  ];
  const first = pickDailySprint(pool, 0, 5);
  assert.deepEqual(first.map((x) => x.id), ["a1", "d1", "q1", "q2", "l1"]);
  const next = pickDailySprint(pool, 1, 5);
  assert.equal(next.length, 5);
  assert.notDeepEqual(next.map((x) => x.id), first.map((x) => x.id));
});

test("archiveItems bulk-archives to_explore items safely without altering finished items or notes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "followthrough-triage-"));
  const keys = ["DATABASE_PATH", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "VERCEL"] as const;
  const previous = keys.map((key) => process.env[key]);
  process.env.DATABASE_PATH = join(directory, "triage.sqlite");
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  delete process.env.VERCEL;

  try {
    const database = await getDatabase();
    const imported = await commitImport({
      mode: "xarchive",
      payload: JSON.stringify({
        export_metadata: { schema_version: 2, tool: "xarchive" },
        bookmarks: [
          { tweet_id: "2100000000000000001", sort_index: "2000000000000000003", full_text: "Prompt", author: { screen_name: "a", name: "A" } },
          { tweet_id: "2100000000000000002", sort_index: "2000000000000000002", full_text: "", author: { screen_name: "b", name: "B" }, enrichment: { auto_title: "Saved Video Post Without Caption (@b)", primary_type: "video" } },
          { tweet_id: "2100000000000000003", sort_index: "2000000000000000001", full_text: "Done", author: { screen_name: "c", name: "C" } },
        ],
      }),
    });
    assert.equal(imported.ok, true);
    assert.equal((await saveReview("x-2100000000000000001", { rating: 3, takeaway: "Draft" }, "save")).ok, true);
    assert.equal((await saveReview("x-2100000000000000003", { rating: 5, takeaway: "Keep" }, "finish")).ok, true);
    assert.equal((await archiveItems([])).ok, false);

    const res = await archiveItems(["x-2100000000000000001", "x-2100000000000000002", "x-2100000000000000003", "x-missing"]);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.archivedCount, 2);

    const all = await listItems();
    const item1 = all.find((x) => x.id === "x-2100000000000000001")!;
    const item3 = all.find((x) => x.id === "x-2100000000000000003")!;
    assert.equal(item1.status, "archived");
    assert.equal(item1.rating, 3);
    assert.equal(item1.takeaway, "Draft");
    assert.equal(item3.status, "finished");

    const target = createClient({ url: pathToFileURL(join(directory, "cloud.sqlite")).href });
    try {
      const counts = await copyDatabase(database, target);
      assert.equal(counts.source_items, 3);
    } finally {
      target.close();
    }
  } finally {
    (await getDatabase()).close();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    await rm(directory, { recursive: true, force: true });
  }
});
