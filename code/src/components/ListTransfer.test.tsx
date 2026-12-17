import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media, MediaListEntry, Viewer } from "@/lib/anilist/types";
import type { ParsedImport, UploadState } from "@/lib/list-transfer";
import type { WatchPrefs } from "@/lib/prefs";
import type { Profile } from "@/lib/profiles";

const mockNavigate = vi.fn();
const mockGetLocalEntries = vi.fn();
const mockMergeLocalEntries = vi.fn();
const mockLoadDiscover = vi.fn();
const mockUpdateDiscover = vi.fn();
const mockGetPrefs = vi.fn();
const mockSetPrefs = vi.fn();
const mockCopyProfileLocal = vi.fn();
const mockInTauri = vi.fn();
const mockToast = vi.fn();
const mockSaveExportFile = vi.fn();
const mockRevealFile = vi.fn();
const mockParseImportFile = vi.fn();
const mockStartUpload = vi.fn();
const mockCancelUpload = vi.fn();
const mockResetUpload = vi.fn();
const mockUseUploadState = vi.fn<() => UploadState>();
const mockRemoveProfile = vi.fn();

type MockAuth = {
  token: string | null;
  isLocal: boolean;
  viewer: Viewer | null;
  activeProfile: Profile | null;
  profiles: Profile[];
  removeProfile: typeof mockRemoveProfile;
};

let mockAuth: MockAuth;
let mockAllEntries: { all: MediaListEntry[]; data: unknown };

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mockNavigate,
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => mockAuth,
}));

vi.mock("@/lib/anilist/hooks", () => ({
  useAllEntries: () => mockAllEntries,
}));

vi.mock("@/lib/local-list", () => ({
  getLocalEntries: (...args: unknown[]) => mockGetLocalEntries(...args),
  mergeLocalEntries: (...args: unknown[]) => mockMergeLocalEntries(...args),
}));

vi.mock("@/lib/discover/store", () => ({
  loadDiscover: (...args: unknown[]) => mockLoadDiscover(...args),
  updateDiscover: (...args: unknown[]) => mockUpdateDiscover(...args),
}));

vi.mock("@/lib/prefs", () => ({
  getPrefs: () => mockGetPrefs(),
  setPrefs: (...args: unknown[]) => mockSetPrefs(...args),
}));

vi.mock("@/lib/profiles", () => ({
  copyProfileLocal: (...args: unknown[]) => mockCopyProfileLocal(...args),
}));

vi.mock("@/lib/secrets", () => ({
  inTauri: () => mockInTauri(),
}));

vi.mock("@/lib/toast", () => ({
  toast: (...args: unknown[]) => mockToast(...args),
}));

vi.mock("@/lib/list-transfer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/list-transfer")>();
  return {
    ...actual,
    saveExportFile: (...args: unknown[]) => mockSaveExportFile(...args),
    revealFile: (...args: unknown[]) => mockRevealFile(...args),
    parseImportFile: (...args: unknown[]) => mockParseImportFile(...args),
    startUpload: (...args: unknown[]) => mockStartUpload(...args),
    cancelUpload: (...args: unknown[]) => mockCancelUpload(...args),
    resetUpload: (...args: unknown[]) => mockResetUpload(...args),
    useUploadState: () => mockUseUploadState(),
  };
});

import { ListDataSettings, MoveToAniListPanel, UploadProgress } from "@/components/ListTransfer";

const IDLE_UPLOAD: UploadState = {
  status: "idle",
  total: 0,
  done: 0,
  added: 0,
  updated: 0,
  skipped: 0,
  failed: [],
};

const DEFAULT_PREFS: WatchPrefs = {
  formats: ["TV", "MOVIE", "OVA", "SHORT"],
  audio: "sub",
  titleLanguage: "anilist",
  pauseOnBlur: false,
};

function makeMedia(overrides: Partial<Media> = {}): Media {
  return {
    id: 101,
    idMal: 1001,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Action"],
    averageScore: 84,
    meanScore: 83,
    season: "SPRING",
    seasonYear: 2024,
    title: {
      romaji: "Sousou no Frieren",
      english: "Frieren",
      native: "葬送のフリーレン",
      userPreferred: "Sousou no Frieren",
    },
    synonyms: null,
    coverImage: { large: null, medium: null, color: null },
    siteUrl: null,
    ...overrides,
  };
}

function makeEntry(overrides: Partial<MediaListEntry> = {}): MediaListEntry {
  const media = overrides.media ?? makeMedia({ id: overrides.mediaId ?? 101 });
  return {
    id: overrides.id ?? media.id,
    mediaId: overrides.mediaId ?? media.id,
    status: "CURRENT",
    score: 8.5,
    progress: 5,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: 1_700_000_000,
    startedAt: null,
    completedAt: null,
    ...overrides,
    media,
  };
}

function renderWithQuery(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
  const view = render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
  return { ...view, queryClient, invalidateSpy };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth = {
    token: null,
    isLocal: true,
    viewer: { id: -1, name: "Local Alice", avatar: { large: null, medium: null }, mediaListOptions: { scoreFormat: "POINT_10_DECIMAL" } },
    activeProfile: { id: -1, name: "Local Alice", avatar: null, kind: "local", addedAt: 1 },
    profiles: [{ id: -1, name: "Local Alice", avatar: null, kind: "local", addedAt: 1 }],
    removeProfile: mockRemoveProfile,
  };
  mockAllEntries = { all: [], data: { lists: [] } };
  mockGetPrefs.mockReturnValue(DEFAULT_PREFS);
  mockInTauri.mockReturnValue(false);
  mockUseUploadState.mockReturnValue(IDLE_UPLOAD);
  mockSaveExportFile.mockResolvedValue(null);
  mockRevealFile.mockResolvedValue(undefined);
  mockRemoveProfile.mockResolvedValue(undefined);
  mockLoadDiscover.mockResolvedValue({ lastScan: null, picks: [] });
  mockUpdateDiscover.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("ListDataSettings", () => {
  it("renders nothing when viewer or activeProfile is missing", () => {
    mockAuth.activeProfile = null;
    const { container } = renderWithQuery(<ListDataSettings />);
    expect(container.firstChild).toBeNull();
  });

  it("exports local JSON backup and MAL XML, and shows Move to AniList action", async () => {
    const user = userEvent.setup();
    const entries = [
      makeEntry({ mediaId: 1, media: makeMedia({ id: 1, idMal: 1001 }) }),
      makeEntry({ mediaId: 2, media: makeMedia({ id: 2, idMal: null }) }),
    ];
    mockGetLocalEntries.mockResolvedValue(entries);

    renderWithQuery(<ListDataSettings />);

    const exportButtons = screen.getAllByRole("button", { name: "Export" });
    await user.click(exportButtons[0]);

    expect(await screen.findByText(/Backed up 2 animes\./)).toBeTruthy();
    expect(screen.getByText("Check your downloads.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show in folder" })).toBeNull();
    expect(mockGetLocalEntries).toHaveBeenCalledWith(-1);
    expect(mockSaveExportFile).toHaveBeenCalledWith(
      expect.stringMatching(/^toki-local-alice-backup-\d{4}-\d{2}-\d{2}\.json$/),
      expect.stringContaining('"format": "toki-list"'),
      "application/json",
    );

    await user.click(exportButtons[1]);
    expect(await screen.findByText(/Exported 1 anime · 1 not on MyAnimeList/)).toBeTruthy();
    expect(mockSaveExportFile).toHaveBeenLastCalledWith(
      expect.stringMatching(/^toki-local-alice-myanimelist-\d{4}-\d{2}-\d{2}\.xml$/),
      expect.stringContaining("<myanimelist>"),
      "application/xml",
    );

    await user.click(screen.getByRole("button", { name: "Move to AniList" }));
    expect(mockNavigate).toHaveBeenCalledWith({ to: "/profiles/add", search: { upgrade: -1 } });
  });

  it("shows empty-list and zero-MAL-ID errors on export", async () => {
    const user = userEvent.setup();
    mockGetLocalEntries.mockResolvedValueOnce([]);

    renderWithQuery(<ListDataSettings />);
    const exportButtons = screen.getAllByRole("button", { name: "Export" });

    await user.click(exportButtons[0]);
    expect(await screen.findByText("Your list is empty — nothing to export yet.")).toBeTruthy();

    mockGetLocalEntries.mockResolvedValueOnce([
      makeEntry({ mediaId: 9, media: makeMedia({ id: 9, idMal: null }) }),
    ]);
    await user.click(exportButtons[1]);
    expect(
      await screen.findByText("None of these shows are on MyAnimeList, so there's nothing to put in a MAL export."),
    ).toBeTruthy();
  });

  it("exports AniList entries, disables export when lists.data is absent, and hides Move to AniList", async () => {
    const user = userEvent.setup();
    mockAuth = {
      ...mockAuth,
      token: "anilist-token",
      isLocal: false,
      viewer: { id: 77, name: "AniBob", avatar: { large: null, medium: null }, mediaListOptions: { scoreFormat: "POINT_100" } },
      activeProfile: { id: 77, name: "AniBob", avatar: null, kind: "anilist", addedAt: 1 },
    };
    mockAllEntries = { all: [], data: undefined };

    const { rerender, queryClient } = renderWithQuery(<ListDataSettings />);
    expect(screen.queryByRole("button", { name: "Move to AniList" })).toBeNull();
    for (const btn of screen.getAllByRole("button", { name: "Export" })) {
      expect((btn as HTMLButtonElement).disabled).toBe(true);
    }

    mockAllEntries = {
      all: [makeEntry({ mediaId: 5, score: 90, media: makeMedia({ id: 5, idMal: 500 }) })],
      data: { lists: [] },
    };
    rerender(
      <QueryClientProvider client={queryClient}>
        <ListDataSettings />
      </QueryClientProvider>,
    );

    const exportButtons = screen.getAllByRole("button", { name: "Export" });
    expect((exportButtons[0] as HTMLButtonElement).disabled).toBe(false);
    await user.click(exportButtons[0]);

    expect(await screen.findByText(/Backed up 1 anime\./)).toBeTruthy();
    expect(mockGetLocalEntries).not.toHaveBeenCalled();
  });

  it("shows 'Show in folder' and invokes revealFile only when inTauri is true and path is returned", async () => {
    const user = userEvent.setup();
    mockInTauri.mockReturnValue(true);
    mockGetLocalEntries.mockResolvedValue([makeEntry()]);
    mockSaveExportFile.mockResolvedValue("/Users/alice/Downloads/toki-backup.json");

    renderWithQuery(<ListDataSettings />);
    await user.click(screen.getAllByRole("button", { name: "Export" })[0]);

    expect(await screen.findByText("Saved to /Users/alice/Downloads/toki-backup.json")).toBeTruthy();
    const showBtn = screen.getByRole("button", { name: "Show in folder" });
    await user.click(showBtn);
    expect(mockRevealFile).toHaveBeenCalledWith("/Users/alice/Downloads/toki-backup.json");
  });
});

describe("ImportRow (within ListDataSettings)", () => {
  it("shows an error when a parsed file has zero matching entries", async () => {
    mockParseImportFile.mockResolvedValue({
      source: "mal",
      entries: [],
      unmatched: 4,
    } satisfies ParsedImport);

    const { container } = renderWithQuery(<ListDataSettings />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["<myanimelist/>"], "empty.xml", { type: "application/xml" });
    fireEvent.change(input, { target: { files: [file] } });

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("Nothing in that file matched a show Toki knows.")).toBeTruthy();
    expect(mockResetUpload).toHaveBeenCalled();
  });

  it("handles replace and withPrefs toggles, calls mergeLocalEntries, and invalidates queries for local profile", async () => {
    const user = userEvent.setup();
    const importedPrefs: WatchPrefs = { formats: ["TV"], audio: "dub", titleLanguage: "english", pauseOnBlur: true };
    const importedEntries = [makeEntry({ mediaId: 10 }), makeEntry({ mediaId: 11 })];
    mockParseImportFile.mockResolvedValue({
      source: "toki",
      profileName: "OldLaptop",
      entries: importedEntries,
      unmatched: 1,
      prefs: importedPrefs,
    } satisfies ParsedImport);
    mockMergeLocalEntries.mockResolvedValue({ added: 1, updated: 1, skipped: 0 });

    const { container, invalidateSpy } = renderWithQuery(<ListDataSettings />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["{}"], "backup.json", { type: "application/json" });
    fireEvent.change(input, { target: { files: [file] } });

    expect(await screen.findByText(/Toki backup from OldLaptop: 2 animes/)).toBeTruthy();
    expect(screen.getByText(/1 couldn't be matched to a show/)).toBeTruthy();

    await user.click(screen.getByRole("switch", { name: "Replace shows already on my list" }));
    await user.click(screen.getByRole("switch", { name: "Also restore watching preferences" }));
    await user.click(screen.getByRole("button", { name: "Import" }));

    expect(await screen.findByText("Added 1 anime, updated 1.")).toBeTruthy();
    expect(mockSetPrefs).toHaveBeenCalledWith(importedPrefs);
    expect(mockMergeLocalEntries).toHaveBeenCalledWith(-1, importedEntries, { replace: true });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["anilist", "lists"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["anilist", "entry"] });
  });

  it("dispatches startUpload, invalidates queries, and shows UploadProgress for AniList profile", async () => {
    const user = userEvent.setup();
    mockAuth = {
      ...mockAuth,
      token: "al-tok",
      isLocal: false,
      viewer: { id: 88, name: "AniUser", avatar: { large: null, medium: null } },
      activeProfile: { id: 88, name: "AniUser", avatar: null, kind: "anilist", addedAt: 1 },
    };
    const importedEntries = [makeEntry({ mediaId: 55 })];
    mockParseImportFile.mockResolvedValue({
      source: "mal",
      entries: importedEntries,
      unmatched: 0,
    } satisfies ParsedImport);
    mockStartUpload.mockResolvedValue({
      status: "done",
      total: 1,
      done: 1,
      added: 1,
      updated: 0,
      skipped: 0,
      failed: [],
    } satisfies UploadState);

    const { container, invalidateSpy, rerender, queryClient } = renderWithQuery(<ListDataSettings />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["<myanimelist/>"], "mal.xml")] } });

    expect(await screen.findByText(/MyAnimeList export: 1 anime/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Upload to AniList" }));

    await waitFor(() => {
      expect(mockStartUpload).toHaveBeenCalledWith({
        token: "al-tok",
        userId: 88,
        entries: importedEntries,
        replace: false,
      });
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["anilist", "lists"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["anilist", "entry"] });

    mockUseUploadState.mockReturnValue({
      status: "done",
      total: 1,
      done: 1,
      added: 1,
      updated: 0,
      skipped: 0,
      failed: [],
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <ListDataSettings />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Upload finished")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(mockResetUpload).toHaveBeenCalled();
  });
});

describe("UploadProgress", () => {
  it("renders running state with progress and calls cancelUpload on Stop", async () => {
    const user = userEvent.setup();
    render(
      <UploadProgress
        state={{
          status: "running",
          total: 4,
          done: 2,
          added: 1,
          updated: 1,
          skipped: 0,
          failed: [],
        }}
      />,
    );

    expect(screen.getByText("Uploading to AniList… 2 of 4")).toBeTruthy();
    expect(screen.getByText("50%")).toBeTruthy();
    expect(screen.getByText("1 added · 1 replaced")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(mockCancelUpload).toHaveBeenCalledTimes(1);
  });

  it("renders done state with failure details and calls onDismiss", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(
      <UploadProgress
        state={{
          status: "done",
          total: 5,
          done: 5,
          added: 2,
          updated: 1,
          skipped: 1,
          failed: [{ title: "Broken Anime", error: "HTTP 500" }],
        }}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByText("Upload finished")).toBeTruthy();
    expect(screen.getByText("100%")).toBeTruthy();
    expect(screen.getByText("2 added · 1 replaced · 1 already on AniList · 1 failed")).toBeTruthy();
    expect(screen.getByText("Couldn't upload 1 show")).toBeTruthy();
    expect(screen.getByText("Broken Anime")).toBeTruthy();
    expect(screen.getByText(/HTTP 500/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders cancelled and error states", () => {
    const { rerender } = render(
      <UploadProgress
        state={{
          status: "cancelled",
          total: 3,
          done: 1,
          added: 1,
          updated: 0,
          skipped: 0,
          failed: [],
        }}
      />,
    );
    expect(screen.getByText("Upload stopped")).toBeTruthy();

    rerender(
      <UploadProgress
        state={{
          status: "error",
          total: 3,
          done: 1,
          added: 0,
          updated: 0,
          skipped: 0,
          failed: [],
          error: "AniList stopped accepting this sign-in.",
        }}
      />,
    );
    expect(screen.getByText("Upload failed")).toBeTruthy();
    expect(screen.getByText("AniList stopped accepting this sign-in.")).toBeTruthy();
  });
});

describe("MoveToAniListPanel", () => {
  beforeEach(() => {
    mockAuth = {
      token: "fresh-token",
      isLocal: false,
      viewer: { id: 99, name: "AniTarget", avatar: { large: null, medium: null } },
      activeProfile: { id: 99, name: "AniTarget", avatar: null, kind: "anilist", addedAt: 2 },
      profiles: [
        { id: -5, name: "Guest Local", avatar: null, kind: "local", addedAt: 1 },
        { id: 99, name: "AniTarget", avatar: null, kind: "anilist", addedAt: 2 },
      ],
      removeProfile: mockRemoveProfile,
    };
  });

  it("automatically removes the local profile, copies local/discover data, and finishes on full success", async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    const entries = [makeEntry({ mediaId: 1 }), makeEntry({ mediaId: 2 })];
    mockGetLocalEntries.mockResolvedValue(entries);
    const sourceDiscover = { lastScan: 123, picks: [{ media: { id: 1 } }] };
    mockLoadDiscover
      .mockResolvedValueOnce(sourceDiscover)
      .mockResolvedValueOnce({ lastScan: null, picks: [] });
    mockStartUpload.mockResolvedValue({
      status: "done",
      total: 2,
      done: 2,
      added: 2,
      updated: 0,
      skipped: 0,
      failed: [],
    } satisfies UploadState);

    const { invalidateSpy } = renderWithQuery(<MoveToAniListPanel fromId={-5} onDone={onDone} />);

    const uploadBtn = await screen.findByRole("button", { name: "Upload 2 shows" });
    await user.click(uploadBtn);

    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
    expect(mockStartUpload).toHaveBeenCalledWith({
      token: "fresh-token",
      userId: 99,
      entries,
      replace: false,
    });
    expect(mockCopyProfileLocal).toHaveBeenCalledWith(-5, 99);
    expect(mockUpdateDiscover).toHaveBeenCalledWith(99, expect.any(Function));
    expect(mockRemoveProfile).toHaveBeenCalledWith(-5);
    expect(mockResetUpload).toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["anilist", "lists"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["anilist", "entry"] });
    expect(mockToast).toHaveBeenCalledWith("Guest Local moved to AniList.");
  });

  it("retains the local profile with retry and keep-local controls on partial failure", async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    const entries = [makeEntry({ mediaId: 1 }), makeEntry({ mediaId: 2 })];
    mockGetLocalEntries.mockResolvedValue(entries);

    const partialResult: UploadState = {
      status: "done",
      total: 2,
      done: 2,
      added: 1,
      updated: 0,
      skipped: 0,
      failed: [{ title: "Failed Show", error: "500" }],
    };
    mockStartUpload.mockResolvedValue(partialResult);

    const { rerender, queryClient } = renderWithQuery(<MoveToAniListPanel fromId={-5} onDone={onDone} />);
    await user.click(await screen.findByRole("button", { name: "Upload 2 shows" }));

    await waitFor(() => {
      expect(mockStartUpload).toHaveBeenCalledTimes(1);
    });
    expect(mockRemoveProfile).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();

    // Reflect partial failure state in useUploadState
    mockUseUploadState.mockReturnValue(partialResult);
    rerender(
      <QueryClientProvider client={queryClient}>
        <MoveToAniListPanel fromId={-5} onDone={onDone} />
      </QueryClientProvider>,
    );

    const retryBtn = screen.getByRole("button", { name: "Try again" });
    const keepBtn = screen.getByRole("button", { name: "Continue and keep Guest Local" });

    // Retry invokes startUpload again
    await user.click(retryBtn);
    await waitFor(() => {
      expect(mockStartUpload).toHaveBeenCalledTimes(2);
    });
    expect(mockRemoveProfile).not.toHaveBeenCalled();

    // Continue and keep finishes WITHOUT removing the local profile
    await user.click(keepBtn);
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
    expect(mockRemoveProfile).not.toHaveBeenCalled();
    expect(mockCopyProfileLocal).toHaveBeenCalledWith(-5, 99);
    expect(mockToast).toHaveBeenCalledWith("List uploaded to AniList.");
  });

  it("retains the local profile and shows retry controls when upload is cancelled", async () => {
    const onDone = vi.fn();
    const entries = [makeEntry({ mediaId: 1 })];
    mockGetLocalEntries.mockResolvedValue(entries);
    const cancelledResult: UploadState = {
      status: "cancelled",
      total: 1,
      done: 0,
      added: 0,
      updated: 0,
      skipped: 0,
      failed: [],
    };
    mockStartUpload.mockResolvedValue(cancelledResult);

    const user = userEvent.setup();
    const { rerender, queryClient } = renderWithQuery(<MoveToAniListPanel fromId={-5} onDone={onDone} />);
    await user.click(await screen.findByRole("button", { name: "Upload 1 show" }));

    await waitFor(() => {
      expect(mockStartUpload).toHaveBeenCalledTimes(1);
    });
    expect(mockRemoveProfile).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();

    mockUseUploadState.mockReturnValue(cancelledResult);
    rerender(
      <QueryClientProvider client={queryClient}>
        <MoveToAniListPanel fromId={-5} onDone={onDone} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Upload stopped")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue and keep Guest Local" })).toBeTruthy();
  });

  it("handles missing local profile and empty local list gracefully", async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();

    const { rerender, queryClient } = renderWithQuery(<MoveToAniListPanel fromId={-999} onDone={onDone} />);
    expect(screen.getByText("That local profile isn't on this computer anymore.")).toBeTruthy();

    mockGetLocalEntries.mockResolvedValue([]);
    rerender(
      <QueryClientProvider client={queryClient}>
        <MoveToAniListPanel fromId={-5} onDone={onDone} />
      </QueryClientProvider>,
    );

    const continueBtn = await screen.findByRole("button", { name: "Nothing to upload — continue" });
    expect((screen.getByRole("button", { name: "Upload 0 shows" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(continueBtn);
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
    expect(mockRemoveProfile).toHaveBeenCalledWith(-5);
  });
});
