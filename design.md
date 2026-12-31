# Design Guidelines

## 1. Design Identity

The application uses a dark, data-driven visual language inspired by modern gaming analytics products, adapted for anime and media tracking.

The interface should feel:

* modern
* dark
* compact
* analytical
* playful
* personal
* content-focused
* premium without being corporate

The anime itself provides the visual personality. The application UI should remain restrained.

### Core principle

> **Treat watching anime like tracking a personal collection and history, not like managing a database.**

Statistics, progress, milestones, ratings, and history should feel rewarding and personal.

---

# 2. Visual Direction

### Primary characteristics

* dark purple-black foundation
* restrained pink accent
* compact information-dense layouts
* strong numerical hierarchy
* subtle borders
* minimal shadows
* moderate corner rounding
* anime artwork as the primary source of color
* clean modern typography
* restrained motion
* achievement-oriented statistics

### Avoid

* generic "anime app" aesthetics
* excessive neon
* cyberpunk UI
* excessive gradients
* glowing borders
* glassmorphism
* excessive Japanese typography
* decorative gaming HUD elements
* overly rounded SaaS cards
* making every element colorful

The UI should look like a **serious desktop application that happens to contain anime**, rather than an anime-themed dashboard.

---

# 3. Color System

## Base colors

```css
--color-bg: #111016;
--color-nav: #17151D;
--color-surface: #1D1A23;
--color-surface-hover: #25212C;
--color-surface-active: #2B2633;

--color-border: #302B38;
--color-border-control: #787086;

--color-text: #F4F1F5;
--color-text-secondary: #B8B2BE;
--color-text-muted: #9E98A8;

--color-accent-fg: #1A0710;
```

`--color-text-muted` must pass WCAG AA (4.5:1) against the base background and surfaces when used for text. Icons may render one step dimmer if they still clear the 3:1 non-text threshold.

### Hierarchy

```text
Application background
    #111016

Navigation
    #17151D

Cards / panels
    #1D1A23

Hovered / elevated surface
    #25212C

Active / selected surface
    #2B2633
```

The difference between surfaces should remain subtle.

Do not create large jumps in brightness between adjacent UI layers.

---

# 4. Accent Color

Primary accent:

```css
--color-accent: #FF70A0;
```

The accent is used for:

* active navigation
* links
* primary buttons
* selected states
* progress
* important statistics
* badges
* highlights
* achievement emphasis

Pink should be **an accent, not a background color for entire sections**.

### Accent variants

```css
--color-accent-soft: rgba(255, 112, 160, 0.10);
--color-accent-medium: rgba(255, 112, 160, 0.18);
--color-accent-strong: #FF70A0;
```

Use tinted backgrounds instead of large blocks of solid pink.

> **Brand pink vs. UI accent:** Brand marks (`assets/toki.svg`, `assets/toki-wordmark.svg`, `code/src/assets/toki.svg`) and Discord embeds (`code/src/lib/discover/discord.ts`) intentionally retain `#F84982` for brand identity, while UI chrome uses the WCAG AA calibrated `#FF70A0`.

---

# 5. Semantic Colors

```css
--color-success: #35C89A;
--color-error: #F5768A;
--color-warning: #E7B65C;
--color-info: #7D9BE8;
```

Semantic colors should communicate meaning.

Do not use them purely for decoration.

---

# 6. Anime Artwork

Anime artwork is the application's primary source of visual expression.

The UI itself should remain comparatively neutral.

Artwork may provide:

* saturated colors
* gradients
* character imagery
* visual texture
* atmosphere
* identity

### Artwork hierarchy

```text
Anime artwork
      ↓
Primary title
      ↓
Progress / status
      ↓
Metadata
```

Artwork should never make critical UI information unreadable.

### Artwork treatment

For artwork behind text:

```text
artwork
↓
dark gradient
↓
text
```

Do not permanently darken normal card artwork unless necessary.

---

# 7. Typography

Use a modern sans-serif.

**Toki uses Inter** (variable, with the optical-size axis so large titles get the tighter display cut automatically). It is bundled with the app via `@fontsource-variable/inter` — never loaded from a font CDN, so the app works offline and makes no third-party request on launch.

Chosen 2026-10-12 over Geist, Manrope, Plus Jakarta Sans, and an Inter + Bricolage Grotesque pairing, after comparing them on the real Home screen.

Typography should prioritize:

* readability
* numerical clarity
* compact layouts
* clear hierarchy

## Scale

```text
Display       48–64px
H1            32–40px
H2            24–30px
H3            18–22px
Body          14–16px
Small         12–13px
Micro         10–11px
```

Use heavier weights for titles and statistics.

Numbers should be visually prominent.

---

# 8. Navigation

Navigation uses:

```css
background: #17151D;
```

It should be visually separated from the application background without requiring a heavy border.

### Navigation states

#### Default

```text
background: transparent
text: #B8B2BE
icon: #9E98A8
```

#### Hover

```text
background: #25212C
text: #F4F1F5
```

#### Active

```text
background: rgba(255, 112, 160, 0.10)
text: #FF70A0
icon: #FF70A0
```

Navigation should be compact and functional.

Avoid oversized navigation items.

---

# 9. Cards

Cards use:

```css
background: #1D1A23;
border: 1px solid #302B38;
border-radius: 8px;
```

Avoid large shadows.

### Card hierarchy

```text
LABEL
↓
PRIMARY VALUE
↓
DESCRIPTION
↓
SUPPORTING DATA
```

Cards should group information rather than visually dominate the page.

---

# 10. Anime Cards

Anime cards are the primary content component.

Recommended structure:

```text
┌─────────────────────────────────────┐
│                                     │
│         COVER / ARTWORK             │
│                                     │
├─────────────────────────────────────┤
│ Frieren                             │
│ Beyond Journey's End                │
│                                     │
│ Episode 18 / 28                     │
│ ███████████████░░░░░                │
│                                     │
│ ★ 4.8       Watching                │
└─────────────────────────────────────┘
```

### Information priority

1. artwork
2. title
3. watching status
4. progress
5. rating
6. secondary metadata

---

# 11. Progress

Progress is one of the application's most important visual elements.

Use thin progress bars.

```text
Episode 18 / 28

██████████████░░░░░░
```

Active progress:

```css
background: #FF70A0;
```

Track:

```css
background: #302B38;
```

Progress should be immediately understandable.

Avoid oversized progress meters.

---

# 12. Watch Status

Statuses should be visually distinct but restrained.

Recommended:

```text
Watching
Completed
Plan to Watch
On Hold
Dropped
Rewatching
```

Example:

```text
● Watching
✓ Completed
○ Plan to Watch
Ⅱ On Hold
× Dropped
↻ Rewatching
```

Use semantic color sparingly.

The status text should remain readable without color.

---

# 13. Dashboard

The dashboard should answer:

> **What am I watching, what have I watched, and what have I accomplished?**

Recommended hierarchy:

```text
Welcome / Profile
        ↓
Currently Watching
        ↓
Recent Activity
        ↓
Statistics
        ↓
Achievements
        ↓
Recommendations / Discovery
```

The dashboard should prioritize active behavior over historical statistics.

---

# 14. Statistics

Statistics should feel like achievements rather than database fields.

Example:

```text
127
Anime Watched

842
Episodes

186h
Watch Time

4.6
Average Rating
```

Primary values should be large.

Labels should be small and muted.

Do not make every statistic equally prominent.

---

# 15. Personal Analytics

Analytics should answer useful questions.

Examples:

```text
Episodes watched this week
Watch time this month
Anime completed
Average rating
Favorite genres
Favorite studios
Most watched season
Longest binge
```

Visualization rules:

* one dominant signal per chart
* minimal axes
* muted supporting data
* accent color for the user's primary data
* avoid rainbow charts

---

# 16. Ratings

Ratings should feel expressive but simple.

Example:

```text
★★★★★
4.8 / 5
```

or:

```text
4.8
★★★★★
```

Use the accent for the user's selected rating.

Do not make the rating component look like a traditional review website.

---

# 17. Achievements

Achievements transform statistics into memorable moments.

Examples:

```text
NEW MILESTONE

100 Anime Watched
```

```text
BINGE MASTER

12 Episodes
in one sitting
```

```text
COMPLETIONIST

10 Anime completed
this month
```

Achievement cards should emphasize:

```text
achievement
↓
large number
↓
short explanation
```

Achievements should feel collectible and shareable.

---

# 18. Profile

The profile is an identity surface.

Recommended hierarchy:

```text
Avatar
Username
Favorite Anime
        ↓
Primary Statistics
        ↓
Current Watching
        ↓
Achievements
        ↓
Favorite Genres
        ↓
Watch History
```

The profile should communicate **who the user is as a watcher**, not simply display database information.

---

# 19. Watch History

History should be compact and highly scannable.

Example:

```text
TODAY

22:43    Frieren              Episode 18
21:17    Frieren              Episode 17
20:42    Frieren              Episode 16

YESTERDAY

23:01    Dandadan             Episode 12
22:28    Dandadan             Episode 11
```

Use subtle separators.

Do not turn history into a giant spreadsheet.

---

# 20. Desktop Layout

The application is desktop-first.

Recommended structure:

```text
┌──────────────┬──────────────────────────────────┐
│              │                                  │
│  NAVIGATION  │             CONTENT              │
│              │                                  │
│              │                                  │
│              │                                  │
│              │                                  │
└──────────────┴──────────────────────────────────┘
```

Navigation:

```text
220–260px
```

Content:

```text
flexible
max-width where appropriate
```

Use generous horizontal space for dashboards while maintaining compact vertical density.

---

# 21. Spacing

Base spacing unit:

```text
4px
```

Recommended values:

```text
4
8
12
16
20
24
32
40
48
64
```

Avoid arbitrary spacing.

Use consistent vertical rhythm throughout the application.

---

# 22. Border Radius

Recommended:

```css
--radius-sm: 6px;
--radius-md: 8px;
--radius-lg: 10px;
```

Avoid:

```text
20px+
```

for normal application components.

The application should feel structured rather than bubbly.

---

# 23. Borders

Borders should be subtle.

Default (structural dividers, cards, and panels):

```css
border: 1px solid #302B38; /* --color-border */
```

Interactive controls (inputs, selects, textareas, and buttons — clearing WCAG 3:1 non-text contrast):

```css
border: 1px solid #787086; /* --color-border-control */
```

Do not use bright borders.

Do not use accent-colored borders unless the component is specifically selected or emphasized.

---

# 24. Shadows

Use minimal shadows.

Preferred:

```text
none
```

or extremely subtle elevation.

Depth should primarily come from:

```text
color
border
spacing
```

rather than large shadows.

---

# 25. Buttons

### Primary

```text
background: #FF70A0
color: #1A0710
```

Always pair `--color-accent` (`#FF70A0`) with `--color-accent-fg` (`#1A0710`, 7.47:1) at every size — including primary buttons, accent chips, and large headings. White text on `#FF70A0` reaches only 2.60:1 and fails WCAG AA even for large text.

### Secondary

```text
background: #25212C
border: #787086
color: #F4F1F5
```

### Ghost

```text
background: transparent
color: #B8B2BE
```

Buttons should be compact.

Use direct language:

```text
Add Anime
Mark Watched
Continue Watching
Rate
Edit
Share
```

---

# 26. Icons

Use one consistent icon family.

Characteristics:

* simple
* geometric
* compact
* outline-oriented
* consistent stroke weight

Icons should support navigation and information hierarchy.

Do not mix:

```text
outline icons
+
filled icons
+
anime illustrations
+
emoji
```

without a deliberate reason.

---

# 27. Search

Search is a primary interaction.

It should support:

```text
title
character
studio
genre
year
```

Search UI should be visually quiet.

Example:

```text
┌─────────────────────────────────────────┐
│ Search anime...                     ⌕  │
└─────────────────────────────────────────┘
```

Results should prioritize artwork and title.

---

# 28. Discovery

Discovery should feel like browsing a personal media library rather than a generic storefront.

Recommended structure:

```text
Trending
        ↓
Popular
        ↓
Because you watched...
        ↓
Similar to your favorites
        ↓
Genres
```

Anime artwork should provide most of the visual variation.

---

# 29. Motion

Motion should communicate state changes.

Use:

```text
100–160ms
micro interactions

160–240ms
normal transitions

250–400ms
emphasis
```

Good uses:

* progress updates
* card hover
* page transitions
* expanding details
* achievement reveal
* rating changes

Avoid:

* excessive bouncing
* constant animation
* decorative particle systems
* long cinematic transitions

---

# 30. Hover States

Desktop users should receive subtle feedback.

Example:

```text
default
    ↓
slightly lighter surface
    ↓
small elevation
```

Do not dramatically enlarge cards on hover.

Anime artwork may scale by a very small amount:

```text
1.00 → 1.02
```

---

# 31. Empty States

Empty states should remain useful and visually minimal.

Example:

```text
NOT WATCHING ANYTHING

Add an anime to start tracking your progress.

[ Add Anime ]
```

Avoid giant illustrations unless they provide genuine personality.

---

# 32. Loading

Prefer skeleton states matching the actual content layout.

Example:

```text
┌─────────────────────────┐
│ ████████████████████    │
│                         │
│ ███████████             │
│ ███████                 │
│ █████████████████       │
└─────────────────────────┘
```

Do not use generic full-screen spinners for content-heavy pages.

---

# 33. Notifications

Notifications should be concise.

Examples:

```text
Episode marked as watched.
```

```text
Added Frieren to your list.
```

```text
Rating updated.
```

Use the accent for important confirmation.

---

# 34. Copywriting

Tone:

**casual, concise, personal, slightly playful.**

Good:

```text
Continue Watching
```

```text
You've watched 12 episodes this week.
```

```text
New Personal Best
```

```text
You finished 6 anime this month.
```

Avoid corporate language:

```text
Optimize your viewing experience.
```

```text
Media consumption analytics.
```

```text
Content engagement statistics.
```

The application should sound like something made by anime fans, not an enterprise analytics company.

---

# 35. Visual Hierarchy

Every screen should have one obvious focal point.

Priority:

```text
1. Current action / result
2. Primary content
3. Progress
4. Supporting statistics
5. Metadata
```

If everything is emphasized, nothing is emphasized.

---

# 36. Content Density

The UI should be information-dense but comfortable.

Prefer:

```text
many useful pieces of information
+
strong grouping
+
clear hierarchy
```

over:

```text
large empty cards
+
huge typography
+
minimal information
```

This is a tracking application, so users should be able to understand a large amount of information quickly.

---

# 37. Artwork + UI Relationship

The fundamental visual relationship is:

```text
UI = restrained
ART = expressive
DATA = prominent
```

The application should not compete with the anime artwork.

A colorful anime cover should be allowed to be colorful.

The surrounding UI should remain dark and neutral.

---

# 38. Brand Principle

The application should feel like:

> **Letterboxd meets Leetify, built specifically for anime.**

The visual system combines:

```text
media tracking
+
personal identity
+
performance-style statistics
+
achievement systems
+
social sharing
```

without copying either product's proprietary branding.

---

# 39. Final Design Formula

```text
#111016
     +
#17151D
     +
#1D1A23
     +
#FF70A0
     +
MODERN SANS TYPOGRAPHY
     +
COMPACT ANALYTICS
     +
ANIME ARTWORK
     +
PERSONAL ACHIEVEMENTS
     +
WATCHING PROGRESS
     =
DESIGN LANGUAGE
```

## Golden Rule

> **Keep the interface quiet so the content can be loud.**

---

# 40. Accessibility

Accessibility is part of the design system, not a patch on components.

* Text contrast: every text token must meet WCAG AA (4.5:1) on the surface it renders on. Muted text is never used below 12px.
* Icon-only buttons always carry an accessible name (aria-label). Tooltips supplement labels; they never replace them.
* Focus is always visible: a 2px accent outline with offset on `:focus-visible` for every interactive element. Never remove focus outlines.
* Status is never color-only: pair the status dot/icon with readable text (see §12).
* Motion respects `prefers-reduced-motion`: hover lifts, entrance animations, and achievement reveals fall back to opacity-only.

