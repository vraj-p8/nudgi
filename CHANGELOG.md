# Changelog

All notable changes to Nudgi are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [1.4.1] - 2026-12-16

### Added
- Build setting for imported avatars: as imported, fuller or broad. It widens the body and clothes, never the face or hands.
- Trousers setting for imported avatars: as imported, straight or baggy. It recuts the avatar's own trousers.

### Changed
- Getting off the bike and walking back to it now look natural: a pat on the helmet, full heel-to-toe steps with the hips,
  chest and arms following, a hand through the hair, then a relaxed stance. A disappointed buddy keeps it plain.

### Removed
- The rain cloud, lightning and thunder after repeated "later" answers.
- Buddies no longer turn their face toward the mouse pointer.

## [1.4.0] - 2026-12-16

### Added
- Bike entrance: your buddy rides in on a red V-twin motorcycle in helmet, leather jacket, gloves and boots, brakes hard,
  parks it on the side stand, takes the helmet off, gets off and asks the question next to the bike. After your answer
  they put the helmet back on, wave goodbye from the saddle and ride out across the desktop. Smoke comes from the
  tyres and the exhaust, and the tank carries your name from settings. It works with Kai and imported avatars, on both
  sides and at every size. See [docs/BIKE-ENTRANCE.md](docs/BIKE-ENTRANCE.md).
- Engine, starter, tyre, brake and side stand sounds for the ride, synthesized like the rest and covered by the sound setting.
- `scripts/capture-motion.cjs` renders frame-stepped contact sheets of any 3D motion in a hidden window.

### Changed
- Every visit now arrives by motorcycle. It replaces the walk, drop and peek entrances. Reduced motion, 2D buddies and PCs
  that cannot show the bike get a calm walk instead.
- Reaching the daily goal ends with a small wheelie on the way out.

### Removed
- The Entrance setting, the umbrella drop and throw, and the peek. Saved settings from older versions load as before.

## [1.3.0] - 2026-10-13

### Added
- Home with a live buddy and speech bubble, safe practice answers, desktop demos, next check-in and daily progress.
- Quick controls for your name, 30/45/60/90 minute intervals and active hours. Existing words, weekdays and other
  reminder details are preserved; fixed-time schedules stay in the full editor.
- Windows fullscreen and presentation protection for scheduled reminders, with an honest detection status and
  manual pause fallback. Manual demos and summons remain available.
- Focus-monitor unit checks and an isolated Electron verifier for Home, persistence and demo isolation.

### Changed
- Normal launches open Home. All reminder, buddy, general and statistics tools remain in the sidebar.
- Kai has adult proportions, a smaller face, a defined nose and jaw, and a clean short quiff. The original
  procedural rig and supported reminder actions are preserved.
- Visits have a brief edge reveal, arrival cue, greeting, quiet waiting gesture and quicker farewell.
  The same sequence works with imported avatars; reduced motion uses a calm walk instead of an umbrella drop.

### Fixed
- The free hand shares gesture twist with the forearm, reducing unnatural wrist bending while preserving the
  bottle hand's grip. Both bundled Kai and imported avatars use the same fix.
- Avatar imports validate the complete rig and embedded model data, confirm a live render before selection, and
  restore the previous model when a preview fails. Loading, cancellation and errors have visible feedback.
- Reminders held in the queue are checked again against active hours and schedule edits before appearing.

## [1.2.2] - 2026-10-06

### Fixed
- From the second reminder after the app started, clicking YES, Remind me later or × did nothing and the reminder
  timed out. The overlay disabled Chromium's background throttling, which left its input window hidden after the
  overlay was shown again, so Windows sent clicks to a window that discarded them.
- Hovering the bubble could switch the overlay back to click-through for a moment, so a quick click could land on the
  window underneath. The buddy also no longer loses track of the cursor after every move.

### Added
- `scripts/verify-click.cjs`, an end-to-end check that hovers and clicks the bubble with real mouse input across
  consecutive reminders.

## [1.2.1] - 2026-10-05

### Changed
- README rewritten with install, usage, development and architecture sections, badges and a fresh screenshot of
  3D Kai in settings.
- Added CHANGELOG, CONTRIBUTING, CODE_OF_CONDUCT, SECURITY and issue / pull request templates.
- Documentation, in-app text and comments use plain hyphens instead of em and en dashes.
- Docs describe 3D Kai as the default and the SVG rig as the fallback.

## [1.2.0] - 2026-10-05

### Added
- 3D Kai, built and rigged in Blender (`scripts/build-kai.py`), animated by the same procedural engine as
  imported avatars: profile walk, turn to face you, drink, cheer and umbrella throw.
- Automatic fallback to the 2D Kai rig when WebGL or the model is unavailable.
- The buddy colour setting tints 3D Kai's hoodie.

### Changed
- The 3D engine reads per-model height and anchors from glTF extras and caches one template per model.
- Sneakers rebuilt with laces, swooshes, toe spring and a sock.

## [1.1.2] - 2026-10-05

### Fixed
- An imported 3D avatar introduced itself as "Me"; it now says "your 3D twin".
- Past the daily goal the meter clamped to the goal (8 / 8) and replayed the celebration; it now shows the
  true count (9 / 8) with full pips.

### Added
- `scripts/audit.cjs`, an end-to-end functional audit of the real app in an isolated profile.

## [1.1.1] - 2026-10-05

### Added
- 2D Kai has jointed legs (knee and ankle IK with heel strike and toe-off), wrist follow-through and the
  ballistic umbrella throw after the drop entrance.
- Animated README preview.

### Fixed
- The 3D celebration briefly snapped both arms into a T-pose.

## [1.1.0] - 2026-10-05

First public Windows release: editable reminders with schedules, snooze and goals, Kai, local 3D avatar import,
tray controls, summon hotkey, entrances, sounds and voice.

[1.4.1]: https://github.com/vraj-p8/nudgi/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/vraj-p8/nudgi/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/vraj-p8/nudgi/compare/v1.2.2...v1.3.0
[1.2.2]: https://github.com/vraj-p8/nudgi/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/vraj-p8/nudgi/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/vraj-p8/nudgi/compare/v1.1.2...v1.2.0
[1.1.2]: https://github.com/vraj-p8/nudgi/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/vraj-p8/nudgi/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/vraj-p8/nudgi/releases/tag/v1.1.0
