# Snakebots (v4)

Snag power sources to grow your snake-like robots and make sure you have the biggest bots standing.

This is the original game statement, expanded with the exact engine behavior. Lines marked
**[detail]** add precise rules the original statement left vague or implicit.

## Rules
The game is played on a grid.

Each player controls a team of snakebots. On each turn, the snakebots move simultaneously
according to the players' commands.

**[detail]** Both players control the **same number** of snakebots, spawned mirror-symmetrically
across the grid's vertical centerline.

## 🗺️ Map
The grid is seen from the side, and is made up of platforms. Platforms are impassable cells.

On this grid you may find parts of a snakebot's body and power sources.

**[detail] Coordinates & gravity.** `x` increases to the right, `y` increases **downward**;
`(0,0)` is the top-left cell. **Gravity pulls in +y (downward)** — "below a cell `c`" means
`c + (0,+1)`. The entire bottom row of the grid is always solid platform (the floor).

**[detail]** Power sources are **not** drawn on the map you receive (which contains only
platforms and free cells). They are given separately each turn (see Game Protocol). A power
source always sits on a free cell.

## 🐍 Snakebot
Snakebots are multiple adjacent cell-sized body parts. The first cell being their head.

Snakebots are affected by gravity. Meaning at least one body part must be above something solid
or they will fall.

Other snakebots are considered solid, as well as platforms and power sources.

**[detail] What "solid" means depends on the check:**
- For **gravity/support**: platforms, power sources, and other live snakebots all count as solid.
- For **head collision (crashing)**: only platforms and other live snakebots count. Power sources
  do **not** — a head moving onto a power source eats it, it never crashes there.
- Cells off the grid (sides or top/bottom) are not solid and give no support.

**[detail] Each snakebot starts** as a vertical column of **3 parts** sitting on a platform, with
the head at the top, facing **up**.

## ↪️ Movement
Snakebots are perpetually moving, and will on each turn head in the last direction they were
facing unless given a new direction to turn by the player.

The starting direction is up. **[detail]** Up is `(0,-1)`, i.e. *against* gravity; movement is
resolved before gravity each turn, so snakebots can climb.

When moving, a snakebot will advance their head in the direction it is facing, and the rest of
its body parts will follow.

**[detail]** A snakebot's "current facing" is computed as `head − second part`. You may **not**
command a reversal (the exact opposite of the current facing). Such a command is **rejected as a
harmless warning** — the snakebot keeps its direction; it does not disqualify you. You also can't
command the same snakebot twice in one turn (second command ignored as a warning).

Case 1: If the cell the snakebot's head has moved into contains a platform or other body part,
the snakebot's head is destroyed and the next part in its body becomes the new head. This only
happens if it has at least three remaining parts. If not, the whole snakebot is removed.

**[detail]** Concretely: if the snakebot's length is **≤ 3**, the **whole snakebot is destroyed**;
if its length is **≥ 4**, only the **head** is removed (leaving ≥ 3 parts) and it survives. Hitting
**your own body** (a non-head segment) also triggers this. Losses for tie-breaking count the parts
lost (the full length on destruction, or 1 per beheading).

Case 2: If the cell the snakebot has moved into contains a power source, the snakebot will eat it.
This has two effects:

- The snakebot grows, a new body part appears at the end of its body. **[detail]** Implemented as:
  the snakebot keeps its tail this turn instead of dropping it, so its length increases by 1.
- This cell is no longer considered solid.

These collisions are resolved simultaneously for all snakebots.

Special case: If multiple snakebot heads collide on a cell containing a power source, that power
source is considered eaten by each of those snakebots!

**[detail]** But two heads landing on the **same cell** still collide: **both are beheaded**
(or destroyed, if short) — even when that cell is a power source. So heads sharing a power-source
cell both grow *and* both get beheaded in the same turn.

**[detail] Resolution order each turn:** (1) all snakebots move, (2) eating is resolved,
(3) beheadings/destructions are resolved, (4) gravity is applied. Eating happens **before**
collisions are checked.

Once movement and removals are resolved, the snakebots all fall downwards until a body part lands
on something solid.

**[detail] Falling is rigid and iterative.** A snakebot is **grounded** if **any** of its parts
has something solid directly below it (platform, power source, or part of an already-grounded
snakebot — snakebots can rest on each other). All snakebots that aren't grounded fall down by 1
cell together (as rigid bodies); this repeats until everything is settled.

It is possible to extend your snakebot beyond the borders of the grid. But falling out of the
playing area will result in the snakebot being removed.

**[detail]** Leaving the **sides** of the grid is not itself fatal, but off-grid parts provide no
support. A snakebot is removed only once **all** of its parts have fallen below the bottom
(`y ≥ height + 1`).

## ⛔ Game End
The game is over if any of these are true at the end of a turn:
- All of a player's snakebots have been removed.
- There are no more power sources left to eat.
- 200 turns have passed.

**[detail]** Eating the **last** power source ends the game immediately. If you're ahead on parts,
race for it; if behind, consider stalling and growing instead.

### Victory Conditions
Have more total body parts across all your (live) snakebots than your opponent at the end of the
game. **[detail]** Tie-break: the player with **fewer total losses** (parts lost to beheadings/
destructions) wins.

### Defeat Conditions
Your program does not provide a command in the allotted time, or one of the commands is invalid.

**[detail]** "Invalid" = a command matching none of the valid patterns below — this disqualifies
you instantly. (Commanding a dead/foreign/nonexistent snakebot, reversing, double-commanding, or
exceeding 4 marks are only **warnings**, not disqualifications.)

## 🎬 Actions
Each turn, players must provide at least one action on standard output.

Actions must be separated by a semicolon `;`, are **case-insensitive**, and at most **30** are
parsed per turn. Each must be one of:

Commands to move snakebot with id `id`:
- `id UP`: sets direction to UP `(x,y)=(0,-1)`.
- `id DOWN`: sets direction to DOWN `(x,y)=(0,1)`.
- `id LEFT`: sets direction to LEFT `(x,y)=(-1,0)`.
- `id RIGHT`: sets direction to RIGHT `(x,y)=(1,0)`.

Any movement action can be followed by text which will be displayed above the snakebot for
debugging purposes.

Special commands:
- `MARK x y`: places a marker at the given coordinates (debug only). **Max 4 per turn.**
- `WAIT`: do nothing.

**[detail]** If you issue no command for a snakebot, it keeps moving in its current direction.

## 🐞 Debugging tips
- Use `MARK x y` to highlight up to 4 cells per turn.
- Hover over the grid to see extra information on the cell under your mouse.
- Press the gear icon on the viewer to access extra display options.
- Use the keyboard to control the action: space to play/pause, arrows to step 1 frame at a time.

## Game Protocol

### Initialization Input
- Line 1: `myId`, your player id (0 or 1).
- Line 2: `width`, grid width.
- Line 3: `height`, grid height.
- Next `height` lines: one row of `width` characters each — `#` = platform, `.` = free cell.
- Next line: `snakebotsPerPlayer`, the number of snakebots **each** player controls.
- Next `snakebotsPerPlayer` lines: one `snakebotId` for each of **your** snakebots.
- Next `snakebotsPerPlayer` lines: one `snakebotId` for each of your **opponent's** snakebots.

**[detail]** These id lists are the **only** place ownership is given — the per-turn input does
not repeat it. Store them.

### Input for one game turn
- First line: `powerSourceCount`, the number of remaining power sources.
- Next `powerSourceCount` lines: `x y` (two integers) per power source.
- Next line: `snakebotCount`, the number of remaining (live) snakebots on the grid.
- Next `snakebotCount` lines, for each snakebot:
  - `snakebotId`: this snakebot's id.
  - `body`: a colon-separated list of `x,y` coordinates; the **first** is the head.
    Example: `0,1:1,1:2,1` = head at `(0,1)` with two more parts to the right.

**[detail]** Only **live** snakebots are listed (both players combined); a dead snakebot simply
stops appearing, so `snakebotCount` changes over time. Match ids against your init lists to tell
yours from the opponent's.

### Output
A single line, containing at least one action (see Actions above), e.g.:
```
1 LEFT;2 RIGHT;MARK 12 2
```

### Constraints
- Response time per turn ≤ 50 ms (first turn ≤ 1000 ms).
- `15 ≤ width ≤ 45`, `10 ≤ height ≤ 30`.
- `1 ≤ snakebotCount ≤ 8`. `snakebotsPerPlayer` is up to 4 (fewer on small maps).

## I/O skeleton (pseudocode)
```
# init
read myId, width, height
grid = [read_line() for _ in range(height)]
read snakebotsPerPlayer
myIds  = [read_int() for _ in range(snakebotsPerPlayer)]
oppIds = [read_int() for _ in range(snakebotsPerPlayer)]

# game loop
while true:
    read powerSourceCount
    sources = [parse "x y" for _ in range(powerSourceCount)]
    read snakebotCount
    bots = {}
    for _ in range(snakebotCount):
        id, bodystr = split(read_line(), ' ', 1)
        bots[id] = [(int(px),int(py)) for "px,py" in split(bodystr, ':')]   # [0] = head
    actions = decide(myIds, bots, sources, grid)
    print(join(actions, ';'))    # e.g. "0 UP;1 RIGHT;MARK 3 4"
```

## Strategy notes
- **To grow, steer a head onto a power source.** Pathfind toward the nearest one (BFS over free
  cells), keeping in mind sources and bodies are solid for gravity.
- **Power sources are footholds** — one under a body part grounds the snakebot, but vanishes once
  any head eats it (which can drop a snakebot that was resting on it).
- **Never steer a head into a platform or a live body** unless length ≥ 4 and you accept losing
  the head, or it's a deliberate trade. **Head-to-head trades** behead both — good against a
  longer enemy, costly if you're longer.
- Reversal is auto-blocked, but a U-turn that curls the head into your own body still self-beheads.
- **Gravity is rigid:** moving a head over a ledge can drop the whole snakebot; snakebots can ride
  on each other. With ≤ 8 bots and 50 ms, simulate the 4-phase turn one step ahead before
  committing a move.
