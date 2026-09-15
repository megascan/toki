import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { useSaveListEntry, useSearchAnime } from "@/lib/anilist/hooks";
import type { Media, MediaListStatus } from "@/lib/anilist/types";

const ADD_STATUSES: MediaListStatus[] = ["PLANNING", "CURRENT", "COMPLETED"];

export function SearchPage() {
  const [q, setQ] = useState("");
  const search = useSearchAnime(q);
  const save = useSaveListEntry();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function add(media: Media, status: MediaListStatus) {
    setMessage(null);
    setError(null);
    try {
      await save.mutateAsync({ mediaId: media.id, status });
      setMessage(`Added “${mediaDisplayTitle(media)}” as ${status.toLowerCase()}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
    <div className="mx-auto max-w-4xl space-y-6 px-6 py-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Search</h1>
        <p className="mt-1 text-sm text-text-secondary">
          Find anime on AniList and add it to your list. Saves go to AniList immediately.
        </p>
      </header>

      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search titles…"
        className="w-full rounded-md border border-border bg-surface px-3 py-2.5 text-sm text-text placeholder:text-text-muted"
        autoFocus
      />

      {message ? (
        <p className="rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success">
          {message}
        </p>
      ) : null}
      {error ? (
        <p
          className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      {search.isFetching ? <p className="text-sm text-text-muted">Searching…</p> : null}

      <ul className="space-y-3">
        {(search.data ?? []).map((media) => {
          const cover = media.coverImage.large ?? media.coverImage.medium;
          return (
            <li key={media.id} className="flex gap-3 rounded-lg border border-border bg-surface p-3">
              <Link to="/media/$id" params={{ id: String(media.id) }} className="shrink-0">
                {cover ? (
                  <img src={cover} alt="" className="h-24 w-16 rounded-md object-cover" />
                ) : (
                  <div className="h-24 w-16 rounded-md bg-surface-active" />
                )}
              </Link>
              <div className="min-w-0 flex-1">
                <Link
                  to="/media/$id"
                  params={{ id: String(media.id) }}
                  className="text-sm font-semibold hover:text-accent"
                >
                  {mediaDisplayTitle(media)}
                </Link>
                <div className="mt-1 text-xs text-text-muted">
                  {[media.format, media.seasonYear, media.episodes ? `${media.episodes} eps` : null]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {ADD_STATUSES.map((status) => (
                    <button
                      key={status}
                      type="button"
                      disabled={save.isPending}
                      onClick={() => void add(media, status)}
                      className="rounded-md border border-border px-2.5 py-1 text-xs font-medium text-text-secondary hover:bg-surface-hover disabled:opacity-50"
                    >
                      +{" "}
                      {status === "PLANNING"
                        ? "Plan"
                        : status === "CURRENT"
                          ? "Watching"
                          : "Completed"}
                    </button>
                  ))}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
    </div>
  );
}
