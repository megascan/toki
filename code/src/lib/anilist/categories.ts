/**
 * What each Browse category is about, for the category hover panel. AniList
 * has no genre descriptions and its tag descriptions are terse, so these are
 * written for Toki (design.md §34: casual, concise). Keyed by the AniList
 * genre / tag name in GENRE_TILES / THEME_TILES; anything missing falls back
 * to AniList's own tag description.
 */
export const CATEGORY_BLURBS: Record<string, string> = {
  // ── Genres ──
  Action:
    "Fights, chases and big set pieces — stories that run on momentum and usually build to a showdown.",
  Adventure:
    "Journeys into the unknown: new places, new companions, and a goal that keeps everyone moving.",
  Comedy:
    "Built to make you laugh — gags, banter, absurd situations and timing, from slapstick to deadpan.",
  Drama:
    "Character-driven stories about relationships, conflict and hard choices, where feelings carry the plot.",
  Fantasy:
    "Worlds with their own rules — magic, mythical creatures, kingdoms and quests beyond our reality.",
  Horror:
    "Made to unsettle: dread, the uncanny, monsters and gore — often more about atmosphere than jump scares.",
  "Mahou Shoujo":
    "Magical girls — heroines who transform to fight evil, from sparkly classics to dark deconstructions.",
  Mecha:
    "Giant robots and the people who pilot them, from super-robot spectacle to grounded military sci-fi.",
  Music:
    "Stories with music at the heart — bands, orchestras and performers chasing the next stage.",
  Mystery:
    "A puzzle at the centre: crimes, secrets or strange events that unravel clue by clue.",
  Psychological:
    "Mind games and inner turmoil — stories that dig into perception, morality and what makes people break.",
  Romance:
    "Love takes centre stage: crushes, confessions, relationships and everything that gets in the way.",
  "Sci-Fi":
    "Future tech, space, AI and science pushed past today — often asking what it does to people.",
  "Slice of Life":
    "Everyday moments, small joys and ordinary routines. Low stakes, high comfort.",
  Sports:
    "Training, teamwork and rivalries on the way to the big match, wherever the court or field is.",
  Supernatural:
    "Ghosts, spirits, curses and powers slipping into an otherwise ordinary world.",
  Thriller:
    "Tension first: danger, deadlines and cat-and-mouse plots that keep you on edge.",

  // ── Themes (AniList tags) ──
  Isekai:
    "Someone is transported, reborn or summoned into another world — often a fantasy one with game-like rules.",
  "Time Manipulation":
    "Time loops, time travel and rewinding fate — stories where the clock itself is the plot device.",
  "Super Power":
    "Characters with abilities beyond human, and what they choose to do with them.",
  Survival:
    "Staying alive against the odds: deadly games, hostile places or a world that wants you gone.",
  Military:
    "Armies, soldiers and war — from tactics and command to the cost of fighting.",
  Cyberpunk:
    "High tech, low life: neon cities, megacorps, cybernetics and the people on society's edges.",
  Space:
    "Set among the stars — spaceships, colonies, distant planets and the vastness in between.",
  "Post-Apocalyptic":
    "After the end of the world: ruins, scarce resources and people rebuilding (or not).",
  Vampire:
    "Bloodsuckers in every form — tragic, terrifying, or just trying to fit in.",
  Detective:
    "A sleuth on the case — investigations, deductions and the satisfying reveal.",
  Crime: "Gangs, heists and the law, told from the wrong side of it.",
  "Martial Arts":
    "Hand-to-hand combat as an art — training, techniques, masters and tournaments.",
  Samurai:
    "Swords, honour and feudal Japan — ronin, duels and the warrior's code.",
  Mythology:
    "Gods, legends and folklore, from Japanese yokai to Norse and Greek myth.",
  Magic:
    "Spells, mages and magic systems — studied at an academy or wielded in battle.",
  "Video Games":
    "Games as the world or the obsession — VRMMOs, esports, or characters stuck inside one.",
  Iyashikei:
    "“Healing” anime: gentle, calming stories meant to soothe — quiet scenery, kindness, no rush.",
  "Coming of Age":
    "Growing up — figuring out who you are and taking the first steps into adulthood.",
  "Found Family":
    "Strangers who become a family by choice — the bonds people build, not the ones they're born with.",
  Revenge:
    "Someone wronged and out for payback — vengeance drives the story, whatever it costs.",
  Tragedy:
    "Loss and heartbreak are the point. Stories that aren't afraid to hurt.",
  School: "Classrooms, clubs, festivals and all the drama of student life.",
  Idol: "Aspiring and working idols — practice, concerts, fans and the pressure behind the smile.",
  Food: "Cooking, eating and the joy of a good meal, usually drawn in mouth-watering detail.",
  Kaiju:
    "Giant monsters — city-crushing creatures and the people trying to stop them.",
  Gore: "Graphic violence and blood, shown in detail. Not for the squeamish.",
  Shounen:
    "Made for teen boys: action, rivalry, friendship and never giving up — home of most battle hits.",
  Seinen:
    "Made for adult men: often darker, more complex or more grown-up in its themes.",
  Shoujo:
    "Made for teen girls: emotions, relationships and romance front and centre.",
  Josei:
    "Made for adult women: realistic relationships, work and life after school.",
};
