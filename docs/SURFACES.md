# Surfaces

<!-- generated: node scripts/anti-slop/check-surfaces.mjs --write -->

One row per user-facing entry point. A capability owns exactly one surface.

| Capability | Surface | What it does |
|---|---|---|
| `collab.element-bar` | `NOTE_DRAWER_BODY_B` | element toolbar and CSS editor page script |
| `collab.note` | `NOTE_DRAWER_BODY_A` | note drawer page script |
| `collab.overlay` | `OVERLAY_BODY_A` | collaboration overlay modes, toast and thread |
| `collab.picker` | `PICKER_BODY` | element picker page script |
| `cortex.panel` | `initCortexPanel` | cortex panel |
| `deck.decisions` | `initDecisions` | decision mirror |
| `deck.navigate` | `initNavBar` | URL bar, suggestions, history, zoom |
| `deck.sidebar` | `initSidebar` | sidebar modes, orb, collaboration |
| `deck.tabs` | `initTabs` | browser tab strip |
| `deck.telemetry` | `initHud` | HUD feeds, construct, harvest |
| `deck.trail` | `initTrail` | ghost-cursor canvas |
| `deck.webstate` | `initWebState` | breadcrumbs and storage display |
| `handoff.banner` | `hilBannerScript` | banner injected into a foreign page |
| `handoff.toast` | `initHil` | hand-off toast in the renderer |
| `menu.popup` | `bootMenuPopup` | native menu popup window |
| `recording.panel` | `initRecordingPanel` | timelapse panel |
| `research.panel` | `initResearchPanel` | research panel |
| `settings.connections` | `initConnectPanel` | settings tab: connections |
| `settings.decision` | `initJevSettings` | settings tab: decision model |
| `settings.input` | `initInputSettings` | settings tab: input |
| `settings.media` | `initMediaPanel` | settings tab: media |
| `settings.open` | `initSettingsModal` | the settings dialog |
| `settings.remote` | `initRemotePanel` | settings tab: remote |
| `settings.research` | `initResearchSettings` | settings tab: research |
| `settings.shadowwalk` | `initShadowWalkSettings` | settings tab: shadow walk |
| `settings.wrap-auth` | `initWrapAuth` | settings tab: wrapper auth |
| `settings.wrap-secrets` | `initWrapSecrets` | settings tab: wrapper secrets |
| `settings.wrappers` | `initWrapWrappers` | settings tab: wrapper editor |
| `tools.panel` | `initToolsPanel` | tools panel |
| `update.banner` | `initUpdateBanner` | update banner |
| `viewport.controls` | `initViewportControls` | viewport header controls |

Find one before building one: `node scripts/anti-slop/check-surfaces.mjs --find "<job>"`.

