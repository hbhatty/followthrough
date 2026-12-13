import { createHash } from "node:crypto";
import { MAX_LINK_TITLE_LENGTH, parseLinkUrl } from "./link-url";
import type { CollectionItem } from "./types";

export const MAX_IMPORT_BYTES = 8 * 1024 * 1024; // 8 MiB raw input cap
export const MAX_IMPORT_ITEMS = 2000;

export type ImportMode = "xarchive" | "urls";

export interface ImportInput {
  mode: ImportMode;
  payload: string;
}

export interface ParsedImportItem {
  id: string;
  source: CollectionItem["source"];
  externalId: string;
  sourceSortIndex: string | null;
  title: string;
  author: string;
  savedText: string;
  gist: string | null;
  originalUrl: string;
  sourceSnapshot: string | null;
  enrichmentSnapshot: string | null;
}

export interface InvalidImportRow {
  location: string;
  reason: string;
}

export interface ParsedImportBatch {
  mode: ImportMode;
  items: ParsedImportItem[];
  duplicateInInputCount: number;
  invalidRows: InvalidImportRow[];
  exportProvenance?: {
    sha256: string;
    sourceMetadataJson: string;
    enrichmentMetadataJson: string;
  };
}

export type ParseImportResult =
  | { ok: true; batch: ParsedImportBatch }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseDecimalString(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return null;
  return value.trim().replace(/^0+(?=\d)/, "");
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function truncateTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_LINK_TITLE_LENGTH) return collapsed;
  const chars = Array.from(collapsed);
  if (chars.length <= MAX_LINK_TITLE_LENGTH) return collapsed;
  return `${chars.slice(0, MAX_LINK_TITLE_LENGTH - 1).join("").trimEnd()}…`;
}

function parseXPostUrl(value: unknown, fallbackExternalId: string): string | null {
  const candidate = cleanText(value) || `https://x.com/i/web/status/${fallbackExternalId}`;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === "https:" &&
      ["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(host) &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.href;
    }
  } catch {
    // Reject invalid URL without reflecting private text.
  }
  return null;
}

function deriveXFallbackTitle(fullText: string, handle: string, externalId: string): string {
  const firstLine = fullText
    .replace(/https?:\/\/\S+/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    return truncateTitle(firstLine.length > 96 ? `${Array.from(firstLine).slice(0, 95).join("").trimEnd()}…` : firstLine);
  }
  return handle ? `X post by @${handle}` : `X post ${externalId}`;
}

export function deriveTitleFromUrl(url: URL, source: CollectionItem["source"], externalId: string): string {
  if (source === "x") {
    const handleMatch = url.pathname.match(/^\/([A-Za-z0-9_]+)\/status\/\d+/);
    if (handleMatch && handleMatch[1].toLowerCase() !== "i") {
      return truncateTitle(`X post by @${handleMatch[1]}`);
    }
    return `X post ${externalId}`;
  }
  if (source === "youtube") {
    return `YouTube video (${externalId})`;
  }
  const host = url.hostname.replace(/^www\./i, "");
  const segments = url.pathname
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .filter(Boolean);
  if (segments.length === 0) return truncateTitle(host);
  const last = segments[segments.length - 1]
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/[-_+]+/g, " ")
    .trim();
  if (!last || /^\d+$/.test(last)) {
    const joined = segments.slice(-2).join(" / ").replace(/[-_+]+/g, " ").trim();
    return truncateTitle(joined ? `${host} — ${joined}` : host);
  }
  return truncateTitle(`${host} — ${last}`);
}

function parseXArchivePayload(payload: string): ParseImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { ok: false, error: "The uploaded file must be valid JSON." };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "Expected a JSON object matching an xarchive schema 2 export." };
  }
  if (!isRecord(parsed.export_metadata) || parsed.export_metadata.schema_version !== 2) {
    return { ok: false, error: "Expected an xarchive schema 2 export (export_metadata.schema_version must be 2)." };
  }
  if (!Array.isArray(parsed.bookmarks) || parsed.bookmarks.length === 0) {
    return { ok: false, error: "The export does not contain any bookmarks." };
  }
  if (parsed.bookmarks.length > MAX_IMPORT_ITEMS) {
    return { ok: false, error: `Imports are limited to ${MAX_IMPORT_ITEMS} items at a time.` };
  }

  const seen = new Set<string>();
  const items: ParsedImportItem[] = [];
  const invalidRows: InvalidImportRow[] = [];
  let duplicateInInputCount = 0;

  for (let index = 0; index < parsed.bookmarks.length; index += 1) {
    const location = `Bookmark ${index + 1}`;
    const value = parsed.bookmarks[index];
    if (!isRecord(value)) {
      invalidRows.push({ location, reason: "Bookmark entry must be an object." });
      continue;
    }

    const externalId = parseDecimalString(value.tweet_id);
    if (!externalId) {
      invalidRows.push({ location, reason: "tweet_id must be a decimal string." });
      continue;
    }

    if (seen.has(externalId)) {
      duplicateInInputCount += 1;
      continue;
    }

    const enrichment = value.enrichment === undefined ? null : isRecord(value.enrichment) ? value.enrichment : undefined;
    if (enrichment === undefined) {
      invalidRows.push({ location, reason: "enrichment must be an object when present." });
      continue;
    }

    if (!isRecord(value.author)) {
      invalidRows.push({ location, reason: "author must be an object." });
      continue;
    }
    const handle = cleanText(value.author.screen_name);
    if (!handle) {
      invalidRows.push({ location, reason: "author.screen_name must be a non-empty string." });
      continue;
    }
    const displayName = typeof value.author.name === "string" ? value.author.name.trim() : "";
    const fullText = typeof value.full_text === "string" ? value.full_text : "";

    const rawSortIndex = value.sort_index ?? enrichment?.source_sort_index;
    let sourceSortIndex: string | null = null;
    if (rawSortIndex !== undefined && rawSortIndex !== null && rawSortIndex !== "") {
      const parsedSort = parseDecimalString(rawSortIndex);
      if (!parsedSort) {
        invalidRows.push({ location, reason: "sort_index must be a decimal string." });
        continue;
      }
      sourceSortIndex = parsedSort;
    }

    const originalUrl = parseXPostUrl(
      enrichment?.original_post_url ?? enrichment?.stable_post_url,
      externalId,
    );
    if (!originalUrl) {
      invalidRows.push({ location, reason: "original_post_url must be an HTTPS X or Twitter URL." });
      continue;
    }

    const enrichedTitle = cleanText(enrichment?.auto_title);
    const title = enrichedTitle
      ? truncateTitle(enrichedTitle)
      : deriveXFallbackTitle(fullText, handle, externalId);

    const gist = enrichment && typeof enrichment.auto_gist === "string" && enrichment.auto_gist.trim()
      ? enrichment.auto_gist.trim()
      : null;

    const sourceSnapshotObj = { ...value };
    delete sourceSnapshotObj.enrichment;

    seen.add(externalId);
    items.push({
      id: `x-${externalId}`,
      source: "x",
      externalId,
      sourceSortIndex,
      title,
      author: displayName ? `${displayName} (@${handle})` : `@${handle}`,
      savedText: fullText,
      gist,
      originalUrl,
      sourceSnapshot: JSON.stringify(sourceSnapshotObj),
      enrichmentSnapshot: enrichment ? JSON.stringify(enrichment) : null,
    });
  }

  let exportProvenance: ParsedImportBatch["exportProvenance"];
  if (isRecord(parsed.enrichment_metadata)) {
    const sourceMetadata = { ...parsed };
    delete sourceMetadata.bookmarks;
    delete sourceMetadata.enrichment_metadata;
    exportProvenance = {
      sha256: createHash("sha256").update(Buffer.from(payload, "utf8")).digest("hex"),
      sourceMetadataJson: JSON.stringify(sourceMetadata),
      enrichmentMetadataJson: JSON.stringify(parsed.enrichment_metadata),
    };
  }

  return {
    ok: true,
    batch: {
      mode: "xarchive",
      items,
      duplicateInInputCount,
      invalidRows,
      exportProvenance,
    },
  };
}

function splitUrlLine(line: string): { rawUrl: string; explicitTitle: string } {
  const trimmed = line.trim();

  // Markdown link: [Title](https://example.com)
  const markdownMatch = trimmed.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/i);
  if (markdownMatch) {
    return { rawUrl: markdownMatch[2].trim(), explicitTitle: markdownMatch[1].trim() };
  }

  // Pipe or tab separated: "https://... | Title" or "Title | https://..."
  const delimiterMatch = trimmed.match(/^(.+?)\s*(?:\t|\|)\s*(.+)$/);
  if (delimiterMatch) {
    const first = delimiterMatch[1].trim();
    const second = delimiterMatch[2].trim();
    if (/^https?:\/\//i.test(first)) {
      return { rawUrl: first, explicitTitle: second };
    }
    if (/^https?:\/\//i.test(second)) {
      return { rawUrl: second, explicitTitle: first };
    }
  }

  return { rawUrl: trimmed, explicitTitle: "" };
}

function parseBulkUrlsPayload(payload: string): ParseImportResult {
  const lines = payload.split(/\r?\n/);
  const seen = new Set<string>();
  const items: ParsedImportItem[] = [];
  const invalidRows: InvalidImportRow[] = [];
  let duplicateInInputCount = 0;
  let nonEmptyCount = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index].trim();
    if (!rawLine || rawLine.startsWith("#")) continue;

    nonEmptyCount += 1;
    if (nonEmptyCount > MAX_IMPORT_ITEMS) {
      return { ok: false, error: `Imports are limited to ${MAX_IMPORT_ITEMS} lines at a time.` };
    }

    const location = `Line ${index + 1}`;
    const { rawUrl, explicitTitle } = splitUrlLine(rawLine);
    const parsed = parseLinkUrl(rawUrl);
    if (!parsed.ok) {
      invalidRows.push({ location, reason: parsed.error });
      continue;
    }

    if (explicitTitle.length > MAX_LINK_TITLE_LENGTH) {
      invalidRows.push({
        location,
        reason: `Title exceeds ${MAX_LINK_TITLE_LENGTH} characters.`,
      });
      continue;
    }

    const dedupeKey = `${parsed.source}:${parsed.externalId}`;
    if (seen.has(dedupeKey)) {
      duplicateInInputCount += 1;
      continue;
    }
    seen.add(dedupeKey);

    const title = explicitTitle || deriveTitleFromUrl(parsed.url, parsed.source, parsed.externalId);
    items.push({
      id: "",
      source: parsed.source,
      externalId: parsed.externalId,
      sourceSortIndex: null,
      title,
      author: "",
      savedText: "",
      gist: null,
      originalUrl: parsed.url.href,
      sourceSnapshot: null,
      enrichmentSnapshot: null,
    });
  }

  if (nonEmptyCount === 0) {
    return { ok: false, error: "Paste at least one link (one per line)." };
  }

  return {
    ok: true,
    batch: {
      mode: "urls",
      items,
      duplicateInInputCount,
      invalidRows,
    },
  };
}

export function parseImportInput(input: ImportInput): ParseImportResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Provide an import mode and content." };
  }
  if (input.mode !== "xarchive" && input.mode !== "urls") {
    return { ok: false, error: "Choose either X export (JSON) or Bulk URLs." };
  }
  if (typeof input.payload !== "string" || !input.payload.trim()) {
    return {
      ok: false,
      error: input.mode === "xarchive"
        ? "Choose an xarchive JSON file to preview."
        : "Paste at least one link (one per line).",
    };
  }
  const byteLength = Buffer.byteLength(input.payload, "utf8");
  if (byteLength > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Import input exceeds the 8 MB limit." };
  }

  return input.mode === "xarchive"
    ? parseXArchivePayload(input.payload)
    : parseBulkUrlsPayload(input.payload);
}
