---
name: animation
description: Before making or planning any frame-by-frame animation (walk, run, stop, turn, breathing, typing) - pieces on a skeleton, mesh warp, motion blur, facing left, and what to do when the repo has no program for it.
---

# Frame-by-frame animation

General craft, for any repo. Which technique suits which movement, and how to write the prompt for a piece: the skill `fox-art:technique`. Only the session of an art ticket makes the animation; a planner or a plain chat uses this to choose the technique and talk the spec over.

Everything here was done on side-view humanoid characters in flat style, unless it says otherwise. What failed and what was never tried is marked as such.

## First: does the repo have the program?

Pieces on a skeleton, a mesh warp and a finished picture with moving pieces are put together by a program that belongs to the repo. This skill brings none. The repo's art documents (its AGENTS.md leads to them) say where it is, how to run it, which pieces there are and their numbers. Read them before you go on.

**The documents describe such a program:** use it, without asking first. That they have not done this movement yet is no reason to stop. A piece that is missing, or has to look different, comes from `"$FOX_RUNNER_BIN" ticket draw` (art ticket only), never from code.

**They describe none**, and the animation needs one (a walk, a run, breathing, anything but the exception below): do not write one (unless building that program is what your ticket itself asks for), and do not fall back to drawing every cell, which was tried and failed.

- Art ticket: report it with `"$FOX_RUNNER_BIN" ticket blocker` (the repo has no program that puts pieces together or warps a picture, so this animation cannot be made), and stop. Draw no pieces first.
- Planner or plain chat: tell the owner while you talk the spec over, before you record any draft: the animation cannot be made in this repo until it has such a program. Let the owner decide what to do.

The exception: a few cells that differ in one place only, such as a blink, need no program; draw them by editing the existing picture.

## Pieces on a skeleton

Each part of the body is one drawing. The program turns and bends these along a skeleton and writes out the cells, so every cell uses the same pieces and the face and clothes cannot change.

Order of work:

1. Look at the reference image. For a side view you also need a side view of the same character as a base, so that all pieces have the same angle.
2. Pieces: use the ones the repo has. Have only missing ones drawn, one at a time.
3. Cut out the background, with the edge pixels brought back to the line colour. Look at it enlarged on a dark ground. Measure each piece's joints in pixels of the cut-out picture.
4. The movement first, with simple flat pieces: several versions that differ only in numbers, and the owner picks from the moving result.
5. Finer pieces only after that. (Never got that far: the simple ones were good enough. Whether shaded, detailed pieces work is not known.)
6. Draw larger than the cell (2 to 4 times), scale down, and save as lossless transparent WebP.

### A loop: feet first

1. Set the step: how far the subject moves forward per cell.
2. While a foot is on the ground it moves back by exactly that step in every cell. Write the foot down first.
3. Then work the thigh and shin angles out from the pelvis and the foot. Never set the leg angles first and correct the sliding later.
4. The leg in the air: key angles joined smoothly to the contact before and after (good for a run), or a path for the foot with the leg worked out from it (needed for a walk, below).
5. The pelvis goes up and down once per step. In a run it is lowest in the middle of the time on the ground, the foot under the body; in a walk it is lowest as a foot lands and highest when the supporting leg passes under the body. The arms swing opposite to the leg on the same side.
6. The other leg is the same, half a loop later, so the last cell leads into the first.

On the page, the subject moves forward by one step at the very moment the cell changes, both in the same keyframes. Smooth movement with stepped cells makes the feet slide. How long it takes to cross the page then follows from the step and the width; for a faster crossing take a longer step or a shorter cell. It may well be slower than expected: tell the owner early.

### Joints and overlap

- Do not cut limbs in two. Bend one whole piece over a short stretch round the knee or elbow: no seam. Too long a stretch looks like a rubber hose.
- Drawing order from back to front: far arm, tail, far leg, near leg, body, skirt, lower part of an open coat, head, near arm.
- Hide the round tops of the limbs behind the skirt and the body, so no edge shows when they turn.
- Make the far arm and leg a shade darker (about 75%), or front and back cannot be told apart when the legs cross. Shoes and hands too.
- Lift the foot around the ball, not the middle of the sole, or the toes sink below the ground.
- A skirt is a mesh: its front edge follows the thigh that is furthest forward, its back edge the one furthest back, the folds are spread between, and the hem follows a little later than the waist. Give it a limit for high knees, or the front edge is pulled to a point.
- Hair and tail follow a little late, the tip later than the root.

### Walk

- Each foot is on the ground for more than half the loop (0.6 to 0.65 worked), so that there are cells with both feet down.
- The foot rolls: heel first, flat, off over the toes; the contact point moves along the sole.
- Give the leg in the air a foot path (height and foot angle). With a run's key angles the foot went below the ground and the knee landed too bent.
- Pelvis just high enough that the supporting leg is nearly straight. Too low looks like creeping; too high and the foot leaves the ground.

### A movement that plays once (braking)

- Write each cell by hand, in page coordinates: a foot that stands still keeps its x, and how far it slides can be read off. Feet first, then the legs from them. The ground line is the lower of heel and ball.
- Weight: the front foot braces, the body leans back, the pelvis sinks and comes up again. The distance per cell gets shorter and the time per cell longer. When it looks too light or too crouched, change the pelvis height and the lean, not the stretch and squash.
- Stretch and squash the trunk only, a little (1.05 and 0.96 worked), the width the other way round. Never the head.
- Hair and tail stop later than the body. Keep the face fixed and bend only the hair in front of and behind it, or the jaw is pulled along.
- Join it to one fixed cell of the loop before it, and write its first cell to match that one: the near and the far arm and leg must not change places at the join.

### Starting and stopping

- Going straight from a walk cell to the standing pose jumps. Put cells between that mix the standing pose with one walk cell: arms, head, hair, tail and lean by a proportion, pelvis and feet by hand in page coordinates.
- Join where both feet are on or near the ground.
- Do not lower the pelvis all at once (the head drops at the join); too high and the feet float.
- A back foot that has left the ground goes forward at once. Going back first looks like slipping.

### Facing left

- When the character is not symmetrical (a fringe over one eye), do not mirror the whole picture. Body, limbs, skirt and tail may be mirrored; have the head drawn again for the other side.
- Work with everything facing right, the new head mirrored too, and mirror each finished cell. All the numbers stay the same. Darken the far limbs when drawing the cells, not in the pieces.
- Give the new head the same height as the old one, or it jumps. Check which eye the fringe covers in each drawing.

### Turning round

- Side pieces cannot show a front. Have whole-body pictures drawn for the cells between (front, half side), without head and tail, with the side view attached. Heads are drawn for each view and never mirrored.
- Do not let the pelvis or the head drop suddenly in the first cell, or the join with the standing pose jumps.
- What moves is hair, tail and height. Hair and tail arrive late, and swing much more than in a walk, up to where the bent picture deforms.
- The tail changes sides behind the body. Do not let its width go through 0 within one blur: it leaves stray streaks.

## Motion blur

- For fast movement: the run, the braking and the turn have it, the walk looked right without.
- Blur the whole moving limb and the tail: draw the piece many times between the last cell and this one and average, at least 90 times per cell of blur length or stripes show. A length of 0.6 cell worked for limbs; hair and tail in a turn took up to 0.9.
- Head, trunk, skirt and the leg on the ground stay sharp. Cells that stand still have no blur. In a turn, blur hair and tail only; blurring the whole figure failed the check.
- Make it a little denser than the plain average, or the background shows through and the near foot looks like the far one.
- Flat smears without blur (a patch of colour behind the shoe or hand) were tried and not chosen: they looked odd, and like extra fingers or a second hand. Cells drawn whole as smears, and exaggerated perspective, were never tried.

## Mesh warp

One finished picture, a fine grid (2 px) over it, and small shifts of the grid points per cell. Shading, folds and lines stay. It can only move and stretch what is drawn: no other pose, nothing that was hidden. A picture pushed down some tens of pixels still reads as the same pose; have the other pose drawn.

- Decide first where it may stretch: only flat areas without detail. Face, fingers and hem move as a whole or not at all.
- Parts that stay still have a shift of exactly 0 and are copied from the original. "Very small" makes the lines soft.
- Move the head by whole pixels and copy it. A tilt has to be resampled and is slightly soft when enlarged.
- Breathing comes from the order: chest first, head one cell later, tail another cell later (every version made used this order; all moving at once was never tried). In slowly (about 1 s), hold about half a second, out within two or three short cells, a little below the rest position, and back.
- Choose the amplitude at the size it is shown: 7 px in the original may be 2.5 px on the page, and 1 px is hardly seen.
- Sample backwards (for each pixel, where it comes from), cubic, with colours multiplied by alpha.
- Where a moving part lies next to a still one, let the movement fade out before the border, or the still part's lines blur.
- After every change compare the still parts with the original, colours multiplied by alpha: the difference must be 0.
- Moving parts whose shift is a fraction of a pixel (arms, shoulders, tail) come out slightly soft when enlarged; at the size of the page it is not seen, so it is no fault to chase.
- Never tried: blinking or changing the expression by warp, and larger movements (head over 10 px, tail over about 10 degrees at the tip).

## A finished picture with moving pieces

For typing and the like: the finished picture, a hand turned over it around the wrist (3 to 7 degrees is enough to see), and pieces behind it such as a tail; a mesh warp may be added. When the figure or a piece is moved, move the wrist's coordinates with it, or a gap shows. A tail has to come out of the lower back, not beside the knee.

## Motion data

Where the ticket page (and a page whose repo has such a player) should play a movement smoothly, hand it over as a motion instead of cells: one JSON file with its piece pictures beside it. A player that knows no character draws it, so the file holds pictures and numbers only, no formula and no code. The repo's own program works the numbers out and writes the file. Done with a breath, a sigh, a swaying tail, papers and typing while sitting.

```json
{
  "width": 560, "height": 800,
  "pictures": { "body.webp": {}, "arm.webp": { "points": [10, 0, 50, 0, 12, 60, 52, 62], "triangles": [0, 1, 2, 1, 3, 2] } },
  "frames": {
    "rest": [{ "picture": "body.webp" }, { "picture": "arm.webp", "to": [210, 300, 250, 300, 212, 360, 252, 362] }],
    "up": [{ "picture": "body.webp" }, { "picture": "arm.webp", "to": [210, 300, 250, 300, 240, 350, 280, 340], "alpha": 0.8 }]
  },
  "keys": [{ "frame": "rest", "ms": 1500, "tween": 200 }, { "frame": "up", "ms": 400, "tween": 400, "fps": 12 }]
}
```

- `points` are the mesh's points on the picture (x, y in px, y down), `triangles` their numbers in threes. The mesh follows the shape: a grid over a body, a bent band along a limb. Without both it is the picture's four corners.
- `frames`: layers from back to front. `to` is where each point is in the frame (left out: where it is on the picture), `alpha` 0 to 1.
- `keys`: the points in time, in order; `ms` until the next one. The rhythm is set per key:
  - Hold: no `tween`. It stands still for `ms`, then cuts.
  - Tween: `tween` = the last ms of the key, in which it moves smoothly into the next. `tween` equal to `ms` moves all the time. A long hold keeps a short `tween` (`"ms": 8000, "tween": 160`), or it drifts for 8 seconds.
  - `fps`: at most so many drawings a second while it tweens: 24 (on ones), 12 (on twos), 8 (on threes). Left out: as often as the screen.
- Only the same picture in both frames tweens. Another picture (a drawn hand, closed eyes) always cuts; do not cross-fade it with `alpha`, both would show.
- `"loop": [from, to]` (key numbers, `to` not included) repeats that part in a page's player; the keys before it play once, those after it at the end. The ticket page plays all keys over and over.
- JSON and pieces together at most 3 MB, and never scaled down, since the numbers belong to the pixels: save the pieces as WebP.
- Show it with `--image FILE.json` (`ticket blocker`, also with `--compare`; `ticket artifact`). Wrong data is refused with the reason.

## Check it before you show it

Measure first; the owner sees nothing that fails.

- For every cell, print where each foot is and how high above the ground. A foot on the ground moves back by exactly one step per cell (in page coordinates: the same number), and its lowest point is on the same ground line in all of them. Only a slide that belongs to the movement (braking) differs: there the foot moves by the distance you wrote down for that cell, no more. In an art ticket, write those cells and distances under "This ticket" in its checklist, saying that they go before the general item on sliding feet, or the check fails a correct brake.
- Lay the cells out along the ground, each one step further: the grounded foot must lie on the same spot (in a braking slide, on by the distance written down).
- The last cell next to the first: no jump in position, pose or size. The same at every join between two animations.
- Look at every cell enlarged: knees, hem, shoulders, nothing touching the edge of the cell.
- Preview with a still ground and the subject moving forward; sliding feet are hard to see on the spot. Ground, marks and background colour belong to the preview only: check and show the transparent cells.
- After changing the program or a shared piece, write the older animations out again: they must be identical to before.

## Never done

Jumping, walking seen from the front, starting to run from standing, and anything but humanoid characters. You can try them with the repo's program; say to the owner that it is a first.

AI video cut into cells and 3D models rendered to sprites were never tried either: see "Never tried" in `fox-art:technique`.
