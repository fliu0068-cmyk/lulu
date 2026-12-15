# 0109. The pet plays, strolls, and has a new set of figures

- Status: Accepted
- Date: 2026-12-01
- Changes: [0070](0070-a-desktop-pet.md), [0087](0087-the-pet-moves-more.md) (item 8: the pet now
  walks on its own), [0092](0092-sixteen-anime-figures.md) (the list of figures)

## Context

The owner changed the pet in their own working copy: a different set of figures, reactions to
clicks and to rubbing its head, and short strolls on its own. They asked for it to be merged
(「都合并到main」). The reasons for each change were not written down at the time; this record says
what the pet does now.

ADR 0087 decided against walking on its own, because the pet would move a window by itself. This
record reverses that decision and adds a setting to turn strolling off.

## Decision

1. **Figures.** Seventeen come with the app: 大肥鱼 and Claude 娘 (llm-pet, ADR 0070); Clawd and
   twelve anime figures from awesome-codex-pet (芙莉莲, 波奇, 伊地知虹夏, 喜多郁代, 山田凉, 爱蜜莉雅,
   蕾塞, 御坂美琴, 初音未来, 吉伊, 小八, 丰川祥子); and 高松灯 and 若叶睦 from
   [Petdex](https://petdex.dev). 无牙仔, 罗小黑, 涂山苏苏, 韩立 and 孙悟空 are gone. A saved figure
   that is gone falls back to the default, 大肥鱼. As ADR 0092 asks, every figure's maker, terms
   and link are in `pet/figures.ts` and `figures/NOTICE.md`; all of them are non-commercial.
   A figure may say where its head is (`head: { centerY, zoom }`), so the small avatar and the
   dot show its face.
2. **Clicks.** A single click opens or closes the conversation 260 ms later, so it can be told
   from a double click. A double click makes the pet cheer with a short line (「嘿嘿～」) for
   2.2 s and leaves the conversation alone. A third and fourth quick click (each within 650 ms)
   make it jump with 「诶？」 or 「别戳啦～」. Five clicks within 2.8 s make it crouch (the failed
   row) and pout for 3.2 s.
3. **Head pats.** Rubbing the pointer left and right over its head (at least 3 turns and 44 px
   within 1.5 s) makes it cheer with 「摸摸头 ♥」 or a similar line for 2.4 s. Another pat counts
   only after 4 s.
4. **Strolls.** When the pet is calm (resting, not reading a reply), with the conversation closed,
   not under the pointer, not dragged and not tucked at a screen edge, each idle moment has a 45 %
   chance (never twice in a row) of a stroll instead of a small move: 96 to 220 px left or right,
   2 px every 32 ms, with the running row, often (55 %) a wave at the end. Main moves the window
   (`pet:roam-step`, at most 24 px a step; refused while dragged, open, tucked, interacting or
   under the pointer), keeps it 16 px clear of the left and right edges of the work area, and
   saves its corner when the stroll ends (`pet:roam-end`). 设置 → 桌宠 → 「自由走动」 turns it off
   (`pet.roam`, on by default). With 「减少动态效果」 on in the system, it does not stroll.
5. **More often, later to sleep.** Small moves come every 8 to 18 s (was 20 to 40 s). The pet dozes
   off after 10 minutes of quiet (was 2).
6. **What plays, strongest first:** walking while dragged, waiting, a click or pat reaction, the
   wave, the jump, done / failed, reading, a stroll, a small move, then the mood. Waiting now wins
   over a reaction, so a question for the owner always shows.

## Alternatives

- **Keep ADR 0087's rule against walking on its own.** The owner chose strolls; the setting keeps
  the old behaviour one switch away.
- **Open the conversation at once on a click.** Then a double click would open and close it. The
  260 ms wait is the price of telling the two apart.

## Consequences

- The pet window moves by itself unless 「自由走动」 is off. It never leaves the work area and does
  not move while the owner uses it.
- A single click opens the conversation 260 ms later than before.
- The image set changed: five figures left, four came in, so the app's size changed a little.
  A commercial build must still drop the figures or get permission.

## Tests

`apps/desktop/test/pet-state.test.ts` (clicks, pokes, pouts, head pats, stroll plans, the order
of clips, the 8 to 18 s small moves, dozing after 10 minutes), `apps/desktop/test/pet-edge.test.ts`
(a stroll step stays inside the margins and stops at both edges),
`apps/desktop/test/pet-figures.test.ts` (every figure has its atlas and credit),
`packages/host/test/host.test.ts` (the figure list and the `pet.roam` setting).
