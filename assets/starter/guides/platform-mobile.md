# Mobile: iOS and Android

Checked December 2026. Fees, versions and store rules change: follow the links before acting on them.

Read this when the game must ship on phones or tablets. For the engine choice itself, use [languages-and-engines.md](languages-and-engines.md) first; for Steam Deck and desktop, see [platform-pc.md](platform-pc.md); for a browser build to wrap, see [platform-web.md](platform-web.md); for agent setup, see [agent-routing.md](agent-routing.md). Everything marked "unverified" below is something the research could not confirm on an official page: check it before you tell the person.

## 1. Decide the route

| Situation | Route |
|---|---|
| Person has no Mac, wants iOS | Not possible to build or sign iOS without a Mac with Xcode. Options: a borrowed or cloud Mac, or ship Android first. |
| Game is already a web game (HTML5/JS) | Wrap it with Capacitor (section 3). Fastest, but check performance on a mid-range phone. |
| Starting new, 2D or 3D, person wants an editor | Godot (section 2). Best-supported FOSS route to both stores. |
| Person knows C# | MonoGame, or Godot with C# (iOS C# export is experimental in Godot 4, see Godot iOS doc). |
| Person knows Java/Kotlin | libGDX. |
| Person knows Rust or C/C++ | Bevy (Rust), or raylib/SDL (C). Expect more manual native setup. |

Agent rule: default to Godot for a first game unless the person already has code in another stack.

## 2. FOSS engines and what each needs

| Engine | License | Android | iOS | Needs | Notes |
|---|---|---|---|---|---|
| Godot 4 | MIT | Yes, APK and AAB | Yes, exports an Xcode project | Android: JDK 17 (newer works), Android SDK (platform-tools, build-tools 36.1.0, platform android-36, command-line tools, NDK, CMake: the current doc's `android sdk install` line lists them), export templates matching the editor version. iOS: Mac, Xcode, Apple Developer Team ID, bundle ID | Most turnkey. iOS simulator supports only the Compatibility renderer. |
| MonoGame | MS-PL | Yes | Yes | .NET SDK with the MAUI workload, Android SDK and JDK (docs list Java 11 JDK and Android SDK 31; check for newer), Mac with Xcode for iOS | Code-only framework, no editor. Docs list consoles too, but those are for registered developers only (see [platform-console.md](platform-console.md)). |
| libGDX | Apache-2.0 | Yes, standard Android SDK | Yes, via the RoboVM-based backend (MobiVM fork is the maintained path) | JDK, Android SDK, Mac and Xcode for iOS | Older articles mention Multi-OS Engine: treat as outdated, check the libGDX wiki. |
| Bevy | MIT or Apache-2.0 | Usable, GameActivity backend by default | Usable | Rust, Android NDK/SDK, Xcode | Pre-1.0, APIs change between releases. Community tools (cargo-apk) cannot make AAB; use a Gradle or xbuild/cargo-ndk flow. Verify against the mobile example in your Bevy version. |
| raylib | zlib | Yes, via Android build files in the repo | Community and manual | Android NDK/SDK, or Xcode | Thin C library: you own the app shell. Check the raylib wiki for the current Android steps. |
| SDL3 | zlib | Yes | Yes | Android Studio/NDK, Xcode | Library, not an engine. Docs ship README files per platform in the source tree. |
| Capacitor | MIT | Yes | Yes | Node, Android Studio, Xcode on a Mac | Wraps a web game in a native shell (section 3). |

Not FOSS, mention only if the person asks: Unity, GameMaker and Defold export to mobile but are not OSI-approved licenses. Unity and GameMaker are proprietary; Defold uses its own source-available license. Check each license page before recommending.

### Godot steps (Android)
1. Install Godot, then Editor > Manage Export Templates (templates must match the editor version).
2. Install JDK 17 and the Android SDK components listed in the Godot Android doc; set both paths in Editor Settings > Export > Android.
3. Project > Setup Android Build... (the doc's path for SDK setup; AAB export needs a Gradle build setup, see the Godot Android doc).
4. Project > Export > add Android. Choose APK for local testing, AAB for Google Play. Set a unique package name.
5. Create a release keystore once, keep it out of git, back it up. Command: `keytool -v -genkey -keystore release.keystore -alias game -keyalg RSA -validity 10000`, then set Release, Release User and Release Password in the export preset and uncheck Export With Debug. Use only letters and digits in passwords.
6. Check the target SDK in the export preset or Gradle build against section 5 before upload.

### Godot steps (iOS)
1. On a Mac, install Xcode and sign in with an Apple ID.
2. Project > Export > add iOS. Fill App Store Team ID (10 characters) and the bundle identifier (both required).
3. Export Project to an empty folder. This writes an Xcode project.
4. Open it in Xcode, set signing, run on a device, then Product > Archive for the App Store.
5. Re-export after each Godot change.

Sources: Godot Android doc https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_android.html ; Godot iOS doc https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_ios.html ; MonoGame platforms https://docs.monogame.net/articles/getting_started/platforms.html ; Capacitor https://capacitorjs.com/docs/getting-started ; Bevy mobile status (cheatbook, dated) https://bevy-cheatbook.github.io/platforms.html .

## 3. Wrap a web game with Capacitor
1. `npm i @capacitor/core @capacitor/android @capacitor/ios && npm i -D @capacitor/cli`
2. `npx cap init` then set `webDir` to the built game folder.
3. `npx cap add android` and `npx cap add ios` (iOS needs a Mac).
4. After each web build: `npx cap sync`, then `npx cap open android` or `npx cap open ios` to build and sign in the native IDE.
5. Test audio unlock, touch input and frame rate on a real mid-range device.

Docs: https://capacitorjs.com/docs/getting-started

## 4. Mobile design checklist (brief)
- Touch first: tap targets at least 44 pt (iOS) / 48 dp (Android); no hover; no right click; add on-screen controls or gestures. Support gamepads as optional.
- Screen sizes: design for portrait or landscape deliberately and lock it in the manifest. Handle notches and safe areas, aspect ratios beyond 16:9, tablets and foldables. See https://developer.android.com/games and https://developer.apple.com/design/human-interface-guidelines/designing-for-ios.
- Pause on app background; save state often (the OS kills apps without warning).
- Keep downloads small; Google Play base AAB size limits apply, check the Play Console docs.
- In-app purchase rules: digital goods and unlocks sold in the app must use Apple in-app purchase on iOS and Google Play Billing on Android, with store commission. Rules for external payment links vary by region and have been changing in court rulings: read the current guidelines before adding any non-store payment. Ads and analytics SDKs must be declared in the privacy forms below.
  - Apple: https://developer.apple.com/app-store/review/guidelines/#in-app-purchase
  - Google: https://support.google.com/googleplay/android-developer/answer/9858738
- Children: a game aimed at under-13s triggers extra rules (Apple Kids category, Google Families policy). Avoid unless planned.

## 5. Publish: Google Play
Official hub: https://play.google.com/console and help https://support.google.com/googleplay/android-developer

1. Create a developer account. One-time fee US$25, age 18 or older, government ID may be requested ( https://support.google.com/googleplay/android-developer/answer/6112435 ).
2. Choose account type. Personal accounts created after November 13, 2023 must run a closed test with at least 12 testers opted in for 14 consecutive days, then apply for production access in the Dashboard (review usually seven days or fewer). Organization accounts are generally exempt but need a D-U-N-S number (unverified third-party detail). Source: https://support.google.com/googleplay/android-developer/answer/14151465
   - Agent plan: start the closed test as early as possible; the clock is the longest step. Do not buy testers: use friends, family, or a community; engagement matters.
3. Create the app in Play Console. Enable Play App Signing (default for new apps) and upload an Android App Bundle (AAB). Keep the upload key safe.
4. Target API level: from August 31, 2026, new apps and updates must target Android 16 (API level 36) or higher (an extension to November 1, 2026 was offered and has passed). Existing apps: API 35 or higher to stay visible to new users on newer Android. Source: https://developer.android.com/google/play/requirements/target-sdk . Confirm the live figure in Play Console before upload; this changes each year.
5. Fill the store listing: icon 512x512, feature graphic 1024x500, screenshots, short and full description.
6. Complete App content: privacy policy URL (required), Data safety form (what the game and every SDK collects; internal-testing-only apps are exempt), ads declaration, target audience, and the content rating questionnaire (IARC based, gives ESRB, PEGI and others). Data safety: https://support.google.com/googleplay/android-developer/answer/10787469
7. Upload the AAB to a closed test track first, then production. Roll out in stages.
8. Pass pre-launch report issues (crashes) if shown.

## 6. Publish: Apple App Store
Official hubs: https://developer.apple.com/programs/ and https://developer.apple.com/help/app-store-connect

1. Enroll in the Apple Developer Program: US$99 per membership year (fee waivers for some nonprofits, schools, governments). Source: https://developer.apple.com/programs/whats-included/
2. Needs a Mac with current Xcode. Since April 28, 2026, uploads must be built with Xcode 26 or later (iOS 26 SDK). Source: https://developer.apple.com/news/upcoming-requirements/
3. In the developer account: register the bundle ID (App ID). Xcode "Automatically manage signing" creates certificates and provisioning profiles; manual route is certificates plus profiles in the account portal.
4. In App Store Connect: create the app record (name, bundle ID, SKU, primary language).
5. Privacy: complete App Privacy details (the nutrition labels) and give a privacy policy URL. Declare data from all third-party SDKs. Source: https://developer.apple.com/support/app-privacy-on-the-app-store
6. Privacy manifest: include a `PrivacyInfo.xcprivacy` file declaring required-reason API use and collected data. Apple sends ITMS-91061 style rejections for SDKs missing manifests. Check Apple's doc on privacy manifests before upload: https://developer.apple.com/documentation/bundleresources/privacy-manifest-files . Godot and other engines ship manifests in recent versions: use a current release.
7. Age rating: answer the updated age-rating questionnaire in App Store Connect. Source: https://developer.apple.com/news/upcoming-requirements?id=07242025a
8. Archive in Xcode (Product > Archive) and upload to App Store Connect (Organizer > Distribute App).
9. TestFlight: internal testers need no review; external testers get a beta review of the first build. Use it to test before submission. Docs: https://developer.apple.com/testflight/
10. Add screenshots for the required device sizes, description, keywords, support URL, review notes (give a demo account if sign-in exists), then Submit for Review.
11. Read the App Review Guidelines first; common game rejections are crashes, placeholder content, broken links, missing privacy items, and misleading metadata: https://developer.apple.com/app-store/review/guidelines/

## 7. Publish: F-Droid (FOSS games, Android only)
F-Droid is a catalog of apps built from source by its own servers. Source: https://f-droid.org/en/docs/Inclusion_Policy/
1. The game and all dependencies must be FOSS. Proprietary SDKs (Google Play Services, Firebase, Crashlytics, ad and tracking SDKs) are not allowed; some non-free items get "Anti-Features" labels instead.
2. Build must work from public source with a FOSS toolchain; dependencies should be built from source; prebuilt binaries are accepted only from trusted sources (such as Debian main or certain Maven repositories) and must still be freely licensed.
3. Use a unique application ID and tag releases in git (`v1.0.0`).
4. Submit a merge request with a metadata file to the fdroiddata repository (guide: https://f-droid.org/en/docs/Submitting_to_F-Droid_Quick_Start_Guide/ ). Expect review rounds.
5. Godot builds need extra care to be reproducible from source on F-Droid; check the F-Droid and Godot forums for the current method before promising this route.

## 8. Order of work (agent plan)
1. Get desktop or web build working with touch-friendly input.
2. Build an Android APK and run it on a real phone.
3. Start the Google Play account and closed test early (14-day clock).
4. Add privacy policy page (free static page is enough) and list every SDK.
5. If iOS is wanted, secure Mac access and enroll in Apple Developer Program (enrollment can take days).
6. Ship Android, then iOS. Keep keystores and certificates out of git.

## References
- Google Play account fee: https://support.google.com/googleplay/android-developer/answer/6112435
- Closed testing rule: https://support.google.com/googleplay/android-developer/answer/14151465
- Target API: https://developer.android.com/google/play/requirements/target-sdk
- Data safety: https://support.google.com/googleplay/android-developer/answer/10787469
- Apple program: https://developer.apple.com/programs/whats-included/
- Apple SDK minimums: https://developer.apple.com/news/upcoming-requirements/
- Apple privacy details: https://developer.apple.com/support/app-privacy-on-the-app-store
- Godot: https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_android.html
- MonoGame: https://docs.monogame.net/articles/getting_started/platforms.html
- Capacitor: https://capacitorjs.com/docs/getting-started
- F-Droid: https://f-droid.org/en/docs/Inclusion_Policy/
