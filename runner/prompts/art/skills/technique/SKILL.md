---
name: technique
description: Before making or planning any picture or animation of a character, a scene or an object (a pose, a walk, breathing, a blink, a shadow) - which technique to use, and how to write the drawing prompt.
---

# Choosing the technique, writing the drawing prompt

General craft, for any repo. The repo's own art documents (its AGENTS.md leads to them) say what its style, its characters, its pieces and its programs are; where they say otherwise, they win.

## Who may draw

- Only the session of an art ticket can have something drawn, with `"$FOX_RUNNER_BIN" ticket draw`. Its ticket instructions say how.
- Every other session (a planner, a plain chat, a ticket of another kind) uses this skill only to choose the technique and to talk the spec over with the owner. Draw nothing there, and do not look for another way to draw. (An icon or a diagram written as code, such as an SVG, that a ticket's own criteria ask for is code, not a drawing in this sense.)

## Choose by what is needed

Go through the ticket resource by resource and choose for each one before anything is drawn. "Status" says how far to trust the row: what worked, what failed and what nobody has tried are different things. All of it was learned on side-view humanoid characters in flat anime style.

| Technique | Good for | Weakness | Status |
|---|---|---|---|
| Draw one picture directly | a single pose, a background, one piece of a figure | every picture comes out a little different | done, works |
| Edit an existing picture in one place | another gaze or expression, closed eyes for a blink | two changes asked for at once: often only one comes out right; pixels elsewhere may change too, so use only the changed patch | done, works |
| Draw every cell of an animation separately | not advised for animation | clothes and hands differ from cell to cell, the front and the back foot get mixed up; more cells only flicker more | done, failed |
| Pieces on a skeleton (rig) | walking, running, braking seen from the side; any big movement | turning round or another view needs extra drawings | done, works |
| One picture and a mesh warp | breathing, other small movements in the same pose | cannot change the pose, cannot show what was hidden | done, works |
| A finished picture and a few moving pieces | typing while standing or sitting, a swinging tail behind a still body, waving, stretching the arms | when a piece is moved, its joint coordinates have to move with it | done, works |
| AI video cut into cells | see "Never tried" | see "Never tried" | never tried |
| 3D model rendered to sprites | see "Never tried" | see "Never tried" | never tried |

In short:

- A new pose, one picture → draw it directly, with the reference image attached.
- The same picture with only the eyes or the expression changed → edit the existing picture and lay only the changed patch on the original.
- A blink → have only the eyes of the finished picture closed, cut out that patch and lay it on the original: Blinking in `fox-art:animation`. This needs no program.
- A shadow on the ground → not in any picture; the program that shows the character draws it: Shadow in `fox-art:animation`.
- Standing and breathing → mesh warp of the finished picture.
- Walking or running seen from the side → pieces on a skeleton.
- Not one drawing per cell for an animation: each drawing is made anew, so the hem, the sleeves and the hands change in every cell and it flickers. With pieces or a warp every cell uses the same drawing, so nothing can change by itself.

The mesh warp and the finished picture with moving pieces can also be handed over as motion data (piece pictures and numbers) that the ticket page plays smoothly, instead of as cells: Motion data in `fox-art:animation`.

The rig, the mesh warp and the finished picture with moving pieces need a program. When the repo has its own, that is the one to use. When it has none, a side-view walk or run of a humanoid is made with `piying-tool`, and nothing else can be made that way (do not write a program, and do not draw the cells one by one instead). Before you settle on one, or plan any animation, load the skill `fox-art:animation`: it says how to find the repo's program, where the document of `piying-tool` is, what to tell the owner about its limits, and what to do when neither will do.

### Never tried

Nobody has run either of these here; what follows was only read on the web. Say so when you bring them up, and never offer them as a proven way.

- AI video cut into cells: a vendor's own test showed faces and clothes staying the same. Reported against it: the size drifts between actions, a sword came out twice as long, and a small change means making the whole clip again. Whether the feet slide was not measured.
- A 3D model rendered to sprites: nothing is known from use.

## Writing the drawing prompt

The drawing agent knows only the prompt and the attached images. Write the prompt in English, and give in this order:

1. What the attached images are, and that the result must match the character in design, proportions and line art. Always attach the reference image (or a base image made from it, such as a side view for a side-view piece). Words alone do not keep a character the same.
2. What to draw: its look, its position and direction, which end is where.
3. What not to draw, named one by one.
4. The style, from the repo's style setting.
5. The background.

One picture, one thing. Two changes to a picture are two draws: ask for the first, check it, then attach that result and ask for the second. Asked at once ("turn the head and look ahead") the head turned and the pupils stayed.

Words about sides go wrong often ("facing left, the fringe over the other eye"): look at each result for which side it is on before anything else.

### A cut-out piece

- One piece per picture, drawn whole: an arm or a leg is one piece from its round top to the hand or the boot, straight, with the elbow or the knee not bent. The program bends it. (For `piying-tool`, limbs with ball joints are drawn in segments instead: its document, linked in `fox-art:animation`, says how pieces are drawn.)
- A plain background of one colour that appears nowhere on the character, so that it can be cut out. Name the colour with its hex value. (A cream coat on white cannot be cut out; light blue-grey worked.)
- Flat colours, no shadows, no folds and no ribbing (cuffs and collars get it from the reference image unless the prompt forbids it): the piece is going to turn, and a painted shadow turns with it.
- One good drawing per piece is enough: for the first set two were drawn of each, and all were usable the first time. Later ones that had to fit in between others (a neck, a head for the other side) took more tries: put them together and look before you go on.
- Which pieces a side view needs, the neck among them: Pieces on a skeleton in `fox-art:animation`.

An arm, as an example. Put your character's own clothes, colours, style and background colour in:

> The attached pictures show the character; the piece must match the character exactly in design, proportions and line art. Draw ONE arm only, in side view: the whole arm in its coat sleeve, hanging perfectly straight down, elbow not bent, a round shoulder at the top end, a closed fist at the bottom end. Do NOT draw the head, the body, the other arm, the legs or anything held in the hand. STYLE: clean 2D Japanese anime cel art, thin even dark brown outline, plain flat colours, NO shading, NO shadow tone, no folds, no ribbing, no gradients, no gloss. Closed clean outline all around. BACKGROUND: one plain uniform light blue-grey (#D0D8E0), nothing else in the picture: no ground, no shadow, no text, no labels, no other body parts. This is ONE cut-out puppet piece for a paper-doll animation, drawn alone, large and centred, fully inside the picture with free space around it.

### Editing an existing picture

Attach the picture itself as the base, say the one thing that changes, and say that all the rest stays exactly as it is. Do not trust that it did: cut the changed patch out and lay it on the original.

Another gaze: first have only the pupils moved, the pose unchanged; that keeps the face and the hair. It may be a change of one pixel at the size it is shown, so look at it at that size. When it can be seen there, the pose stays as it is. Only when it cannot be seen, the head may be turned a little as well, as a draw of its own that starts from the picture with the moved pupils; the patch is then the whole head, and the rest of the picture still stays as it was.
