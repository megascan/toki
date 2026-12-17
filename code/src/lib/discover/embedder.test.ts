import { describe, expect, it } from "vitest";
import { cleanDescription, docTitle, showDocument, type DocMedia } from "./embedder";

describe("cleanDescription", () => {
  it("strips AniList spoiler blocks, HTML tags, source credits, entities, and normalizes whitespace", () => {
    const raw =
      "Line one.<br/>Line <i>two</i>! ~!Secret\nspoiler!~ &quot;Quote&quot; (Source: MAL Rewrite) [Written by Jane]";
    expect(cleanDescription(raw)).toBe("Line one. Line two ! Quote");
  });

  it("handles null and undefined inputs", () => {
    expect(cleanDescription(null)).toBe("");
    expect(cleanDescription(undefined)).toBe("");
  });
});

describe("docTitle", () => {
  it("prefers english, then romaji, then userPreferred, falling back to 'none'", () => {
    const base = { genres: null, tags: null };
    expect(docTitle({ ...base, title: { english: "Frieren", romaji: "Sousou no Frieren" } })).toBe("Frieren");
    expect(docTitle({ ...base, title: { english: null, romaji: "Sousou no Frieren", userPreferred: "Fallback" } })).toBe(
      "Sousou no Frieren",
    );
    expect(docTitle({ ...base, title: { english: "", romaji: "", userPreferred: "Preferred" } })).toBe("Preferred");
    expect(docTitle({ ...base, title: {} })).toBe("none");
  });
});

describe("showDocument", () => {
  it("formats genres, category-grouped non-spoiler tags, and cleaned synopsis", () => {
    const media: DocMedia = {
      title: { english: "Bocchi the Rock!" },
      genres: ["Comedy", "Music"],
      tags: [
        { name: "Urban", rank: 80, isMediaSpoiler: false, category: "Setting-Scene" },
        { name: "Ensemble Cast", rank: 85, isMediaSpoiler: false, category: "Cast-Main Cast" },
        { name: "Seinen", rank: 70, isMediaSpoiler: false, category: "Demographic" },
        { name: "Rotoscoping", rank: 75, isMediaSpoiler: false, category: "Technical" },
        { name: "Band", rank: 95, isMediaSpoiler: false, category: "Theme-Arts-Music" },
        { name: "Hidden Twist", rank: 99, isMediaSpoiler: true, category: "Theme-Drama" }, // spoiler -> excluded
        { name: "Weak Tag", rank: 40, isMediaSpoiler: false, category: "Theme-Other" }, // < 60 -> excluded
      ],
      description: "Hitori joins a band.<br>(Source: AniList)",
    };

    expect(showDocument(media)).toBe(
      "title: Bocchi the Rock! | text: Genres: Comedy, Music. Setting: Urban. Cast: Ensemble Cast. Audience: Seinen. Style: Rotoscoping. Themes: Band. Hitori joins a band.",
    );
  });

  it("caps grouped tags at 12 and truncates the cleaned synopsis at 1,200 characters", () => {
    const tags = Array.from({ length: 15 }, (_, i) => ({
      name: `Tag${i + 1}`,
      rank: 80,
      isMediaSpoiler: false,
      category: "Theme-Action",
    }));
    const longSynopsis = "a".repeat(1500);
    const doc = showDocument({
      title: { english: "Long Show" },
      genres: [],
      tags,
      description: longSynopsis,
    });

    expect(doc).toContain("Tag12.");
    expect(doc).not.toContain("Tag13");

    const textPart = doc.split(" | text: ")[1];
    const synopsisPart = textPart.split("Tag12. ")[1];
    expect(synopsisPart).toHaveLength(1200);
  });
});
