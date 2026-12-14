# Consoles: Switch, PlayStation, Xbox

Checked December 2026. Fees, versions and store rules change: follow the links before acting on them.

Steam Deck and handheld PCs are PC: see [platform-pc.md](platform-pc.md). This guide is for Nintendo Switch, PlayStation and Xbox consoles. For engine choice see [languages-and-engines.md](languages-and-engines.md); for phones see [platform-mobile.md](platform-mobile.md); for browsers see [platform-web.md](platform-web.md).

## 1. The honest picture
- Console SDKs, dev kits and documentation are covered by NDAs. A FOSS engine cannot publish console code in a public repo, so no FOSS engine ships a public console backend. Engines that support consoles do it through private, license-gated code.
- You must be an approved developer with each platform holder before you can build, test or submit anything. Approval is not guaranteed, and first-time solo developers are often asked for a shipped game, a pitch or a publisher.
- Plan: build and ship on PC (and mobile if wanted) first. A finished, rated, well-reviewed game is the best application.
- Agent rule: never promise a console release. Tell the person the steps below are applications, not purchases. Never put console SDK files, keys or NDA material in the repo.

## 2. Routes by engine

| Route | What it is | License note | Source |
|---|---|---|---|
| Godot via the Godot Foundation | In December 2026 the Foundation announced that a commercial console porting stack was donated to it. PlayStation 5 and Xbox Series X\|S are the stated first targets; the Foundation is also working on Switch but has set no date. Rollout is sometime in 2027 (transition phase). Export templates and their source are to be MIT; the porting middleware is limited to developers licensed by the console maker. Studios and porting houses contact the Godot Foundation. | FOSS engine; the console parts need platform-holder licenses | https://www.gamingonlinux.com/2026/12/w4-games-donated-console-porting-tech-to-the-godot-engine-foundation-so-its-now-free/ and https://www.gamedeveloper.com/programming/godot-foundation-can-now-do-console-porting-without-going-through-w4 |
| Godot via a third-party porting company | Paid studios port a finished Godot game. Godot's console page lists middleware and porting providers (for example W4 Games, RAWRLAB Games, Seaven Studio, Sickhead Games) and says the list is not exhaustive and not a guarantee of quality. W4 Games stays the recommended enterprise partner for paid support. | Provider work is paid services | https://godotengine.org/consoles/index.html |
| MonoGame | Official docs list Xbox, PlayStation 4/5 and Switch/Switch 2, restricted to registered developers; contact your console account manager for access. (MS-PL license.) | Framework is FOSS; console code is not public | https://docs.monogame.net/articles/getting_started/platforms.html |
| FNA | XNA-compatible FOSS framework (see its license page for terms). The FNA site says it supports Xbox, Nintendo Switch and PlayStation 5 alongside desktop, iOS and tvOS; the console code is not public, so access still needs platform-holder licenses. | FOSS; console access licensed | https://fna-xna.github.io/ |
| Unity or Unreal | The common commercial route. Unity and Unreal are free to start but are not OSI-approved FOSS (Unity is proprietary; Unreal is source-available under its own license). Console modules are unlocked after you are approved by the platform holder. Check each engine's current pricing page. | Not FOSS | https://unity.com/products and https://www.unrealengine.com/en-US/license |
| Bevy, raylib, SDL, libGDX | No public console support. Private ports exist only inside licensed studios. | FOSS | n/a |

Agent decision: if consoles are a real goal and the engine is not yet chosen, say plainly that Godot (with the new Foundation route or a porting company), or Unity/Unreal, are the practical choices. If the game is nearly done in another FOSS stack, a paid porting studio is the usual path.

## 3. How to apply
Do these only after a playable PC build exists and the person has a business identity (individual or company) and a store page or trailer.

### Nintendo
1. Register on the Nintendo Developer Portal and create an account (Organization or Individual profile). https://developer.nintendo.com/
2. Apply for developer approval; once approved you request development hardware and SDK access.
3. Public cost: Nintendo said Switch kits would cost about 50,000 yen, roughly US$440 (2017 press figure; current Switch 2 kit pricing is not public).

### PlayStation
1. Apply at PlayStation Partners. https://partners.playstation.net/
2. Submit forms, sign an NDA, and wait for approval; then request dev or test kits. Kit pricing is not public.

### Xbox
- ID@Xbox is the independent program. Microsoft states there is no fee to apply, to submit to certification, or to publish and update; there may be a small one-time cost for Partner Center access. Approved concepts can receive dev kits. Plan on weeks, not days, before an Xbox dev environment is ready. https://developer.microsoft.com/games/publish
- Apply with an organization account, not a personal one (per the same page).
- Xbox on PC and Microsoft Store: you can publish PC games to the Microsoft Store through Partner Center without a console deal. Registration is free through the new flow that starts at https://storedeveloper.microsoft.com (individual and company); other entry points show the legacy flow, which may charge a fee. Company accounts verify with a D-U-N-S number or business documents. See https://learn.microsoft.com/en-us/windows/apps/get-started/sign-up before paying. Treat this as a PC route ([platform-pc.md](platform-pc.md)).
- Xbox publishing steps: https://learn.microsoft.com/en-us/gaming/game-publishing/ (archive; current docs are at https://docs.xbox.com/)

## 4. Ratings and certification (one line each)
- IARC: free questionnaire-based rating system used by Google Play, some console and PC stores; the output maps to ESRB, PEGI, USK and others. https://www.globalratings.com/
- ESRB: North America ratings board; for digital games the rating usually comes through IARC or the platform's submission form. https://www.esrb.org/
- PEGI: European ratings, also via IARC or the platform. https://pegi.info/
- Nintendo lotcheck: Nintendo's submission check of your build against its technical and content rules before release.
- PlayStation TRC: Sony's Technical Requirements Checklist that the build must pass.
- Xbox XR: Xbox Requirements that the build must pass in certification.
Fail items are often about suspend/resume, controller disconnect, save data, user switching, trophies or achievements, and text and legal screens. Design for them now.

## 5. Make a later port easy (do this from day one)
1. No platform-specific code in game logic. Keep rules, state and simulation in plain code with no calls to a store or OS; put platform calls behind one small interface (saves, achievements, user, storage, input, store).
2. Controller first. Every action reachable with a gamepad; keyboard, mouse and touch are extras. Use the engine's input action map, never raw key checks. Show button prompts that can change by controller type.
3. Resolution-independent UI. Anchor layouts, scale text, respect safe areas, test at 720p handheld and 4K TV, 16:9 and ultrawide.
4. No web-only features. No browser storage, JS bridge, WebGL-only effects, or reliance on the network being always on. No downloading or running code at runtime.
5. Handle suspend/resume, controller loss, no mouse cursor, and quick save without a quit button (console titles often must not offer "Exit").
6. Keep memory and load times low; target a modest handheld spec (Switch-class). Avoid per-frame allocations and huge textures.
7. Keep content and text external and localizable; stay clear of unlicensed music, fonts and middleware, since platform holders check licenses.
8. Single-threaded fallbacks: avoid depending on desktop-only threading or native plugins that cannot be rebuilt for other CPUs.
9. Choose middleware (audio, video, physics, online) that already lists console support.
10. Keep a clean ownership record: art, music and code licenses in the repo (a CREDITS file and license list), because certification asks.

## 6. Order of work (agent plan)
1. Ship the PC release first ([platform-pc.md](platform-pc.md)); collect reviews and sales.
2. Pass the checklist in section 5; keep a short "console readiness" note in the repo.
3. Pick a route from section 2 and apply in section 3.
4. If accepted, request kits, then follow the platform's private docs (not in this repo).
5. Get rated (section 4) and complete certification before release.

## References
- Godot console page: https://godotengine.org/consoles/index.html
- Godot Foundation console news: https://www.gamedeveloper.com/programming/godot-foundation-can-now-do-console-porting-without-going-through-w4
- MonoGame platforms: https://docs.monogame.net/articles/getting_started/platforms.html
- ID@Xbox: https://developer.microsoft.com/games/publish
- Microsoft Store sign-up: https://learn.microsoft.com/en-us/windows/apps/get-started/sign-up
- Nintendo Developer Portal: https://developer.nintendo.com/
- PlayStation Partners: https://partners.playstation.net/
- Older Switch kit price (2017, about US$440): https://gamedeveloper.com/game-platforms/nintendo-switch-dev-kits-could-run-as-low-as-440
