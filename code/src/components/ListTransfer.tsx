/**
 * Settings → Account, "Your list": export, import, and (local profiles) move
 * to AniList. Plus the upload progress those share with onboarding's
 * move-to-AniList step. The formats and the upload job are lib/list-transfer.ts.
 */
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Download, FolderOpen, Loader2, Upload } from "lucide-react";
import { ScrollRegion } from "@/components/ScrollRegion";
import { AccessibleProgressBar } from "@/components/a11y";
import { SettingsGroup, SettingsRow, Switch } from "@/components/settings";
import { announce } from "@/lib/announcer";
import { useAllEntries } from "@/lib/anilist/hooks";
import type { MediaListEntry } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { loadDiscover, updateDiscover } from "@/lib/discover/store";
import { getLocalEntries, mergeLocalEntries } from "@/lib/local-list";
import {
  buildBackup,
  buildMalXml,
  cancelUpload,
  exportFileName,
  parseImportFile,
  resetUpload,
  revealFile,
  saveExportFile,
  startUpload,
  useUploadState,
  type ParsedImport,
  type UploadState,
} from "@/lib/list-transfer";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { copyProfileLocal } from "@/lib/profiles";
import { inTauri } from "@/lib/secrets";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function useRefreshLists() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["anilist", "lists"] });
    void queryClient.invalidateQueries({ queryKey: ["anilist", "entry"] });
  };
}

// ─── Settings section ───────────────────────────────────────────────────────

export function ListDataSettings() {
  const { viewer, isLocal, activeProfile } = useAuth();
  const navigate = useNavigate();
  const lists = useAllEntries();
  const [saved, setSaved] = useState<{ path: string | null; note: string } | null>(null);
  const [exporting, setExporting] = useState<"json" | "xml" | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  if (!activeProfile || !viewer) return null;
  const scoreFormat = viewer.mediaListOptions?.scoreFormat;

  async function onExport(kind: "json" | "xml") {
    setExporting(kind);
    setExportError(null);
    setSaved(null);
    try {
      // A local list is read straight from disk; an AniList one from the synced list.
      const entries: MediaListEntry[] = isLocal ? await getLocalEntries(activeProfile!.id) : lists.all;
      if (!entries.length) throw new Error("Your list is empty — nothing to export yet.");
      const name = activeProfile!.name;
      if (kind === "json") {
        const backup = buildBackup({ name, kind: isLocal ? "local" : "anilist", entries, scoreFormat, prefs: getPrefs() });
        const path = await saveExportFile(exportFileName(name, "json"), JSON.stringify(backup, null, 2), "application/json");
        setSaved({ path, note: `Backed up ${plural(entries.length, "anime")}.` });
      } else {
        const { xml, included, skipped } = buildMalXml(entries, scoreFormat);
        if (!included) throw new Error("None of these shows are on MyAnimeList, so there's nothing to put in a MAL export.");
        const path = await saveExportFile(exportFileName(name, "xml"), xml, "application/xml");
        setSaved({
          path,
          note: `Exported ${plural(included, "anime")}${skipped ? ` · ${skipped} not on MyAnimeList, so left out (they're in the Toki backup)` : ""}.`,
        });
      }
    } catch (e) {
      setExportError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(null);
    }
  }

  const exportButton = (kind: "json" | "xml") => (
    <button
      type="button"
      onClick={() => void onExport(kind)}
      disabled={exporting !== null || (!isLocal && !lists.data)}
      className="toki-btn inline-flex h-8 items-center gap-1.5 text-xs"
    >
      {exporting === kind ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Download className="size-3.5" aria-hidden />}
      Export
    </button>
  );

  return (
    <>
      <SettingsGroup
        title="Your list"
        description={
          isLocal
            ? "Everything stays on this computer. Take a copy with you anytime."
            : "Take a copy of your AniList list, or bring one in from elsewhere."
        }
      >
        <SettingsRow
          label="Toki backup"
          hint="Everything — list, scores, notes, dates and preferences — as a .json file. Restores into any Toki profile."
        >
          {exportButton("json")}
        </SettingsRow>
        <SettingsRow
          label="For other trackers"
          hint="MyAnimeList format (.xml). AniList, MyAnimeList, Kitsu and most trackers can import it."
        >
          {exportButton("xml")}
        </SettingsRow>
        {saved || exportError ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
            {exportError ? (
              <p className="text-sm text-error" role="alert">
                {exportError}
              </p>
            ) : saved ? (
              <>
                <p className="min-w-0 flex-1 text-sm text-success" role="status">
                  {saved.note}{" "}
                  {saved.path ? (
                    <span className="break-all text-text-muted">Saved to {saved.path}</span>
                  ) : (
                    <span className="text-text-muted">Check your downloads.</span>
                  )}
                </p>
                {saved.path && inTauri() ? (
                  <button
                    type="button"
                    onClick={() => void revealFile(saved.path!).catch(() => undefined)}
                    className="toki-btn inline-flex h-8 items-center gap-1.5 text-xs"
                  >
                    <FolderOpen className="size-3.5" aria-hidden />
                    Show in folder
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
        <ImportRow />
      </SettingsGroup>

      {isLocal ? (
        <SettingsGroup
          title="Move to AniList"
          description="Want sync after all? Your list uploads to an AniList account, and from then on lives there."
        >
          <SettingsRow
            label="Move this profile to AniList"
            hint="Sign in, upload, done. Shows already on that AniList list are kept unless you choose to replace them."
          >
            <button
              type="button"
              onClick={() => void navigate({ to: "/profiles/add", search: { upgrade: activeProfile.id } })}
              className="toki-btn inline-flex h-8 items-center gap-1.5 text-xs"
            >
              <Upload className="size-3.5" aria-hidden />
              Move to AniList
            </button>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
    </>
  );
}

/** Pick a file → summary → import (merge locally, or upload to AniList). */
function ImportRow() {
  const { token, viewer, isLocal, activeProfile } = useAuth();
  const refresh = useRefreshLists();
  const upload = useUploadState();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [parsed, setParsed] = useState<ParsedImport | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const [withPrefs, setWithPrefs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setReading(true);
    setError(null);
    setResult(null);
    setParsed(null);
    resetUpload();
    try {
      const p = await parseImportFile(file);
      if (!p.entries.length) throw new Error("Nothing in that file matched a show Toki knows.");
      setParsed(p);
      setReplace(false);
      setWithPrefs(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setReading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function onImport() {
    if (!parsed || !activeProfile || !viewer) return;
    setBusy(true);
    setError(null);
    try {
      if (withPrefs && parsed.prefs) setPrefs(parsed.prefs);
      if (isLocal) {
        const r = await mergeLocalEntries(activeProfile.id, parsed.entries, { replace });
        setResult(
          [
            `Added ${plural(r.added, "anime")}`,
            r.updated ? `updated ${r.updated}` : null,
            r.skipped ? `kept ${r.skipped} you already had` : null,
          ]
            .filter(Boolean)
            .join(", ") + ".",
        );
        setParsed(null);
        refresh();
      } else if (token) {
        setParsed(null);
        await startUpload({ token, userId: viewer.id, entries: parsed.entries, replace });
        refresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const uploading = upload.status !== "idle";

  return (
    <>
      <SettingsRow
        label="Import a list"
        hint={
          isLocal
            ? "A Toki backup, or a MyAnimeList export (.xml or .xml.gz) from MAL, AniList or another tracker."
            : "A Toki backup or MyAnimeList export. It uploads to your AniList list."
        }
      >
        <input
          ref={fileRef}
          type="file"
          accept=".json,.xml,.gz,application/json,application/xml,text/xml,application/gzip"
          className="hidden"
          onChange={(e) => void onFile(e.target.files?.[0])}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={reading || busy || upload.status === "running"}
          className="toki-btn inline-flex h-8 items-center gap-1.5 text-xs"
        >
          {reading ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Upload className="size-3.5" aria-hidden />}
          {reading ? "Reading…" : "Choose file…"}
        </button>
      </SettingsRow>

      {parsed ? (
        <div className="toki-step-in space-y-3 px-4 py-4">
          <p className="text-sm text-text">
            {parsed.source === "toki" ? "Toki backup" : "MyAnimeList export"}
            {parsed.profileName ? ` from ${parsed.profileName}` : ""}: {plural(parsed.entries.length, "anime")}
            {parsed.unmatched ? (
              <span className="text-text-muted"> · {parsed.unmatched} couldn't be matched to a show and will be skipped</span>
            ) : null}
          </p>
          <OptionRow
            id="import-replace"
            label="Replace shows already on my list"
            hint="Off: your current entries win, and only new shows are added."
            checked={replace}
            onChange={setReplace}
          />
          {parsed.prefs ? (
            <OptionRow
              id="import-prefs"
              label="Also restore watching preferences"
              hint="Formats, audio and title language from the backup."
              checked={withPrefs}
              onChange={setWithPrefs}
            />
          ) : null}
          {!isLocal ? (
            <p className="text-xs text-text-muted">
              Uploads one show at a time to stay within AniList's limits — a big list can take a few minutes. You can keep using Toki meanwhile.
            </p>
          ) : null}
          <div className="flex gap-2">
            <button type="button" onClick={() => void onImport()} disabled={busy} className="toki-btn-primary h-8 text-xs">
              {isLocal ? "Import" : "Upload to AniList"}
            </button>
            <button type="button" onClick={() => setParsed(null)} disabled={busy} className="toki-btn h-8 text-xs">
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {uploading && !isLocal ? (
        <div className="px-4 py-4">
          <UploadProgress state={upload} onDismiss={resetUpload} />
        </div>
      ) : null}

      {result || error ? (
        <p className={cn("px-4 py-3 text-sm", error ? "text-error" : "text-success")} role={error ? "alert" : "status"}>
          {error ?? result}
        </p>
      ) : null}
    </>
  );
}

function OptionRow({
  id,
  label,
  hint,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <label htmlFor={id} className="min-w-0">
        <span className="block text-[13px] font-medium text-text">{label}</span>
        {hint ? <span className="block text-xs text-text-muted">{hint}</span> : null}
      </label>
      <Switch id={id} label={label} checked={checked} onChange={onChange} />
    </div>
  );
}

// ─── Upload progress ────────────────────────────────────────────────────────

export function UploadProgress({ state, onDismiss }: { state: UploadState; onDismiss?: () => void }) {
  const pct = state.total ? Math.round((state.done / state.total) * 100) : 0;
  const running = state.status === "running";
  const lastAnnounced = useRef<{ status: UploadState["status"]; step: number }>({
    status: "idle",
    step: -1,
  });

  // Throttle polite milestone announcements (start, 25% steps, finished, stopped, failed).
  useEffect(() => {
    const prev = lastAnnounced.current;
    if (state.status === "running") {
      if (prev.status !== "running") {
        announce(`Uploading ${plural(state.total, "show")} to AniList.`, "polite");
        lastAnnounced.current = { status: "running", step: 0 };
        return;
      }
      const step = Math.floor(pct / 25) * 25;
      if (step >= 25 && step < 100 && step > prev.step) {
        announce(`Upload progress: ${step}%, ${state.done} of ${state.total} shows.`, "polite");
        lastAnnounced.current = { status: "running", step };
      }
      return;
    }
    if (state.status !== prev.status) {
      if (state.status === "done") {
        announce(
          state.failed.length
            ? `Upload finished with ${plural(state.failed.length, "show")} failed.`
            : "Upload finished.",
          "polite",
        );
      } else if (state.status === "cancelled") {
        announce("Upload stopped.", "polite");
      } else if (state.status === "error") {
        announce(state.error ? `Upload failed: ${state.error}` : "Upload failed.", "polite");
      }
      lastAnnounced.current = { status: state.status, step: -1 };
    }
  }, [state.status, state.done, state.total, state.failed.length, state.error, pct]);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="flex items-center gap-2 text-text">
          {running ? <Loader2 className="size-4 animate-spin text-accent" aria-hidden /> : null}
          {state.status === "done" && !state.failed.length ? <Check className="size-4 text-success" aria-hidden /> : null}
          {running
            ? `Uploading to AniList… ${state.done} of ${state.total}`
            : state.status === "done"
              ? "Upload finished"
              : state.status === "cancelled"
                ? "Upload stopped"
                : state.status === "error"
                  ? "Upload failed"
                  : null}
        </span>
        <span className="font-mono text-xs text-text-muted">{pct}%</span>
      </div>
      <AccessibleProgressBar
        label="Upload progress"
        value={pct}
        valueText={`${state.done} of ${state.total} shows (${pct}%)`}
      />
      <p className="text-xs text-text-muted">
        {[
          `${plural(state.added, "added", "added")}`,
          state.updated ? `${state.updated} replaced` : null,
          state.skipped ? `${state.skipped} already on AniList` : null,
          state.failed.length ? `${state.failed.length} failed` : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {state.error ? (
        <p className="text-sm text-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.failed.length ? (
        <details className="rounded-md border border-border bg-bg px-3 py-2 text-xs">
          <summary className="cursor-pointer text-text-secondary">Couldn't upload {plural(state.failed.length, "show")}</summary>
          <ScrollRegion aria-label="Failed uploads" className="mt-2 max-h-40 overflow-y-auto rounded">
            <ul className="space-y-1">
              {state.failed.map((f, i) => (
                <li key={i} className="text-text-muted">
                  <span className="text-text">{f.title}</span> — {f.error}
                </li>
              ))}
            </ul>
          </ScrollRegion>
        </details>
      ) : null}
      {running ? (
        <button type="button" onClick={cancelUpload} className="toki-btn h-8 text-xs">
          Stop
        </button>
      ) : onDismiss ? (
        <button type="button" onClick={onDismiss} className="toki-btn h-8 text-xs">
          Dismiss
        </button>
      ) : null}
    </div>
  );
}

// ─── Moving a local profile to AniList (onboarding's "upload" step) ─────────

/**
 * Upload local profile `fromId` to the AniList account that just signed in,
 * then hand over its preferences and picks, and (by default) remove it.
 */
export function MoveToAniListPanel({ fromId, onDone }: { fromId: number; onDone: () => void }) {
  const { token, viewer, removeProfile, profiles } = useAuth();
  const refresh = useRefreshLists();
  const upload = useUploadState();
  const [entries, setEntries] = useState<MediaListEntry[] | null>(null);
  const [replace, setReplace] = useState(false);
  const [removeLocal, setRemoveLocal] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const source = profiles.find((p) => p.id === fromId);

  useEffect(() => {
    resetUpload();
    void getLocalEntries(fromId).then(setEntries, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [fromId]);

  async function finish(remove: boolean) {
    if (!viewer) return;
    setFinishing(true);
    try {
      copyProfileLocal(fromId, viewer.id);
      const [from, to] = await Promise.all([loadDiscover(fromId), loadDiscover(viewer.id)]);
      if (!to.lastScan && !to.picks.length && (from.lastScan || from.picks.length)) await updateDiscover(viewer.id, () => from);
      if (remove) await removeProfile(fromId);
      resetUpload();
      refresh();
      toast(remove ? `${source?.name ?? "Your list"} moved to AniList.` : "List uploaded to AniList.");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setFinishing(false);
    }
  }

  async function start() {
    if (!token || !viewer || !entries) return;
    setError(null);
    const result = await startUpload({ token, userId: viewer.id, entries, replace });
    // Only clean up automatically when every show made it.
    if (result.status === "done" && !result.failed.length) await finish(removeLocal);
  }

  if (!viewer || !token) return null;
  if (!source) {
    return <p className="text-sm text-text-secondary">That local profile isn't on this computer anymore.</p>;
  }
  if (!entries) {
    return error ? (
      <p className="text-sm text-error" role="alert">
        {error}
      </p>
    ) : (
      <p className="flex items-center gap-2 text-sm text-text-muted" role="status">
        <Loader2 className="size-4 animate-spin" aria-hidden /> Reading {source.name}'s list…
      </p>
    );
  }

  const started = upload.status !== "idle";
  const partial = upload.status !== "running" && started && !(upload.status === "done" && !upload.failed.length);

  return (
    <div className="space-y-4">
      {!started ? (
        <>
          <div className="rounded-lg border border-border bg-surface p-4 text-sm text-text-secondary">
            <span className="font-medium text-text">{plural(entries.length, "anime")}</span> from {source.name} will be added to{" "}
            <span className="font-medium text-text">{viewer.name}</span>'s AniList list.
          </div>
          <div className="space-y-3 rounded-lg border border-border bg-surface p-4">
            <OptionRow
              id="move-replace"
              label="Replace shows already on AniList"
              hint="Off: AniList keeps its entry where both have the show."
              checked={replace}
              onChange={setReplace}
            />
            <OptionRow
              id="move-remove"
              label={`Remove ${source.name} from this computer afterwards`}
              hint="Its preferences and picks carry over to the AniList profile."
              checked={removeLocal}
              onChange={setRemoveLocal}
            />
          </div>
          <p className="text-xs text-text-muted">
            AniList limits how fast apps can save, so this goes one show at a time — about a minute per 30–90 shows.
          </p>
        </>
      ) : (
        <div className="rounded-lg border border-border bg-surface p-4">
          <UploadProgress state={upload} />
        </div>
      )}

      {error ? (
        <p className="text-sm text-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {!started ? (
          <button type="button" onClick={() => void start()} disabled={!entries.length} className="toki-btn-primary h-10 px-5 text-sm">
            Upload {plural(entries.length, "show")}
          </button>
        ) : null}
        {!started && !entries.length ? (
          <button type="button" onClick={() => void finish(removeLocal)} disabled={finishing} className="toki-btn h-10 px-4 text-sm">
            Nothing to upload — continue
          </button>
        ) : null}
        {partial ? (
          <>
            <button type="button" onClick={() => void start()} className="toki-btn-primary h-10 px-5 text-sm">
              Try again
            </button>
            {/* Something didn't make it: keep the local profile so nothing is lost. */}
            <button type="button" onClick={() => void finish(false)} disabled={finishing} className="toki-btn h-10 px-4 text-sm">
              Continue and keep {source.name}
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
