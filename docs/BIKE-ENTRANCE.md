# Bike entrance

The buddy rides in on a red V-twin motorcycle, parks it, takes the helmet off, gets off and asks the question standing next to
the bike. After the answer they get back on and ride away. It is the only entrance: the walk, umbrella drop and peek
choices and the `entrance` setting are gone.

## Story

| Beat | Time | What happens |
|---|---|---|
| Off screen | ~0.5 s | The engine is heard first, then headlight glow at the edge. |
| Ride in | ~2 s | Bursts in from the same edge the walk-in uses and brakes hard: fork dives, rear tyre chirps, tyre smoke rolls forward past the bike. |
| Stop | ~1 s | Boots plant, chassis rebounds once. Uneven V-twin idle, exhaust puffs, one throttle blip, engine off. Stillness while the smoke drifts by. |
| Park | ~1 s | Kickstand down, bike leans onto it, bars fall to the lock. |
| Helmet | ~2 s | Visor flips up, both hands lift the helmet off, the head shakes free, and the helmet is set on the tank, turned toward the user. It stays there while he asks. |
| Dismount | ~2.4 s | Leg over the rear fender, pats the helmet, three heel-to-toe steps to the rear wheel with the hips, chest and arms trailing, a hand through the hair, turns to the user. |
| Ask | - | Existing flow: present, chime, wave, bubble with the configured text only. The bike stays parked behind. |
| React | - | Existing reactions (drink, cheer, sad, ...), next to the bike. |
| Remount | ~7.5 s | Walks back, taps the helmet, leg over, helmet on, stand up, starter cranks, engine catches, looks at the user with the visor up and waves goodbye with the left hand, visor down, blip. |
| Ride off | ~2.7 s | Burnout launch and straight on across the desktop, out through the opposite edge, eyes on the road and both hands on the bars. The smoke hangs where it was made and thins out. Sad answer: gentle pull-away, head low, no wheelspin. |

Reduced motion, the 2D fallback buddy, and a bike that fails to load all use the calm walk-in instead.
With the default side (right) the bike travels right to left, so the kickstand side faces the user and the dismount is the
natural left-hand one. For side left everything is mirrored, so the rider always ends in front of the bike, at the spot
where the walk-in would stand.

Small things: puffs from the mufflers in time with the idle, a last wisp after the engine is cut, the brake light, and a
short wheelie on the visit that completes the daily goal.

## Look

- **Bike**: a blacked-out American roadster at real size (wheelbase 1.515 m, 19 inch front and 16 inch
  rear wheel, 2.185 m long). Small peanut tank in deep metallic red, black 45 degree V-twin with
  machined fin edges, round black air cleaner, drilled black exhaust shields over two staggered mufflers, fork gaiters,
  black 9-spoke cast wheels, chopped fenders, tuck-and-roll solo saddle, low bars, mid-mounted pegs, twin rear shocks,
  side-mounted plate.
- **No maker's name, logo or tank graphic.** Nudgi is public and redistributed, so the tank is lettered with the user's own
  name (`NUDGI` without one), painted at runtime.
- **Rider gear** works on any supported avatar: full-face helmet with a see-through visor (model), black leather jacket, gloves and
  boots (shells grown from the avatar's own skinned mesh at runtime, so they fit and bend with it).

## Contracts

### `src/renderer/shared/avatars/models/bike.glb` (built by `scripts/build-bike.py`)

Metres, glTF axes: +Y up, **+Z forward, +X = the rider's left**. One root node: `bike`. No cameras, lights,
animations or skins. At most 110k triangles, 4 MB, ~25 draw calls (join by material within each moving part).
Material names start with `bike_` / `gear_`.

`bike` origin = ground, on the centreline, directly below the rider's hips. Wheels touch y = 0.

| Node | Parent | Purpose, target position (x, y, z) |
|---|---|---|
| `body` | `bike` | everything that does not move on its own |
| `wheel_rear` | `bike` | origin on the axle (0, 0.323, -0.44); local X = axle; spins about X |
| `steer` | `bike` | origin on the steering head; **local +Y = steering axis**; turns about it. Fork, front fender, headlight, bars, mirrors |
| `wheel_front` | `steer` | origin on the axle (0, 0.331, 1.075); spins about X |
| `kickstand` | `bike` | origin on its pivot, rest = folded back; extras `deployDeg` = rotation about local X that puts it down |
| `seat` (empty) | `bike` | top of the saddle under the hips (0, 0.735, 0) |
| `grip_l`, `grip_r` (empties) | `steer` | centre of each grip (+-0.38, 1.03, 0.50); local +X = along the grip, pointing outboard |
| `board_l`, `board_r` (empties) | `bike` | top of each foot peg, under the arch of the boot (+-0.26, 0.33, 0.20) |
| `exhaust_1`, `exhaust_2` (empties) | `bike` | outlet centres |
| `tank_name_l`, `tank_name_r` | `body` | lettering patches on the tank sides, UV 0..1, extras `aspect`; material `bike_tank_name` |
| `helmet_rest` (empty) | `bike` | contact point on the tank top where the helmet stands, local +Y = surface normal |

`bike` extras: `wheelR` `[front, rear]`, `noseZ`, `tailZ` (overall extents), `leanDeg` (lean onto the stand, toward +X).
`bike_headlight` and `bike_taillight` are emissive materials the app can dim.

### `src/renderer/shared/avatars/models/helmet.glb` (built by `scripts/build-helmet.py`)

Root `helmet`: origin = midpoint between the ears, +Z = face; extras `baseY` (plane it stands on), `gripL`, `gripR` (where
the hands hold it). Child `visor`: turns about local X, extras `openDeg`. At most 14k triangles, 700 KB. Sized for a head
with ears at x = +-0.094; the app scales it for wider heads (Kai: +-0.12). Without this file the buddy rides bareheaded.

### Avatar API (`avatar-3d.js`, passed through by `avatar-engine.js`)

| Member | Behaviour |
|---|---|
| `mountBike({ dir, name })` -> `Promise<boolean>` | loads the bike once, seats the buddy in riding pose with gear on, facing `dir`, settled and ready to be shown. `false` when unavailable (2D, load failure) |
| `rideTo(x, { from: 'cruise'\|'stop', to: 'stop'\|'cruise', ms, wheelie })` -> `Promise<boolean>` | rides so that `av.x` reaches `x`; wheel spin, fork, rider sway and feet follow the actual motion |
| `play('park')` | stand, helmet off, dismount, step clear, face the user; the reminder's prop appears in the hand |
| `play('remount')` | the reverse, ends seated with the engine running, feet down |
| `bikeReach` | `{ nose, tail }` px from the avatar box centre to the ends of the bike |
| `bike` | `null` \| `'riding'` \| `'parked'` |
| `stop()` | also removes bike and gear |
| `smoking` | true while any smoke is still visible |
| event `bike` | `{ type: 'start' \| 'rpm' \| 'brake' \| 'chirp' \| 'stop' \| 'blip' \| 'cut' \| 'stand' \| 'helmet' \| 'launch', rpm?: 0..1, crank?: boolean }` for sound |

While parked, `av.x` still means the bike's spot; the buddy stands beside it through a root offset in metres, so the bike
never moves on screen. `anchor()`, `hitTest()` and effects follow the buddy as usual.

### Smoke (`smoke.js`)

Tyre and exhaust smoke is drawn on the stage (one 2D canvas behind the buddy, one in front), not in the buddy's WebGL
canvas, so a cloud stays in place when the bike leaves it behind.

### Director (`overlay.js`)

Motions: `ride-in`, `park`, later `remount`, `ride-off`. If `mountBike` or `rideTo` resolves `false`
the visit continues as a walk-in or walk-off, so a broken GPU never costs a reminder.

### Sound (`sound.js`)

`engine.update({ rpm, pan })` starts and steers a synthesized V-twin loop (uneven 315/405 degree firing), `engine.away(ms)`
lets it recede with a slight pitch drop, `engine.off()` cuts it. One-shots: `starter`, `brake`, `chirp`, `launch`,
`kickstand`, `visor`, `clunk`. All obey the sound setting and volume; nothing is sampled.

## Verify

```powershell
npm test
node_modules\.bin\electron.cmd scripts/capture-motion.cjs scripts/scenarios/ride.js output/ride
node_modules\.bin\electron.cmd scripts/verify-entrances.cjs
```
