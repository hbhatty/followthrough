import type { CollectionItem, StatusFilter } from "../../lib/types";

export const statusLabels: Record<StatusFilter, string> = {
  to_explore: "To explore",
  finished: "Finished",
  archived: "Archived",
  all: "All",
};

export const sourceLabels: Record<CollectionItem["source"], string> = {
  x: "X",
  youtube: "YouTube",
  website: "Website",
};

export function sourceDescription(item: CollectionItem): string {
  const label = sourceLabels[item.source];
  if (item.author) return `${label} · ${item.author}`;
  if (item.source !== "website") return label;
  try {
    const host = new URL(item.originalUrl).hostname.replace(/^www\./i, "");
    return host ? `${label} · ${host}` : label;
  } catch {
    return label;
  }
}

const addedTimestampFormatter = new Intl.DateTimeFormat("en", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
  timeZoneName: "short",
});

export function formatAddedTimestamp(value: string): string {
  return addedTimestampFormatter.format(Date.parse(value));
}
