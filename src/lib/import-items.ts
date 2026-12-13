import "server-only";

import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { getItem } from "./collection";
import { withDatabase } from "./database";
import {
  parseImportInput,
  type ImportInput,
  type ImportMode,
  type InvalidImportRow,
  type ParsedImportItem,
} from "./import-parser";
import type { CollectionItem } from "./types";

export interface ImportSampleItem {
  title: string;
  source: CollectionItem["source"];
  originalUrl: string;
  author: string;
}

export interface ImportPreviewSummary {
  mode: ImportMode;
  totalValid: number;
  newCount: number;
  existingCount: number;
  duplicateInInputCount: number;
  invalidCount: number;
  newSample: ImportSampleItem[];
  existingSample: ImportSampleItem[];
  invalidRows: InvalidImportRow[];
}

export type ImportPreviewResult =
  | { ok: true; preview: ImportPreviewSummary }
  | { ok: false; error: string };

export interface ImportCommitSummary {
  mode: ImportMode;
  insertedCount: number;
  skippedExistingCount: number;
  duplicateInInputCount: number;
  invalidCount: number;
  firstInsertedItem: CollectionItem | null;
}

export type ImportCommitResult =
  | { ok: true; summary: ImportCommitSummary }
  | { ok: false; error: string };

const PREVIEW_NEW_SAMPLE_LIMIT = 20;
const PREVIEW_EXISTING_SAMPLE_LIMIT = 10;
const PREVIEW_INVALID_LIMIT = 25;
const QUERY_CHUNK_SIZE = 100;

async function findExistingKeys(
  database: Pick<Client, "execute">,
  items: readonly ParsedImportItem[],
): Promise<Set<string>> {
  const existing = new Set<string>();
  const bySource = new Map<CollectionItem["source"], string[]>();

  for (const item of items) {
    const list = bySource.get(item.source) ?? [];
    list.push(item.externalId);
    bySource.set(item.source, list);
  }

  for (const [source, ids] of bySource.entries()) {
    for (let offset = 0; offset < ids.length; offset += QUERY_CHUNK_SIZE) {
      const chunk = ids.slice(offset, offset + QUERY_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const { rows } = await database.execute({
        sql: `SELECT external_id FROM source_items WHERE source = ? AND external_id IN (${placeholders})`,
        args: [source, ...chunk],
      });
      for (const row of rows) {
        existing.add(`${source}:${String(row.external_id)}`);
      }
    }
  }

  return existing;
}

function toSampleItem(item: ParsedImportItem): ImportSampleItem {
  return {
    title: item.title,
    source: item.source,
    originalUrl: item.originalUrl,
    author: item.author,
  };
}

export async function previewImport(input: ImportInput): Promise<ImportPreviewResult> {
  const parsed = parseImportInput(input);
  if (!parsed.ok) return parsed;
  const { batch } = parsed;

  return withDatabase(async (database): Promise<ImportPreviewResult> => {
    const existingKeys = await findExistingKeys(database, batch.items);
    const newItems: ParsedImportItem[] = [];
    const existingItems: ParsedImportItem[] = [];

    for (const item of batch.items) {
      const key = `${item.source}:${item.externalId}`;
      if (existingKeys.has(key)) {
        existingItems.push(item);
      } else {
        newItems.push(item);
      }
    }

    return {
      ok: true,
      preview: {
        mode: batch.mode,
        totalValid: batch.items.length,
        newCount: newItems.length,
        existingCount: existingItems.length,
        duplicateInInputCount: batch.duplicateInInputCount,
        invalidCount: batch.invalidRows.length,
        newSample: newItems.slice(0, PREVIEW_NEW_SAMPLE_LIMIT).map(toSampleItem),
        existingSample: existingItems.slice(0, PREVIEW_EXISTING_SAMPLE_LIMIT).map(toSampleItem),
        invalidRows: batch.invalidRows.slice(0, PREVIEW_INVALID_LIMIT),
      },
    };
  });
}

export async function commitImport(input: ImportInput): Promise<ImportCommitResult> {
  const parsed = parseImportInput(input);
  if (!parsed.ok) return parsed;
  const { batch } = parsed;

  if (batch.items.length === 0) {
    return {
      ok: false,
      error: "No valid links were found to import. Fix the highlighted lines and try again.",
    };
  }

  return withDatabase(async (database): Promise<ImportCommitResult> => {
    const transaction = await database.transaction("write");
    try {
      const addedAtBase = Date.now();
      let insertedCount = 0;
      let skippedExistingCount = 0;
      let firstInsertedId: string | null = null;

      const orderedItems = batch.mode === "xarchive"
        ? [...batch.items].sort((a, b) => {
            const left = a.sourceSortIndex;
            const right = b.sourceSortIndex;
            if (left === null && right === null) return 0;
            if (left === null) return -1;
            if (right === null) return 1;
            return right.length - left.length || (left < right ? 1 : left > right ? -1 : 0);
          })
        : batch.items;

      for (let index = 0; index < orderedItems.length; index += 1) {
        const item = orderedItems[index];
        const id = item.id || randomUUID();
        // Keep a deterministic descending added_at order (newest sourceSortIndex first for xarchive, input order for URLs).
        const addedAt = new Date(addedAtBase - index).toISOString();

        const result = await transaction.execute({
          sql: `INSERT INTO source_items (
            id, source, external_id, title, author, saved_text, original_url, added_at,
            source_sort_index, snapshot_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (source, external_id) DO NOTHING`,
          args: [
            id,
            item.source,
            item.externalId,
            item.title,
            item.author,
            item.savedText,
            item.originalUrl,
            addedAt,
            item.sourceSortIndex,
            item.sourceSnapshot,
          ],
        });

        // Non-destructive merge: existing items and their personal reviews are never overwritten.
        if (result.rowsAffected === 0) {
          skippedExistingCount += 1;
          continue;
        }

        await transaction.execute({
          sql: "INSERT INTO generated_enrichment (item_id, gist, snapshot_json) VALUES (?, ?, ?)",
          args: [id, item.gist, item.enrichmentSnapshot],
        });
        await transaction.execute({
          sql: "INSERT INTO personal_reviews (item_id, status) VALUES (?, 'to_explore')",
          args: [id],
        });

        if (firstInsertedId === null) firstInsertedId = id;
        insertedCount += 1;
      }

      if (batch.exportProvenance) {
        await transaction.execute({
          sql: `INSERT INTO bootstrap_exports (sha256, seeded_at, source_metadata_json, enrichment_metadata_json)
            VALUES (?, ?, ?, ?) ON CONFLICT (sha256) DO NOTHING`,
          args: [
            batch.exportProvenance.sha256,
            new Date(addedAtBase).toISOString(),
            batch.exportProvenance.sourceMetadataJson,
            batch.exportProvenance.enrichmentMetadataJson,
          ],
        });
      }

      const firstInsertedItem = firstInsertedId ? await getItem(firstInsertedId, transaction) ?? null : null;
      await transaction.commit();

      return {
        ok: true,
        summary: {
          mode: batch.mode,
          insertedCount,
          skippedExistingCount,
          duplicateInInputCount: batch.duplicateInInputCount,
          invalidCount: batch.invalidRows.length,
          firstInsertedItem,
        },
      };
    } finally {
      try {
        if (!transaction.closed) await transaction.rollback();
      } finally {
        transaction.close();
      }
    }
  });
}
