/**
 * Discord webhook alerts for new picks (ported from animewatch). Desktop sends
 * through the Rust `discord_post` command, which only accepts Discord webhook
 * URLs; the browser preview posts directly.
 */
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { inTauri } from "@/lib/secrets";
import type { Pick } from "./store";

export function mediaStatusLabel(status: string | null): string {
  switch (status) {
    case "RELEASING":
      return "Airing";
    case "NOT_YET_RELEASED":
      return "Upcoming";
    case "FINISHED":
      return "Finished";
    default:
      return status ?? "Unknown";
  }
}

async function post(url: string, payload: unknown): Promise<void> {
  if (inTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("discord_post", { url, payload });
    return;
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok)
    throw new Error(
      `Discord webhook failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
}

export async function sendDiscordPicks(
  webhookUrl: string,
  picks: Pick[],
): Promise<void> {
  // Discord allows up to 10 embeds per message.
  for (let i = 0; i < picks.length; i += 10) {
    const chunk = picks.slice(i, i + 10);
    const embeds = chunk.map((p) => {
      const m = p.media;
      const season =
        m.season && m.seasonYear ? `${m.season} ${m.seasonYear}` : null;
      const cover = m.coverImage.large ?? m.coverImage.medium;
      return {
        title: mediaDisplayTitle(m),
        url: m.siteUrl ?? undefined,
        color: 0xf84982,
        description: p.matchedTags.length
          ? `**Matched tags:** ${p.matchedTags.join(", ")}`
          : "Tag overlap with your list",
        fields: [
          { name: "Match score", value: String(p.score), inline: true },
          { name: "Status", value: mediaStatusLabel(m.status), inline: true },
          ...(season ? [{ name: "Season", value: season, inline: true }] : []),
          ...(m.averageScore
            ? [
                {
                  name: "AniList score",
                  value: `${m.averageScore}%`,
                  inline: true,
                },
              ]
            : []),
        ],
        thumbnail: cover ? { url: cover } : undefined,
        footer: { text: "Toki · picked for you" },
      };
    });
    await post(webhookUrl, {
      content:
        chunk.length === 1
          ? "New anime match for your taste profile"
          : `${chunk.length} new anime matches for your taste profile`,
      embeds,
      allowed_mentions: { parse: [] },
    });
  }
}

export async function sendDiscordTest(webhookUrl: string): Promise<void> {
  await post(webhookUrl, {
    content: "Toki is connected. New picks for your taste will show up here.",
    allowed_mentions: { parse: [] },
  });
}
