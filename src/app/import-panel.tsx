"use client";

import { useRef, useState } from "react";
import type { ImportCommitSummary, ImportPreviewSummary } from "../lib/import-items";
import { MAX_IMPORT_BYTES, type ImportMode } from "../lib/import-parser";
import { sourceLabels } from "./_lib/presentation";
import { commitImportBatch, previewImportBatch } from "./actions";
import styles from "./review.module.css";

interface ImportPanelProps {
  disabled: boolean;
  onBeforeCommit: () => Promise<boolean>;
  onCommitted: (summary: ImportCommitSummary) => void;
  onClose: () => void;
}

export default function ImportPanel({
  disabled,
  onBeforeCommit,
  onCommitted,
  onClose,
}: ImportPanelProps) {
  const [mode, setMode] = useState<ImportMode>("xarchive");
  const [fileName, setFileName] = useState<string | null>(null);
  const [xarchivePayload, setXarchivePayload] = useState("");
  const [urlsPayload, setUrlsPayload] = useState("");
  const [preview, setPreview] = useState<ImportPreviewSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "previewing" | "committing">("idle");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const busy = disabled || phase !== "idle";
  const activePayload = mode === "xarchive" ? xarchivePayload : urlsPayload;

  function switchMode(nextMode: ImportMode) {
    if (busy || nextMode === mode) return;
    setMode(nextMode);
    setPreview(null);
    setError(null);
  }

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    setPreview(null);
    setError(null);
    if (!file) {
      setFileName(null);
      setXarchivePayload("");
      return;
    }
    if (file.size > MAX_IMPORT_BYTES) {
      setFileName(file.name);
      setXarchivePayload("");
      setError("This file exceeds the 8 MB import limit.");
      return;
    }
    try {
      const content = await file.text();
      setFileName(file.name);
      setXarchivePayload(content);
    } catch {
      setFileName(null);
      setXarchivePayload("");
      setError("Could not read the selected file.");
    }
  }

  async function handlePreview(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setPreview(null);
    setPhase("previewing");
    try {
      const result = await previewImportBatch({ mode, payload: activePayload });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setPreview(result.preview);
    } catch {
      setError("Could not reach the app to preview this import. Try again.");
    } finally {
      setPhase("idle");
    }
  }

  async function handleCommit() {
    if (busy || !preview || preview.newCount === 0) return;
    setError(null);
    setPhase("committing");
    try {
      const flushed = await onBeforeCommit();
      if (!flushed) {
        setError("Your current review could not be saved. Retry it before importing.");
        return;
      }
      const result = await commitImportBatch({ mode, payload: activePayload });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setPreview(null);
      setFileName(null);
      setXarchivePayload("");
      setUrlsPayload("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      onCommitted(result.summary);
    } catch {
      setError("Could not reach the app to finish importing. No partial changes were saved.");
    } finally {
      setPhase("idle");
    }
  }

  const remainingNew = preview ? Math.max(0, preview.newCount - preview.newSample.length) : 0;

  return (
    <section
      id="import-panel"
      className={styles.importPanel}
      aria-label="Import links"
      aria-busy={phase !== "idle"}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) onClose();
      }}
    >
      <div className={styles.importHeader}>
        <div className={styles.importModes} role="tablist" aria-label="Import format">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "xarchive"}
            disabled={busy}
            onClick={() => switchMode("xarchive")}
          >
            X export (JSON)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "urls"}
            disabled={busy}
            onClick={() => switchMode("urls")}
          >
            Bulk URLs
          </button>
        </div>
        <button type="button" className={styles.quietButton} disabled={busy} onClick={onClose}>
          Close
        </button>
      </div>

      <form onSubmit={(event) => void handlePreview(event)}>
        <fieldset className={styles.importFieldset} disabled={busy}>
          {mode === "xarchive" ? (
            <label className={styles.importLabel}>
              xarchive schema 2 JSON file
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className={styles.fileInput}
                onChange={(event) => void handleFileChange(event)}
              />
              {fileName && (
                <span className={styles.importMeta}>Selected: {fileName}</span>
              )}
            </label>
          ) : (
            <label className={styles.importLabel}>
              Links (one per line)
              <textarea
                rows={5}
                value={urlsPayload}
                onChange={(event) => {
                  setUrlsPayload(event.target.value);
                  setPreview(null);
                  setError(null);
                }}
                placeholder={"https://example.com/article\n[Readable title](https://youtu.be/dQw4w9WgXcQ)\nhttps://x.com/handle/status/1234567890 | Optional title"}
              />
            </label>
          )}

          <p className={styles.addHelp}>
            {mode === "xarchive"
              ? "Supports enriched or raw xarchive schema 2 exports. Existing links, ratings, and notes are never overwritten."
              : "Supports plain URLs, [Title](url), or url | Title. Lines starting with # are ignored. Existing items are left unchanged."}
          </p>

          <div className={styles.addActions}>
            <button type="submit" className={preview && preview.newCount > 0 ? styles.secondaryButton : styles.primaryButton} disabled={busy || !activePayload.trim()}>
              {phase === "previewing" ? "Checking…" : "Preview import"}
            </button>
            {preview && preview.newCount > 0 && (
              <button
                type="button"
                className={styles.primaryButton}
                disabled={busy}
                onClick={() => void handleCommit()}
              >
                {phase === "committing"
                  ? "Importing…"
                  : `Import ${preview.newCount} new ${preview.newCount === 1 ? "link" : "links"}`}
              </button>
            )}
            <button type="button" className={styles.secondaryButton} disabled={busy} onClick={onClose}>
              Cancel
            </button>
          </div>
        </fieldset>
      </form>

      {error && (
        <p className={styles.errorMessage} role="alert">
          {error}
        </p>
      )}

      {preview && (
        <div className={styles.importPreview} role="status">
          <p className={styles.importStats}>
            <strong>{preview.newCount}</strong> new
            {" · "}
            <strong>{preview.existingCount}</strong> already saved
            {preview.duplicateInInputCount > 0 && (
              <>
                {" · "}
                <strong>{preview.duplicateInInputCount}</strong> duplicate in input
              </>
            )}
            {preview.invalidCount > 0 && (
              <>
                {" · "}
                <strong className={styles.errorText}>{preview.invalidCount}</strong> invalid
              </>
            )}
          </p>

          {preview.newCount === 0 && preview.existingCount > 0 && (
            <p className={styles.saveMessage}>
              Every valid link in this batch is already in followthrough. Nothing new to import.
            </p>
          )}

          {preview.newSample.length > 0 && (
            <div className={styles.importListBlock}>
              <h4>Ready to import into To explore</h4>
              <ul className={styles.importList}>
                {preview.newSample.map((item, idx) => (
                  <li key={`${item.originalUrl}-${idx}`}>
                    <span className={styles.importSourceTag}>{sourceLabels[item.source]}</span>
                    <span className={styles.importItemTitle}>{item.title}</span>
                  </li>
                ))}
              </ul>
              {remainingNew > 0 && (
                <p className={styles.importMeta}>…and {remainingNew} more new {remainingNew === 1 ? "link" : "links"}.</p>
              )}
            </div>
          )}

          {preview.existingSample.length > 0 && (
            <details className={styles.importDetails}>
              <summary>
                Already saved ({preview.existingCount}) — will be left unchanged
              </summary>
              <ul className={styles.importList}>
                {preview.existingSample.map((item, idx) => (
                  <li key={`${item.originalUrl}-${idx}`}>
                    <span className={styles.importSourceTag}>{sourceLabels[item.source]}</span>
                    <span className={styles.importItemTitle}>{item.title}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {preview.invalidRows.length > 0 && (
            <div className={styles.importInvalidBlock} role="alert">
              <h4>Skipped invalid entries ({preview.invalidCount})</h4>
              <ul className={styles.importErrorList}>
                {preview.invalidRows.map((row, idx) => (
                  <li key={`${row.location}-${idx}`}>
                    <strong>{row.location}:</strong> {row.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
