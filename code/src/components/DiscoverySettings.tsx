import { useEffect, useState } from "react";
import { SettingsGroup, SettingsRow, Switch } from "@/components/settings";
import { TasteModelRow } from "@/components/TasteModel";
import { useAuth } from "@/lib/auth-context";
import { sendDiscordTest } from "@/lib/discover/discord";
import { useDiscover, useSaveDiscoverSettings } from "@/lib/discover/hooks";
import {
  DEFAULT_SETTINGS,
  type DiscoverSettings,
  getWebhookUrl,
  setWebhookUrl,
} from "@/lib/discover/store";

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, Math.round(n || lo)));

/** Settings → Discovery: scan + taste-profile knobs and optional Discord alerts. */
export function DiscoverySettings() {
  const profileId = useAuth().activeProfile?.id ?? null;
  const { data } = useDiscover();
  const saveSettings = useSaveDiscoverSettings();
  const [draft, setDraft] = useState<DiscoverSettings>(DEFAULT_SETTINGS);
  const [webhook, setWebhook] = useState("");
  const [savedWebhook, setSavedWebhook] = useState<string | null>(null);
  const [status, setStatus] = useState<{
    tone: "ok" | "error";
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data) setDraft(data.settings);
  }, [data]);

  useEffect(() => {
    void getWebhookUrl(profileId)
      .then((url) => {
        setSavedWebhook(url);
        setWebhook(url ?? "");
      })
      .catch(() => undefined);
  }, [profileId]);

  const set = <K extends keyof DiscoverSettings>(
    key: K,
    value: DiscoverSettings[K],
  ) => setDraft((d) => ({ ...d, [key]: value }));

  async function onSave() {
    setBusy(true);
    setStatus(null);
    try {
      await saveSettings({
        dailyScan: draft.dailyScan,
        includeAdult: draft.includeAdult,
        topNTags: clamp(draft.topNTags, 3, 40),
        minTagRank: clamp(draft.minTagRank, 0, 100),
        lookbackDays: clamp(draft.lookbackDays, 14, 365),
      });
      const url = webhook.trim() || null;
      if (url !== savedWebhook) {
        await setWebhookUrl(profileId, url);
        setSavedWebhook(url);
      }
      setStatus({ tone: "ok", text: "Saved. Changes apply to the next scan." });
    } catch (e) {
      setStatus({
        tone: "error",
        text: e instanceof Error ? e.message : "Couldn't save",
      });
    } finally {
      setBusy(false);
    }
  }

  async function onTest() {
    const url = webhook.trim();
    if (!url) return;
    setBusy(true);
    setStatus(null);
    try {
      await sendDiscordTest(url);
      setStatus({
        tone: "ok",
        text: "Test message sent — check your channel.",
      });
    } catch (e) {
      setStatus({
        tone: "error",
        text: e instanceof Error ? e.message : "Test failed",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-8">
      <SettingsGroup title="Scanning">
        <SettingsRow
          label="Scan daily"
          hint="When Toki is open and the last scan is over a day old."
          htmlFor="discover-daily"
        >
          <Switch
            id="discover-daily"
            label="Scan daily"
            checked={draft.dailyScan}
            onChange={(v) => set("dailyScan", v)}
          />
        </SettingsRow>
        <SettingsRow
          label="Include adult titles"
          hint="Let 18+ shows into picks and Outside your usual."
          htmlFor="discover-adult"
        >
          <Switch
            id="discover-adult"
            label="Include adult titles"
            checked={draft.includeAdult}
            onChange={(v) => set("includeAdult", v)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Taste profile"
        description="How your list is boiled down into the tags For you matches against."
      >
        <TasteModelRow />
        <NumberRow
          id="discover-top-tags"
          label="Top tags"
          hint="Tags kept in your profile (3–40)"
          min={3}
          max={40}
          value={draft.topNTags}
          onChange={(v) => set("topNTags", v)}
        />
        <NumberRow
          id="discover-min-rank"
          label="Min tag rank"
          hint="How strongly a tag must fit a show to count (0–100)"
          min={0}
          max={100}
          value={draft.minTagRank}
          onChange={(v) => set("minTagRank", v)}
        />
        <NumberRow
          id="discover-lookback"
          label="Airing lookback"
          hint="Days since an airing show started (14–365)"
          min={14}
          max={365}
          value={draft.lookbackDays}
          onChange={(v) => set("lookbackDays", v)}
        />
      </SettingsGroup>

      <SettingsGroup title="Notifications">
        <SettingsRow
          stacked
          htmlFor="discord-webhook"
          label="Discord webhook"
          hint="Optional. New picks get posted here after each scan. Stored in your system keyring; the only place Toki sends picks."
        >
          <div className="flex flex-wrap gap-2">
            <input
              id="discord-webhook"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://discord.com/api/webhooks/…"
              value={webhook}
              onChange={(e) => setWebhook(e.target.value)}
              className="toki-field h-9 min-w-0 flex-1 font-mono text-xs"
            />
            <button
              type="button"
              onClick={() => void onTest()}
              disabled={busy || !webhook.trim()}
              className="toki-btn h-9"
            >
              Send test
            </button>
          </div>
        </SettingsRow>
      </SettingsGroup>

      <div className="flex flex-wrap items-center justify-end gap-3">
        {status ? (
          <p
            className={
              status.tone === "ok"
                ? "mr-auto text-sm text-success"
                : "mr-auto text-sm text-error"
            }
            role="status"
          >
            {status.text}
          </p>
        ) : (
          <p className="mr-auto text-xs text-text-muted">
            Changes apply to the next scan.
          </p>
        )}
        <button
          type="button"
          onClick={() => void onSave()}
          disabled={busy}
          className="toki-btn-primary h-9 px-4"
        >
          {busy ? "Saving…" : "Save changes"}
        </button>
      </div>
    </div>
  );
}

function NumberRow({
  id,
  label,
  hint,
  min,
  max,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  min: number;
  max: number;
  value: number;
  onChange: (v: number) => void;
}) {
  return (
    <SettingsRow label={label} hint={hint} htmlFor={id}>
      <input
        id={id}
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="toki-field-sm h-9 w-24 text-right"
      />
    </SettingsRow>
  );
}
