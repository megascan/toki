/**
 * Setup step: offer the on-device taste model (lib/discover/embedder.ts).
 * The download keeps running in the background, so people can continue
 * through setup while it finishes.
 */
import { ArrowRight, CheckCircle2, Cpu, Download, Lock } from "lucide-react";
import {
  DownloadProgress,
  mb,
  useEmbedderStatus,
} from "@/components/TasteModel";
import {
  cancelEmbedderInstall,
  startEmbedderInstall,
  useEmbedderInstall,
} from "@/lib/discover/embedder";
import { GhostButton, InlineError, PrimaryButton, StepFrame } from "./ui";

export function TasteModelStep({ onNext }: { onNext: () => void }) {
  const install = useEmbedderInstall();
  const [status] = useEmbedderStatus();

  const continueButton = (
    <PrimaryButton onClick={onNext} autoFocus>
      Continue
      <ArrowRight className="size-4" aria-hidden />
    </PrimaryButton>
  );

  if (status && !status.supported) {
    return (
      <StepFrame
        eyebrow="Smarter picks"
        title="Not on this computer yet"
        lead="The on-device taste model needs a 64-bit Windows, Linux or Apple Silicon Mac. For you still works — it matches on tags."
        footer={continueButton}
      />
    );
  }

  if (status?.installed || install.phase === "done") {
    return (
      <StepFrame
        eyebrow={
          <span className="flex items-center gap-1.5 text-success">
            <CheckCircle2 className="size-3.5" aria-hidden />
            Ready
          </span>
        }
        title="Taste model installed"
        lead="Your first scan reads the synopses of everything on your list — it takes a minute, then only new shows."
        footer={continueButton}
      />
    );
  }

  const downloading = install.phase === "downloading";
  const size = status ? mb(status.downloadBytes) : "about 350 MB";

  return (
    <StepFrame
      eyebrow="Smarter picks"
      title="Let Toki read what shows are about"
      lead="Besides matching tags, For you can compare the synopses of new shows with the ones you loved — and tell you which one a pick is like."
      footer={
        downloading ? (
          <>
            {continueButton}
            <GhostButton onClick={() => void cancelEmbedderInstall()}>
              Cancel download
            </GhostButton>
          </>
        ) : (
          <>
            <PrimaryButton
              onClick={() => void startEmbedderInstall()}
              autoFocus
            >
              <Download className="size-4" aria-hidden />
              {install.phase === "error" ? "Try again" : `Download (${size})`}
            </PrimaryButton>
            <GhostButton onClick={onNext}>Skip for now</GhostButton>
          </>
        )
      }
    >
      {downloading ? (
        <div className="space-y-2">
          <DownloadProgress progress={install.progress} />
          <p className="text-xs text-text-muted">
            You can keep going — it finishes in the background.
          </p>
        </div>
      ) : (
        <ul className="space-y-2 text-sm text-text-secondary">
          <li className="flex gap-2.5">
            <Lock className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
            Runs on this computer. Your list never leaves it.
          </li>
          <li className="flex gap-2.5">
            <Cpu className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
            One-time {size} download (Google's open EmbeddingGemma model).
            Remove it anytime in Settings.
          </li>
        </ul>
      )}
      {install.phase === "error" && install.error ? (
        <InlineError>{install.error}</InlineError>
      ) : null}
    </StepFrame>
  );
}
