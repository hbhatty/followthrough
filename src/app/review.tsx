"use client";

import { startTransition, useActionState, useEffect, useMemo, useRef, useState } from "react";
import type { CollectionItem, ReviewDraft, StatusFilter, TriageBucketFilter } from "../lib/types";
import { pickDailySprint, TRIAGE_BUCKET_LABELS, TRIAGE_BUCKETS } from "../lib/triage";
import type { ImportCommitSummary } from "../lib/import-items";
import type { SaveLinkResult } from "../lib/save-link";
import { isXUrl, MAX_LINK_TITLE_LENGTH, MAX_LINK_URL_LENGTH, parseLinkUrl, type LinkTitleResult } from "../lib/link-url";
import { formatAddedTimestamp, sourceDescription, sourceLabels, statusLabels } from "./_lib/presentation";
import { addLink, getLinkTitle } from "./actions";
import ImportPanel from "./import-panel";
import { useReviews } from "./use-reviews";
import styles from "./review.module.css";

const filters: StatusFilter[] = ["to_explore", "finished", "archived", "all"];
const sources = ["all", "x", "youtube", "website"] as const;
const originalLinkLabels: Record<CollectionItem["source"], string> = {
  x: "Open on X",
  youtube: "Watch on YouTube",
  website: "Open website",
};
const emptyViewLabels: Record<StatusFilter, string> = {
  to_explore: "Nothing to explore here.",
  finished: "No finished links here.",
  archived: "No archived links here.",
  all: "No saved links here.",
};
const ratings = [1, 2, 3, 4, 5];
const DAILY_GOAL = 5;
const bucketFilters: TriageBucketFilter[] = ["all", ...TRIAGE_BUCKETS];

export default function ReviewCollection({ items, initialDarkMode }: { items: readonly CollectionItem[]; initialDarkMode: boolean }) {
  const [darkMode, setDarkMode] = useState(initialDarkMode);
  const [source, setSource] = useState<(typeof sources)[number]>(
    () => items.some((item) => item.source === "x" && item.status === "to_explore") ? "x" : "all",
  );
  const [filter, setFilter] = useState<StatusFilter>("to_explore");
  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState<{ query: string; ids: Set<string> } | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [detailOpen, setDetailOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const navigationLock = useRef(false);
  const [focusRequest, setFocusRequest] = useState<{ itemId?: string; search?: true } | null>(null);
  const handledFocus = useRef<typeof focusRequest>(null);
  const queueRef = useRef<HTMLElement>(null);
  const queueScrollRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const selectedItemRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const detailTitleRef = useRef<HTMLHeadingElement>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [importBanner, setImportBanner] = useState<string | null>(null);
  const [skippedIds, setSkippedIds] = useState<Set<string>>(() => new Set());
  const [bucketFilter, setBucketFilter] = useState<TriageBucketFilter>("all");
  const [sprintOffset, setSprintOffset] = useState<number | null>(null);
  // shortcut: session-only cleared counter; persist in DB if multi-device daily streaks are ever needed.
  const [clearedCount, setClearedCount] = useState(0);
  const [bulkIds, setBulkIds] = useState<Set<string> | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const importButtonRef = useRef<HTMLButtonElement>(null);
  const shortcutsButtonRef = useRef<HTMLButtonElement>(null);
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [deleteState, setDeleteState] = useState<{ id: string; error?: string } | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleFocusRequested = useRef(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkTitle, setLinkTitle] = useState("");
  const [lookupResult, setLookupResult] = useState<LinkTitleResult | null>(null);
  const [titleFromLookup, setTitleFromLookup] = useState(false);
  const parsedLink = parseLinkUrl(linkUrl);
  const isXLink = parsedLink.ok && isXUrl(parsedLink.url);
  const titleRequired = isXLink || lookupResult !== null;
  const needsTitleLookup = !linkTitle.trim() && !titleRequired;
  const { drafts, saved, states, change, flush, act, remove, bulkArchive } = useReviews();
  const sourceItems = useMemo(() => {
    const matching = items.map((item) => saved[item.id] ?? item)
      .filter((item) => source === "all" || item.source === source);
    if (source === "x") {
      matching.sort((a, b) => {
        const left = a.sourceSortIndex;
        const right = b.sourceSortIndex;
        // Newly added links precede the separately ordered bookmark snapshot.
        if (left === null) return right === null ? 0 : -1;
        if (right === null) return 1;
        return right.length - left.length || (left < right ? 1 : left > right ? -1 : 0);
      });
    }
    return matching;
  }, [items, saved, source]);
  const allCurrent = useMemo(() => items.map((item) => saved[item.id] ?? item), [items, saved]);
  const totalToExplore = useMemo(() => allCurrent.filter((item) => item.status === "to_explore").length, [allCurrent]);
  const searchItems = search ? sourceItems.filter((item) => search.ids.has(item.id)) : sourceItems;
  const statusItems = searchItems.filter((item) => filter === "all" || item.status === filter);
  const unskipped = statusItems.filter((item) => !(item.status === "to_explore" && skippedIds.has(item.id)));
  const visibleItems = useMemo(() => {
    if (sprintOffset !== null) {
      return pickDailySprint(allCurrent.filter((item) => !skippedIds.has(item.id)), sprintOffset, DAILY_GOAL);
    }
    return bucketFilter === "all" ? unskipped : unskipped.filter((item) => item.triageBucket === bucketFilter);
  }, [sprintOffset, allCurrent, skippedIds, bucketFilter, unskipped]);
  const skippedInViewCount = statusItems.length - unskipped.length;
  const selected = visibleItems.find((item) => item.id === selectedId) ?? visibleItems[0];
  const selectedItemId = selected?.id;
  const draft = selected ? drafts[selected.id] ?? { rating: selected.rating, takeaway: selected.takeaway ?? "" } : null;
  const reviewState = selected ? states[selected.id] : undefined;
  const hasRating = draft?.rating != null;
  const hasNote = !!draft?.takeaway.trim();
  const canFinish = hasRating && hasNote;
  const finishHint = selected?.status === "finished" || canFinish ? ""
    : hasRating ? "Add a note to finish."
    : hasNote ? "Add a rating to finish."
    : "Add a rating and a note to finish.";

  useEffect(() => {
    if (queueScrollRef.current) queueScrollRef.current.scrollTop = 0;
  }, [source, filter, search]);

  useEffect(() => {
    if (detailRef.current) detailRef.current.scrollTop = 0;
  }, [selectedItemId]);

  useEffect(() => {
    if (busy || !focusRequest || handledFocus.current === focusRequest) return;
    // The action result can arrive before the refreshed collection.
    if (focusRequest.itemId && selectedItemId !== focusRequest.itemId) return;
    handledFocus.current = focusRequest;
    if (focusRequest.search) {
      searchInputRef.current?.focus();
    } else if (focusRequest.itemId && detailOpen) {
      selectedItemRef.current?.scrollIntoView({ block: "nearest" });
      detailTitleRef.current?.focus({ preventScroll: true });
      if (detailRef.current) detailRef.current.scrollTop = 0;
      window.scrollTo(0, 0);
    } else if (focusRequest.itemId) {
      selectedItemRef.current?.focus();
    } else {
      queueRef.current?.focus();
    }
  }, [busy, detailOpen, selectedItemId, focusRequest]);

  async function navigate(changeView: () => void) {
    if (navigationLock.current) return;
    navigationLock.current = true;
    setBusy(true);
    try {
      if (selected && !(await flush(selected))) return;
      changeView();
    } finally {
      navigationLock.current = false;
      setBusy(false);
    }
  }

  function applySearch(value: string) {
    void navigate(() => {
      const query = value.trim();
      const needle = query.toLowerCase();
      const ids = new Set<string>();
      if (needle) {
        for (const original of items) {
          const item = saved[original.id] ?? original;
          const note = drafts[item.id]?.takeaway ?? item.takeaway ?? "";
          if (item.title.toLowerCase().includes(needle) ||
              item.savedText.toLowerCase().includes(needle) ||
              item.gist?.toLowerCase().includes(needle) ||
              note.toLowerCase().includes(needle)) ids.add(item.id);
        }
      }
      // Keep submitted matches stable while a matching note is being edited.
      setSearch(query ? { query, ids } : null);
      setSearchText(query);
      setSelectedId(undefined);
      setDetailOpen(false);
      setFocusRequest({ search: true });
    });
  }

  function updateDraft(patch: Partial<ReviewDraft>) {
    if (selected && !navigationLock.current) change(selected, patch, "rating" in patch);
  }

  async function skipForNow() {
    if (!selected || selected.status !== "to_explore" || navigationLock.current) return;
    navigationLock.current = true;
    setBusy(true);
    const item = selected;
    const position = visibleItems.findIndex((candidate) => candidate.id === item.id);
    const next = visibleItems[position + 1] ?? visibleItems[position - 1];
    try {
      if (!(await flush(item))) return;
      setSkippedIds((previous) => {
        const updated = new Set(previous);
        updated.add(item.id);
        return updated;
      });
      setSelectedId(next?.id);
      setDetailOpen(!!next);
      setFocusRequest({ itemId: next?.id });
    } finally {
      navigationLock.current = false;
      setBusy(false);
    }
  }

  function startNewSession() {
    void navigate(() => {
      setSkippedIds(new Set());
      setFilter("to_explore");
      setSelectedId(undefined);
      setDetailOpen(false);
    });
  }

  function toggleSprint() {
    void navigate(() => {
      const enabling = sprintOffset === null;
      setSprintOffset(enabling ? 0 : null);
      setBulkIds(null);
      if (enabling) {
        setFilter("to_explore");
        setSource("all");
        setBucketFilter("all");
        setSearch(null);
        setSearchText("");
      }
      setSelectedId(undefined);
      setDetailOpen(false);
    });
  }

  async function confirmBulkArchive() {
    if (!bulkIds || navigationLock.current) return;
    const targets = visibleItems.filter((item) => item.status === "to_explore" && bulkIds.has(item.id));
    if (targets.length === 0) return;
    if (!window.confirm(
      `Archive ${targets.length} selected ${targets.length === 1 ? "link" : "links"}?\n\nArchived links stay under Archived and existing notes or ratings are preserved.`,
    )) return;
    navigationLock.current = true;
    setBusy(true);
    try {
      if (selected && !bulkIds.has(selected.id) && !(await flush(selected))) return;
      const result = await bulkArchive(targets);
      if (!result.ok) {
        setImportBanner(result.error);
        return;
      }
      setClearedCount((prev) => prev + result.archivedCount);
      setBulkIds(null);
      setSelectedId(undefined);
      setDetailOpen(false);
      setImportBanner(`Archived ${result.archivedCount} ${result.archivedCount === 1 ? "link" : "links"}.`);
    } finally {
      navigationLock.current = false;
      setBusy(false);
    }
  }

  const keyboardHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  useEffect(() => {
    keyboardHandlerRef.current = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (busy || addOpen || importOpen) return;

      const target = event.target as HTMLElement | null;
      const isEditable = Boolean(
        target && (
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable
        ),
      );

      if (event.key === "Escape" && shortcutsOpen) {
        event.preventDefault();
        setShortcutsOpen(false);
        shortcutsButtonRef.current?.focus();
        return;
      }

      if (isEditable) return;

      if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }

      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (event.key === "j" || event.key === "ArrowDown" || event.key === "k" || event.key === "ArrowUp") {
        if (visibleItems.length === 0) return;
        const delta = event.key === "j" || event.key === "ArrowDown" ? 1 : -1;
        const currentIndex = selected ? visibleItems.findIndex((item) => item.id === selected.id) : -1;
        const targetIndex = currentIndex === -1
          ? (delta > 0 ? 0 : visibleItems.length - 1)
          : Math.min(visibleItems.length - 1, Math.max(0, currentIndex + delta));
        const nextItem = visibleItems[targetIndex];
        if (!nextItem || nextItem.id === selected?.id) return;
        event.preventDefault();
        void navigate(() => {
          setSelectedId(nextItem.id);
          setDetailOpen(true);
          setFocusRequest({ itemId: nextItem.id });
        });
        return;
      }

      if (!selected) return;

      if (event.key >= "1" && event.key <= "5") {
        event.preventDefault();
        updateDraft({ rating: Number(event.key) });
        return;
      }

      if (event.key === "n") {
        event.preventDefault();
        noteTextareaRef.current?.focus();
        return;
      }

      if (event.key === "s" && selected.status === "to_explore") {
        event.preventDefault();
        void skipForNow();
        return;
      }

      if (event.key === "a" && selected.status === "to_explore") {
        event.preventDefault();
        void decide("archive");
      }
    };
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyboardHandlerRef.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  async function decide(command: "finish" | "archive" | "delete") {
    if (!selected || navigationLock.current) return;
    if (command === "delete" && !window.confirm(
      `Delete “${selected.title}” from followthrough?\n\nThis permanently removes the saved item, rating, and notes. It cannot be undone. The original website is not affected.`,
    )) return;
    navigationLock.current = true;
    setBusy(true);
    const item = selected;
    const wasToExplore = item.status === "to_explore";
    const position = visibleItems.findIndex((candidate) => candidate.id === item.id);
    const next = visibleItems[position + 1] ?? visibleItems[position - 1];
    try {
      if (command === "delete") {
        setDeleteState({ id: item.id });
        const result = await remove(item);
        if (!result.ok) {
          setDeleteState({ id: item.id, error: result.error });
          return;
        }
        setDeleteState(null);
      } else if (!(await act(item, command))) {
        return;
      }
      if (wasToExplore) setClearedCount((prev) => prev + 1);
      setSelectedId(next?.id);
      setDetailOpen(!!next);
      setFocusRequest({ itemId: next?.id });
    } finally {
      navigationLock.current = false;
      setBusy(false);
    }
  }

  const [saveResult, submitLink, isSaving] = useActionState<SaveLinkResult | null, FormData>(
    async (_previous, formData) => {
      if (navigationLock.current) return { ok: false, error: "Wait for the current review to save." };
      const parsed = parseLinkUrl(String(formData.get("url") ?? ""));
      if (!parsed.ok) return { ok: false, error: parsed.error };
      const title = String(formData.get("title") ?? "").trim();
      if (!title && (isXUrl(parsed.url) || lookupResult !== null)) {
        return { ok: false, error: "Enter a title before saving this link." };
      }
      if (title.length > MAX_LINK_TITLE_LENGTH) {
        return { ok: false, error: `Keep the title to ${MAX_LINK_TITLE_LENGTH} characters or fewer.` };
      }
      navigationLock.current = true;
      setBusy(true);
      try {
        if (!title) {
          let result: LinkTitleResult;
          try {
            result = await getLinkTitle(parsed.url.href);
          } catch {
            result = { ok: false, error: "Could not reach the title lookup service." };
          }
          setLookupResult(result);
          if (result.ok) {
            setLinkTitle(result.title);
            setTitleFromLookup(true);
          }
          titleFocusRequested.current = true;
          return null;
        }
        if (selected && !(await flush(selected))) {
          return { ok: false, error: "Your review could not be saved. Retry it before adding another link." };
        }
        const result = await addLink(formData);
        if (result.ok) {
          setSearch(null);
          setSearchText("");
          setImportBanner(null);
          setSkippedIds((previous) => {
            if (!previous.has(result.item.id)) return previous;
            const updated = new Set(previous);
            updated.delete(result.item.id);
            return updated;
          });
          if (source !== "all") setSource(result.item.source);
          setFilter(result.item.status);
          setSelectedId(result.item.id);
          setDetailOpen(true);
          setFocusRequest({ itemId: result.item.id });
          setLinkUrl("");
          setLinkTitle("");
          setLookupResult(null);
          setTitleFromLookup(false);
          setAddOpen(false);
        }
        return result;
      } catch {
        return { ok: false, error: "Could not reach the app. Your link has not been cleared; try again." };
      } finally {
        navigationLock.current = false;
        setBusy(false);
      }
    },
    null,
  );
  const isLookingUp = isSaving && needsTitleLookup;

  useEffect(() => {
    if (busy || isSaving || !addOpen || !titleFocusRequested.current) return;
    titleFocusRequested.current = false;
    titleInputRef.current?.focus();
  }, [busy, isSaving, addOpen, lookupResult]);

  function changeLinkUrl(value: string) {
    if (navigationLock.current) return;
    setLinkUrl(value);
    setLookupResult(null);
    titleFocusRequested.current = false;
    if (titleFromLookup) {
      setLinkTitle("");
      setTitleFromLookup(false);
    }
  }

  function changeTheme(checked: boolean) {
    setDarkMode(checked);
    document.cookie = `followthrough-dark=${checked ? "1" : "0"}; Path=/; Max-Age=31536000; SameSite=Lax`;
  }

  function closeAddLink() {
    if (navigationLock.current) return;
    setAddOpen(false);
    addButtonRef.current?.focus();
  }

  function closeImport() {
    if (navigationLock.current) return;
    setImportOpen(false);
    importButtonRef.current?.focus();
  }

  function openAddLink() {
    setImportOpen(false);
    setShortcutsOpen(false);
    setAddOpen(true);
  }

  function openImport() {
    setAddOpen(false);
    setShortcutsOpen(false);
    setImportOpen(true);
  }

  function handleImportCommitted(summary: ImportCommitSummary) {
    const parts = [
      `Imported ${summary.insertedCount} new ${summary.insertedCount === 1 ? "link" : "links"}`,
    ];
    if (summary.skippedExistingCount > 0) {
      parts.push(`${summary.skippedExistingCount} already saved, left unchanged`);
    }
    if (summary.invalidCount > 0) {
      parts.push(`${summary.invalidCount} invalid skipped`);
    }
    setImportBanner(`${parts.join(" · ")}.`);
    setImportOpen(false);
    setSearch(null);
    setSearchText("");
    setFilter("to_explore");
    if (summary.firstInsertedItem) {
      if (source !== "all" && source !== summary.firstInsertedItem.source) {
        setSource("all");
      }
      setSelectedId(summary.firstInsertedItem.id);
      setDetailOpen(true);
      setFocusRequest({ itemId: summary.firstInsertedItem.id });
    } else {
      importButtonRef.current?.focus();
    }
  }

  const summary = selected?.gist && (
    <section className={styles.savedContent} aria-label="Generated summary">
      <h3>Summary <span>(generated)</span></h3>
      <p>{selected.gist}</p>
    </section>
  );

  return (
    <div className={styles.collection} data-review-collection data-detail-open={detailOpen && !!selected} data-theme={darkMode ? "dark" : "light"}>
      <header className={styles.header}>
        <h1 className={styles.wordmark}>followthrough</h1>
        <div className={styles.headerActions}>
          <button ref={shortcutsButtonRef} type="button" className={styles.themeToggle} aria-expanded={shortcutsOpen}
            aria-controls="shortcuts-panel" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)"
            onClick={() => setShortcutsOpen((open) => !open)}>
            <span aria-hidden="true">?</span>
          </button>
          <button type="button" className={styles.themeToggle} aria-pressed={darkMode} aria-label="Dark mode"
            title="Dark mode" onClick={() => changeTheme(!darkMode)}>
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" />
              <path d="M8 1.5a6.5 6.5 0 0 0 0 13Z" fill="currentColor" />
            </svg>
          </button>
          <button ref={importButtonRef} type="button" className={styles.secondaryButton} disabled={busy || isSaving}
            aria-expanded={importOpen} aria-controls="import-panel"
            onClick={importOpen ? closeImport : openImport}>
            Import
          </button>
          <button ref={addButtonRef} type="button" className={styles.primaryButton} disabled={busy || isSaving}
            aria-expanded={addOpen} aria-controls="add-link-form"
            onClick={addOpen ? closeAddLink : openAddLink}>
            <span aria-hidden="true">+</span> Add link
          </button>
        </div>
      </header>

      {shortcutsOpen && (
        <section id="shortcuts-panel" className={styles.shortcutsPanel} aria-label="Keyboard shortcuts">
          <div className={styles.shortcutsGrid}>
            <span><kbd>j</kbd> / <kbd>k</kbd> Next or previous link</span>
            <span><kbd>/</kbd> Focus search</span>
            <span><kbd>1</kbd>–<kbd>5</kbd> Set usefulness rating</span>
            <span><kbd>n</kbd> Focus personal note</span>
            <span><kbd>s</kbd> Skip for now</span>
            <span><kbd>a</kbd> Archive link</span>
            <span><kbd>?</kbd> Toggle shortcuts</span>
          </div>
          <button type="button" className={styles.quietButton} onClick={() => { setShortcutsOpen(false); shortcutsButtonRef.current?.focus(); }}>
            Close
          </button>
        </section>
      )}

      {importOpen && (
        <ImportPanel
          disabled={busy || isSaving}
          onBeforeCommit={async () => (selected ? flush(selected) : true)}
          onCommitted={handleImportCommitted}
          onClose={closeImport}
        />
      )}

      {importBanner && !importOpen && (
        <div className={styles.importBanner} role="status">
          <p>{importBanner}</p>
          <button type="button" className={styles.quietButton} onClick={() => setImportBanner(null)}>Dismiss</button>
        </div>
      )}

      {addOpen && (
        <form id="add-link-form" className={styles.addLink} action={submitLink} aria-busy={isSaving}
          onKeyDown={(event) => { if (event.key === "Escape") closeAddLink(); }}>
          <fieldset className={styles.addFields} disabled={busy || isSaving}>
            <label>
              URL
              <input autoFocus name="url" type="url" required maxLength={MAX_LINK_URL_LENGTH}
                placeholder="https://…" value={linkUrl} onChange={(event) => changeLinkUrl(event.target.value)} />
            </label>
            <label>
              {titleRequired ? "Title (required)" : "Title"}
              <input ref={titleInputRef} name="title" type="text" required={titleRequired}
                maxLength={MAX_LINK_TITLE_LENGTH} pattern={".*\\S.*"} title="Enter a title with at least one visible character."
                aria-describedby={`link-title-help link-title-status${lookupResult && !lookupResult.ok ? " link-title-error" : ""}`}
                value={linkTitle} onChange={(event) => setLinkTitle(event.target.value)} />
            </label>
            <div className={styles.addActions}>
              <button type="submit" className={styles.primaryButton}>
                {isLookingUp ? "Finding title…" : isSaving ? "Saving…" : needsTitleLookup ? "Find title" : "Save link"}
              </button>
              <button type="button" className={styles.secondaryButton} onClick={closeAddLink}>Cancel</button>
            </div>
          </fieldset>
          <p id="link-title-help" className={styles.addHelp}>
            {isXLink ? "Enter a title for this X post."
              : lookupResult === null ? "Enter a title or use Find title to look it up." : ""}
          </p>
          <p id="link-title-status" className={styles.saveMessage} role="status">
            {isLookingUp ? "Looking up the title…"
              : lookupResult?.ok ? "Review the title, then save the link." : ""}
          </p>
          {lookupResult && !lookupResult.ok && (
            <p id="link-title-error" className={styles.errorMessage} role="alert">
              {lookupResult.error} Enter a title, then save the link.
            </p>
          )}
          {!isSaving && saveResult && !saveResult.ok && (
            <p className={styles.errorMessage} role="alert">{saveResult.error}</p>
          )}
        </form>
      )}

      <nav className={styles.filters} aria-label="Filter collection by status">
        {filters.map((status) => (
          <button key={status} type="button" disabled={busy} aria-pressed={sprintOffset === null && filter === status}
            onClick={() => void navigate(() => {
              setSprintOffset(null); setBulkIds(null); setFilter(status); setSelectedId(undefined); setDetailOpen(false);
            })}>
            {statusLabels[status]}
            <span className={styles.viewCount}>
              {status === "all" ? searchItems.length : searchItems.filter((item) => item.status === status).length}
            </span>
          </button>
        ))}
      </nav>

      <div className={styles.sprintBar} aria-label="Daily backlog progress">
        <span className={styles.sprintText}>
          <strong>{clearedCount}/{DAILY_GOAL}</strong> cleared · {totalToExplore === 0
            ? "Backlog cleared"
            : `${totalToExplore} left (~${Math.ceil(totalToExplore / DAILY_GOAL)}d at ${DAILY_GOAL}/day)`}
        </span>
        <div className={styles.headerActions}>
          <button type="button" className={sprintOffset !== null ? styles.primaryButton : styles.secondaryButton}
            aria-pressed={sprintOffset !== null} disabled={busy || (totalToExplore === 0 && sprintOffset === null)}
            onClick={toggleSprint}>
            {sprintOffset !== null ? "Showing Today’s 5" : "Today’s 5"}
          </button>
          {sprintOffset !== null && totalToExplore > DAILY_GOAL && (
            <button type="button" className={styles.secondaryButton} disabled={busy}
              onClick={() => void navigate(() => { setSprintOffset((n) => (n ?? 0) + 1); setSelectedId(undefined); setDetailOpen(false); })}>
              Next 5
            </button>
          )}
        </div>
      </div>

      <div className={styles.workspace}>
        <section ref={queueRef} tabIndex={-1} className={styles.queue} aria-label="Saved links">
          <div className={styles.queueTools}>
            {sprintOffset === null ? (
              <>
                <nav className={styles.sourceFilters} aria-label="Filter collection by source">
                  {sources.map((value) => (
                    <button key={value} type="button" disabled={busy} aria-pressed={source === value}
                      onClick={() => void navigate(() => { setBulkIds(null); setSource(value); setSelectedId(undefined); setDetailOpen(false); })}>
                      {value === "all" ? "All sources" : value === "website" ? "Websites" : sourceLabels[value]}
                    </button>
                  ))}
                </nav>
                <nav className={styles.sourceFilters} aria-label="Filter by triage bucket">
                  {bucketFilters.map((bucket) => {
                    const count = bucket === "all" ? unskipped.length : unskipped.filter((i) => i.triageBucket === bucket).length;
                    return (
                      <button key={bucket} type="button" disabled={busy} aria-pressed={bucketFilter === bucket}
                        onClick={() => void navigate(() => { setBulkIds(null); setBucketFilter(bucket); setSelectedId(undefined); setDetailOpen(false); })}>
                        {bucket === "all" ? "All types" : TRIAGE_BUCKET_LABELS[bucket]} ({count})
                      </button>
                    );
                  })}
                </nav>
              </>
            ) : (
              <div className={styles.skipNotice} role="status">
                <span>Daily mix of {DAILY_GOAL}. Press <kbd>a</kbd> to archive quick ones.</span>
                <button type="button" className={styles.quietButton} disabled={busy} onClick={toggleSprint}>Show full list</button>
              </div>
            )}
            <form className={styles.searchForm} role="search" onSubmit={(event) => { event.preventDefault(); applySearch(searchText); }}>
              <label htmlFor="collection-search" className="sr-only">Search links and notes</label>
              <svg className={styles.searchIcon} width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <circle cx="6.5" cy="6.5" r="4.5" />
                <path d="m10 10 4 4" />
              </svg>
              <input ref={searchInputRef} id="collection-search" type="search" value={searchText} disabled={busy}
                onChange={(event) => setSearchText(event.target.value)} placeholder="Search links and notes" />
              <button type="submit" className={styles.searchButton} disabled={busy}>Search</button>
            </form>
            {search && (
              <div className={styles.searchResult}>
                <p role="status">
                  {visibleItems.length} {visibleItems.length === 1 ? "result" : "results"} for “{search.query}”
                </p>
                <button type="button" className={styles.quietButton} disabled={busy} onClick={() => applySearch("")}>Clear search</button>
              </div>
            )}
            {skippedIds.size > 0 && (
              <div className={styles.skipNotice} role="status">
                <span>{skippedIds.size} skipped this session</span>
                <button type="button" className={styles.quietButton} disabled={busy} onClick={startNewSession}>Start new session</button>
              </div>
            )}
            {filter === "to_explore" && sprintOffset === null && visibleItems.length > 0 && (
              <div className={styles.bulkBar}>
                {bulkIds === null ? (
                  <button type="button" className={styles.quietButton} disabled={busy}
                    onClick={() => void navigate(() => setBulkIds(new Set()))}>
                    Select to bulk-archive…
                  </button>
                ) : (
                  <>
                    <span><strong>{bulkIds.size}</strong> selected</span>
                    <button type="button" className={styles.quietButton} disabled={busy}
                      onClick={() => setBulkIds(new Set(visibleItems.map((i) => i.id)))}>
                      Select all ({visibleItems.length})
                    </button>
                    {bulkIds.size > 0 && (
                      <button type="button" className={styles.secondaryButton} disabled={busy} onClick={() => void confirmBulkArchive()}>
                        Archive {bulkIds.size}
                      </button>
                    )}
                    <button type="button" className={styles.quietButton} disabled={busy} onClick={() => setBulkIds(null)}>Done</button>
                  </>
                )}
              </div>
            )}
          </div>

          <div className={styles.queueScroll} ref={queueScrollRef}>
            {visibleItems.length > 0 ? (
              <ul className={styles.itemList}>
                {visibleItems.map((item) => {
                  const current = selectedItemId === item.id;
                  const { rating, takeaway } = drafts[item.id] ?? item;
                  const isFinished = item.status === "finished";
                  const preview = isFinished ? takeaway : item.gist;
                  return (
                    <li key={item.id} className={styles.item}>
                      <div className={styles.itemRow}>
                        {bulkIds !== null && item.status === "to_explore" && (
                          <input type="checkbox" className={styles.bulkCheck} checked={bulkIds.has(item.id)} disabled={busy}
                            aria-label={`Select ${item.title} for archiving`}
                            onChange={() => setBulkIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.id)) next.delete(item.id); else next.add(item.id);
                              return next;
                            })} />
                        )}
                        <div className={styles.itemContent}>
                          <button ref={current ? selectedItemRef : undefined} type="button" className={styles.itemTitle} disabled={busy}
                            aria-current={current ? "true" : undefined}
                            onClick={() => void navigate(() => { setSelectedId(item.id); setDetailOpen(true); setFocusRequest({ itemId: item.id }); })}>
                            {item.title}
                          </button>
                          <div className={styles.itemMeta}>
                            <span className={styles.itemSource}>{sourceDescription(item)}</span>
                            <span>{TRIAGE_BUCKET_LABELS[item.triageBucket]}</span>
                            {filter === "all" && <span>{statusLabels[item.status]}</span>}
                            {rating !== null && <span><span className="sr-only">Usefulness </span>{rating}/5</span>}
                          </div>
                        </div>
                      </div>
                      {preview?.trim() && <p className={isFinished ? styles.notePreview : styles.summaryPreview}>
                        {isFinished && <span className="sr-only">Your note. </span>}{preview}
                      </p>}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className={styles.empty}>
                <p>
                  {search ? "No matches in this view."
                    : skippedInViewCount > 0 ? "All items in this view were skipped for now."
                    : emptyViewLabels[filter]}
                </p>
                {search ? (
                  <span>{source === "all" && filter === "all" ? "Try a shorter search." : "Try another source or status."}</span>
                ) : skippedInViewCount > 0 ? (
                  <button type="button" className={styles.quietButton} disabled={busy} onClick={startNewSession}>
                    Start new session
                  </button>
                ) : null}
              </div>
            )}
          </div>
        </section>

        <section ref={detailRef} className={styles.detail} aria-hidden={selected ? undefined : true}
          aria-labelledby={selected ? "review-item-title" : undefined}>
          {selected && draft ? (
            <div className={styles.detailBody}>
              <button type="button" disabled={busy} className={styles.backButton} onClick={() => void navigate(() => {
                setDetailOpen(false); setFocusRequest({ itemId: selected.id });
              })}><span aria-hidden="true">←</span> Back to saved links</button>
              <div className={styles.detailMeta}>
                <span>{sourceDescription(selected)}</span>
                <span className={styles.itemStatus}>{TRIAGE_BUCKET_LABELS[selected.triageBucket]}</span>
                {selected.status !== "to_explore" && <span className={styles.itemStatus}>{statusLabels[selected.status]}</span>}
              </div>
              <h2 ref={detailTitleRef} tabIndex={-1} id="review-item-title" className={styles.detailTitle}>{selected.title}</h2>
              <div className={styles.originalRow}>
                <a href={selected.originalUrl} title={selected.originalUrl} target="_blank" rel="noopener noreferrer" className={styles.originalLink}>
                  {selected.isDemo ? "Open example link" : originalLinkLabels[selected.source]}
                  <span aria-hidden="true">↗</span>
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
                <span className={styles.addedDate}>
                  Added <time dateTime={selected.addedAt}>{formatAddedTimestamp(selected.addedAt)}</time>
                </span>
              </div>
              {!addOpen && saveResult?.ok && selectedItemId === saveResult.item.id && (
                <p className={styles.saveMessage} role="status">
                  {saveResult.created ? "Link saved." : "Already saved. Opened the existing link."}
                </p>
              )}
              {selected.status !== "finished" && summary}
              <section className={styles.review} aria-labelledby="review-heading">
                <h3 id="review-heading">Your review</h3>
                <fieldset className={styles.ratingField} disabled={busy}>
                  <legend>Usefulness <span>1 is low, 5 is high</span></legend>
                  <div className={styles.ratingChoices}>
                    {ratings.map((value) => (
                      <label key={value}>
                        <input type="radio" name={`rating-${selected.id}`} value={value} checked={draft.rating === value}
                          onChange={() => updateDraft({ rating: value })} aria-label={`${value} out of 5`} />
                        <span aria-hidden="true">{value}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <div className={styles.noteHeader}>
                  <label htmlFor="review-note" className={styles.noteLabel}>Your note</label>
                  {reviewState?.phase !== "error" && <p id="review-save-status" className={styles.autosaveStatus} role="status">
                    {reviewState?.phase === "saving" ? "Saving…" : reviewState?.phase === "saved" ? "Saved" : "Saves automatically"}
                  </p>}
                </div>
                <textarea ref={noteTextareaRef} id="review-note" value={draft.takeaway} disabled={busy} onChange={(event) => updateDraft({ takeaway: event.target.value })}
                  onBlur={() => { void flush(selected); }} rows={4} placeholder="What’s worth remembering?"
                  aria-describedby="review-requirements review-save-status" />
                {reviewState?.phase === "error" && (
                  <p id="review-save-status" className={styles.errorMessage} role="alert">
                    {reviewState.error}{" "}
                    <button type="button" className={styles.quietButton} disabled={busy}
                      onClick={() => void navigate(() => undefined)}>Retry save</button>
                  </p>
                )}
                <div className={styles.actions}>
                  {selected.status !== "finished" && <button type="button" className={styles.primaryButton} disabled={busy || !canFinish}
                    aria-describedby="review-requirements" onClick={() => void decide("finish")}>Finish</button>}
                  {selected.status === "to_explore" && <button type="button" className={styles.secondaryButton} disabled={busy}
                    onClick={() => void skipForNow()}>Skip for now</button>}
                  {selected.status !== "archived" && <button type="button" className={styles.secondaryButton} disabled={busy}
                    onClick={() => void decide("archive")}>Archive</button>}
                  <button type="button" className={styles.deleteButton} disabled={busy}
                    onClick={() => startTransition(async () => { await decide("delete"); })}>Delete link…</button>
                </div>
                <p id="review-requirements" className={styles.finishHint}>{finishHint}</p>
                {deleteState?.id === selected.id && (
                  <p className={deleteState.error ? styles.errorMessage : styles.saveMessage} role={deleteState.error ? "alert" : "status"}>
                    {deleteState.error ?? "Deleting…"}
                  </p>
                )}
              </section>
              {selected.status === "finished" && summary}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
