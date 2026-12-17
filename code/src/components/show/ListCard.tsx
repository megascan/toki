/**
 * "Your list" on a show page: status, progress, score and notes. Edits save as
 * you make them (blur / Enter for text), no separate Save buttons. The score
 * control follows the user's AniList scoring system.
 */
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  Bookmark,
  CheckCircle2,
  Frown,
  Meh,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Smile,
  Star,
  Trash2,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { ProgressBar } from "@/components/anime";
import { FieldGroup, FormError, FormField } from "@/components/FormField";
import type { MediaListEntry, MediaListStatus, ScoreFormat } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { cn, statusLabel } from "@/lib/utils";

const STATUSES: { status: MediaListStatus; icon: LucideIcon }[] = [
  { status: "CURRENT", icon: Play },
  { status: "PLANNING", icon: Bookmark },
  { status: "COMPLETED", icon: CheckCircle2 },
  { status: "PAUSED", icon: Pause },
  { status: "DROPPED", icon: XCircle },
  { status: "REPEATING", icon: RotateCcw },
];

export function ListCard({
  entry,
  totalEps,
  scoreFormat,
  busy,
  onStatus,
  onProgress,
  onScore,
  onNotes,
  onRemove,
}: {
  entry?: MediaListEntry | null;
  totalEps: number | null;
  scoreFormat?: ScoreFormat | null;
  busy: boolean;
  onStatus: (s: MediaListStatus) => void;
  onProgress: (n: number) => void;
  onScore: (n: number) => void;
  onNotes: (text: string) => void;
  onRemove: () => void;
}) {
  const watched = entry?.progress ?? 0;
  const { isLocal } = useAuth();
  return (
    <section className="rounded-xl border border-border bg-surface" aria-labelledby="your-list-title">
      <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3.5">
        <h2 id="your-list-title" className="toki-section-title">
          {entry ? "Your list" : "Add to your list"}
        </h2>
      </div>

      <div className="grid grid-cols-2 gap-1.5 px-3">
        {STATUSES.map(({ status, icon: Icon }) => {
          const active = entry?.status === status;
          return (
            <button
              key={status}
              type="button"
              disabled={busy}
              onClick={() => onStatus(status)}
              aria-pressed={active}
              className={cn(
                "flex h-9 items-center gap-2 rounded-md px-2.5 text-[13px] font-medium transition-colors disabled:opacity-60 pointer-coarse:h-11",
                active ? "bg-accent/12 text-accent ring-1 ring-accent/40" : "text-text-secondary hover:bg-surface-hover hover:text-text",
              )}
            >
              <Icon className={cn("size-4 shrink-0", active ? "text-accent" : "text-text-muted")} aria-hidden />
              <span className="truncate">{statusLabel(status)}</span>
            </button>
          );
        })}
      </div>

      {entry ? (
        <div className="mt-3 space-y-4 border-t border-border px-4 py-4">
          <FieldGroup label="Progress" labelClassName="mb-1.5 text-xs font-medium normal-case tracking-normal text-text-secondary">
            <div className="flex items-center gap-3">
              <div className="flex h-9 items-center overflow-hidden rounded-md bg-bg ring-1 ring-border pointer-coarse:h-11">
                <StepButton label="One episode fewer" disabled={busy || watched <= 0} onClick={() => onProgress(watched - 1)}>
                  <Minus className="size-3.5" aria-hidden />
                </StepButton>
                <span className="min-w-16 px-1 text-center text-sm font-semibold tabular-nums text-text" aria-live="polite">
                  {watched}
                  <span className="font-normal text-text-muted"> / {totalEps ?? "?"}</span>
                </span>
                <StepButton
                  label="One episode more"
                  disabled={busy || (totalEps != null && watched >= totalEps)}
                  onClick={() => onProgress(watched + 1)}
                >
                  <Plus className="size-3.5" aria-hidden />
                </StepButton>
              </div>
              {totalEps ? <ProgressBar ratio={watched / totalEps} label="Progress" className="flex-1" /> : null}
            </div>
          </FieldGroup>

          <FieldGroup label="Your score" labelClassName="mb-1.5 text-xs font-medium normal-case tracking-normal text-text-secondary">
            <ScoreInput value={entry.score} format={scoreFormat} disabled={busy} onChange={onScore} />
          </FieldGroup>

          <FormField
            label="Notes"
            hint="private"
            className="space-y-1.5"
            headerClassName="flex items-baseline justify-between"
            labelClassName="text-xs font-medium normal-case tracking-normal text-text-secondary"
          >
            {(field) => (
              <NotesInput
                id={field.id}
                describedBy={field["aria-describedby"]}
                value={entry.notes ?? ""}
                disabled={busy}
                onSave={onNotes}
              />
            )}
          </FormField>

          <button
            type="button"
            disabled={busy}
            onClick={onRemove}
            className="toki-hit inline-flex items-center gap-1.5 text-[13px] font-medium text-text-muted transition-colors hover:text-error disabled:opacity-60"
          >
            <Trash2 className="size-3.5" aria-hidden />
            Remove from list
          </button>
        </div>
      ) : (
        <p className="px-4 pb-4 pt-3 text-[13px] text-text-muted">Pick a status to start tracking it — it saves {isLocal ? "on this computer" : "to AniList"}.</p>
      )}
    </section>
  );
}

function StepButton({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-full w-9 items-center justify-center text-text-secondary transition-colors hover:bg-surface-hover hover:text-text disabled:opacity-40 pointer-coarse:w-11"
    >
      {children}
    </button>
  );
}

// ─── Score (follows the AniList scoring system) ─────────────────────────────

const SMILEYS: { value: number; label: string; icon: LucideIcon }[] = [
  { value: 1, label: "Disliked", icon: Frown },
  { value: 2, label: "It was okay", icon: Meh },
  { value: 3, label: "Loved it", icon: Smile },
];

function ScoreInput({
  value,
  format,
  disabled,
  onChange,
}: {
  value: number;
  format?: ScoreFormat | null;
  disabled: boolean;
  onChange: (n: number) => void;
}) {
  // Picking the current value again clears the score.
  const pick = (n: number) => onChange(n === value ? 0 : n);

  if (format === "POINT_3") {
    return (
      <div className="flex gap-1.5" role="radiogroup" aria-label="Your score">
        {SMILEYS.map(({ value: v, label, icon: Icon }) => (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={value === v}
            disabled={disabled}
            onClick={() => pick(v)}
            title={label}
            className={cn(
              "flex h-9 flex-1 items-center justify-center gap-1.5 rounded-md text-xs font-medium ring-1 transition-colors pointer-coarse:h-11",
              value === v ? "bg-accent/12 text-accent ring-accent/40" : "text-text-secondary ring-border hover:bg-surface-hover",
            )}
          >
            <Icon className="size-4" aria-hidden />
            {label}
          </button>
        ))}
      </div>
    );
  }

  if (format === "POINT_5" || format === "POINT_10") {
    const max = format === "POINT_5" ? 5 : 10;
    return (
      <div className="flex items-center gap-3">
        <div className="flex flex-1 gap-1" role="radiogroup" aria-label={`Your score out of ${max}`}>
          {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={value === n}
              aria-label={`${n} out of ${max}`}
              disabled={disabled}
              onClick={() => pick(n)}
              className={cn(
                "flex h-8 flex-1 items-center justify-center rounded transition-colors pointer-coarse:h-10",
                format === "POINT_5" ? "" : n <= value ? "bg-accent" : "bg-bg ring-1 ring-border hover:bg-surface-hover",
              )}
            >
              {format === "POINT_5" ? (
                <Star className={cn("size-5", n <= value ? "fill-accent text-accent" : "text-text-muted")} aria-hidden />
              ) : null}
            </button>
          ))}
        </div>
        <span className="w-12 text-right text-sm font-semibold tabular-nums text-text">
          {value > 0 ? value : "—"}
          <span className="font-normal text-text-muted">/{max}</span>
        </span>
      </div>
    );
  }

  // POINT_100, POINT_10_DECIMAL (and unknown → the old 0–100 field).
  const max = format === "POINT_10_DECIMAL" ? 10 : 100;
  return <NumberScore value={value} max={max} step={max === 10 ? 0.1 : 1} disabled={disabled} onChange={onChange} />;
}

function NumberScore({
  value,
  max,
  step,
  disabled,
  onChange,
}: {
  value: number;
  max: number;
  step: number;
  disabled: boolean;
  onChange: (n: number) => void;
}) {
  const [draft, setDraft] = useState(value > 0 ? String(value) : "");
  const [error, setError] = useState(false);
  const errorId = useId();
  useEffect(() => setDraft(value > 0 ? String(value) : ""), [value]);
  function commit() {
    const n = draft.trim() === "" ? 0 : Number(draft);
    if (!Number.isFinite(n) || n < 0 || n > max) {
      setError(true);
      return;
    }
    setError(false);
    if (n !== value) onChange(n);
  }
  return (
    <div className="flex items-center gap-2">
      <input
        type="number"
        inputMode="decimal"
        min={0}
        max={max}
        step={step}
        value={draft}
        disabled={disabled}
        placeholder="—"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
        aria-label={`Your score out of ${max}`}
        aria-invalid={error}
        aria-describedby={error ? errorId : undefined}
        className={cn("toki-field-sm h-9 w-20 pointer-coarse:h-11", error && "border-error")}
      />
      <span className="text-sm text-text-muted">/ {max}</span>
      {error ? <FormError id={errorId}>0–{max}, or blank to clear</FormError> : null}
    </div>
  );
}

function NotesInput({
  id,
  describedBy,
  value,
  disabled,
  onSave,
}: {
  id: string;
  describedBy?: string;
  value: string;
  disabled: boolean;
  onSave: (t: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <textarea
      id={id}
      aria-describedby={describedBy}
      value={draft}
      disabled={disabled}
      rows={3}
      placeholder="Thoughts, where you left off, who recommended it…"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onSave(draft)}
      className="toki-field min-h-[4.5rem] resize-y py-2 text-[13px]"
    />
  );
}
