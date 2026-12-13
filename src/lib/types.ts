export type ItemStatus = "to_explore" | "finished" | "archived";
export type StatusFilter = ItemStatus | "all";
export type TriageBucket = "actionable" | "deep_read" | "quick_watch" | "low_context";
export type TriageBucketFilter = TriageBucket | "all";

export interface CollectionItem {
  id: string;
  source: "x" | "youtube" | "website";
  externalId: string;
  sourceSortIndex: string | null;
  title: string;
  author: string;
  savedText: string;
  gist: string | null;
  originalUrl: string;
  addedAt: string;
  status: ItemStatus;
  rating: number | null;
  takeaway: string | null;
  isDemo: boolean;
  triageBucket: TriageBucket;
}

export interface ReviewDraft {
  rating: number | null;
  takeaway: string;
}

export type ReviewCommand = "save" | "finish" | "archive";

export type ReviewResult =
  | { ok: true; item: CollectionItem }
  | { ok: false; error: string };

export type BulkArchiveResult =
  | { ok: true; items: CollectionItem[]; archivedCount: number }
  | { ok: false; error: string };

export type DeleteResult =
  | { ok: true }
  | { ok: false; error: string };
