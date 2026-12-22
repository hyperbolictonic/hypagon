# Affordances

<!-- generated: node scripts/anti-slop/check-affordances.mjs --write -->

One row per interaction. A capability owns exactly one implementation.

| Capability | Owner | What it does |
|---|---|---|
| `collab.note-drag` | `main/collaboration/assets/note-drawer-a.ts` | drag the note drawer by its header |
| `deck.decision-tab` | `renderer/deck/decisions.ts` | prepend the Decisions tab to the deck tablist |
| `deck.orb-drag` | `renderer/deck/sidebar.ts` | drag the orb to dock it |

Declare one with `@affordance <capability> - <summary>` on the component that
implements the gesture. Find one before building one:
`node scripts/anti-slop/check-affordances.mjs --candidates`.
