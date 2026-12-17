import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";

// ============================================================
// CONFIG
// The arena uses a fixed logical size. The canvas is scaled with
// CSS to fit the screen, and mouse input is converted back into
// these logical coordinates, so game math never depends on screen size.
// ============================================================
const ARENA = { width: 1280, height: 800 };

const PLAYER_CONFIG = {
  radius: 18,
  speed: 240, // logical pixels per second
  arriveThreshold: 0.5, // distance at which we consider the player "arrived"
  attackRange: 170, // radius of the attack range circle, in logical pixels
};

const COLORS = {
  floor: "#2E4A45",
  floorLine: "#365751",
  border: "#C9A24A",
  player: "#6FD3E8",
  playerRing: "#E8F7FA",
  marker: "#9BE58A",
  rangeFill: "rgba(111, 211, 232, 0.08)",
  rangeStroke: "rgba(111, 211, 232, 0.45)",
  enemy: "#E0705E",
  enemyRing: "#5A1F18",
  textHit: "#9BE58A",
  textWarn: "#F2C25B",
  textMiss: "#F08A7A",
  minion: "#B79AE0",
  minionRing: "#3B2A5C",
  hpBack: "#1B1F27",
  hpFill: "#7BD07A",
  hpLastHit: "#F2D27A", // bar color once the minion can be last-hit
  hpThreshold: "rgba(232, 247, 250, 0.9)", // tick marking the last-hit line
  textLastHit: "#F2D27A",
  cooldown: "rgba(232, 247, 250, 0.85)",
  projectile: "#FF8A3D",
  projectileEdge: "#FFE2C2", // outline = exact collision boundary
  projectileTrail: "rgba(255, 138, 61, 0.35)",
  playerHit: "#FF5A5A",
  windup: "rgba(242, 210, 122, 0.9)",
  attackMove: "#FF6B5E",
  rangeStrokeAttackMove: "rgba(255, 107, 94, 0.7)",
};

// Registry of the three training modules (display info only).
// Each module's game logic lives in MODULE_LOGIC (defined further down),
// keyed by the same id. A module without logic is shown as "coming soon".
// ============================================================
// DIFFICULTY
// Every difficulty value lives here. Each module gets its own level;
// the level's values are copied into the module's state when it is
// created (state.settings), and the module reads them from there.
// "normal" is exactly the gameplay from before difficulty existed.
// ============================================================
const DIFFICULTY_LEVELS = ["easy", "normal", "hard"];
const DEFAULT_DIFFICULTY = "normal";

const DIFFICULTY = {
  lastHit: {
    // Player damage as a share of the minion's max HP (420): the minion
    // can be last-hit once its HP is at or below that share.
    easy: { lastHitPercent: 0.25 }, // 105 damage
    normal: { lastHitPercent: 0.2 }, // 84 damage
    hard: { lastHitPercent: 0.15 }, // 63 damage
  },
  dodge: {
    // Radius is both the drawn size and the collision radius.
    easy: { projectileSpeed: 260, projectileRadius: 8 },
    normal: { projectileSpeed: 360, projectileRadius: 10 },
    hard: { projectileSpeed: 460, projectileRadius: 14 },
  },
  attackRange: {
    easy: { enemySpeed: 90 }, // px/s while walking
    normal: { enemySpeed: 130 },
    hard: { enemySpeed: 180 },
  },
};

const DIFFICULTY_LABELS = { easy: "Easy", normal: "Normal", hard: "Hard" };

// What each module's difficulty changes, shown under its selector.
const DIFFICULTY_SUMMARY = {
  lastHit: "Sets your damage, i.e. the last-hit HP line.",
  dodge: "Sets projectile speed and size.",
  attackRange: "Sets enemy walking speed.",
};

// The values one module should use at one level (falls back to normal).
function getDifficultySettings(moduleId, level = DEFAULT_DIFFICULTY) {
  const table = DIFFICULTY[moduleId];
  return { ...(table[level] ?? table[DEFAULT_DIFFICULTY]) };
}

const MODULES = [
  {
    id: "lastHit",
    name: "Last-hit training",
    description: "Right-click minions at the right moment to secure the kill.",
  },
  {
    id: "dodge",
    name: "Dodge training",
    description: "Move your character to avoid incoming projectiles.",
  },
  {
    id: "attackRange",
    name: "Attack range training",
    description: "Right-click enemies as soon as they enter your attack range.",
  },
];

// ============================================================
// PLAYER LOGIC (pure functions, no React)
// ============================================================
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

// Keep a point inside the arena, leaving room for the player's radius.
function clampToArena(x, y, radius) {
  return {
    x: clamp(x, radius, ARENA.width - radius),
    y: clamp(y, radius, ARENA.height - radius),
  };
}

function createPlayer() {
  return {
    x: ARENA.width / 2,
    y: ARENA.height / 2 + 60, // near the center
    radius: PLAYER_CONFIG.radius,
    speed: PLAYER_CONFIG.speed,
    target: null, // { x, y } or null when standing still
    attack: null, // the attack in its windup, or null (see PLAYER ATTACK)
  };
}

function setMoveTarget(player, x, y) {
  player.target = clampToArena(x, y, player.radius);
}

// Move the player toward its target. dt is in seconds.
function updatePlayer(player, dt) {
  if (!player.target) return;
  if (player.attack) return; // standing still during an attack windup; target is kept

  const dx = player.target.x - player.x;
  const dy = player.target.y - player.y;
  const distance = Math.hypot(dx, dy);
  const step = player.speed * dt;

  if (distance <= step || distance < PLAYER_CONFIG.arriveThreshold) {
    // Close enough: snap to the target and stop.
    player.x = player.target.x;
    player.y = player.target.y;
    player.target = null;
    return;
  }

  player.x += (dx / distance) * step;
  player.y += (dy / distance) * step;

  // Safety clamp in case anything ever pushes the player outside.
  const safe = clampToArena(player.x, player.y, player.radius);
  player.x = safe.x;
  player.y = safe.y;
}

// ============================================================
// PLAYER ATTACK (shared by every module that has targets)
// A module that wants to attack calls startAttack with its target and
// two callbacks. This section owns all the timing: the player stops
// for the windup, the attack lands only if the target is still valid
// and in range, and then the player resumes moving. Only one attack
// can exist at a time, so an attack can never hit two targets.
// ============================================================
const ATTACK_CONFIG = {
  windup: 0.2, // seconds from the click until the damage lands
};

function isAttacking(player) {
  return Boolean(player.attack);
}

// attack = { target, isValid(), onLand(now), onCancel?(reason) }
// reason is "moved" (new move command), "invalid" (target gone), "range",
// or "reset" (the target's module was restarted or turned off).
// Returns false (and does nothing) if an attack is already winding up.
function startAttack(player, now, attack) {
  if (isAttacking(player)) return false;
  player.attack = {
    ...attack,
    startedAt: now,
    landsAt: now + ATTACK_CONFIG.windup * 1000,
  };
  return true;
}

function cancelAttack(player, reason) {
  const attack = player.attack;
  if (!attack) return;
  player.attack = null;
  attack.onCancel?.(reason);
}

// Called once per frame after the modules update, so a target that
// died or left range this frame cancels the attack instead of being hit.
function updatePlayerAttack(player, now) {
  const attack = player.attack;
  if (!attack) return;
  if (!attack.isValid()) {
    cancelAttack(player, "invalid");
    return;
  }
  if (!isInAttackRange(player, attack.target)) {
    cancelAttack(player, "range");
    return;
  }
  if (now >= attack.landsAt) {
    player.attack = null;
    attack.onLand(now);
  }
}

// ============================================================
// RENDERING
// ============================================================
function drawArena(ctx) {
  ctx.fillStyle = COLORS.floor;
  ctx.fillRect(0, 0, ARENA.width, ARENA.height);

  ctx.strokeStyle = COLORS.floorLine;
  ctx.lineWidth = 1;
  const grid = 48;
  for (let x = grid; x < ARENA.width; x += grid) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, ARENA.height);
    ctx.stroke();
  }
  for (let y = grid; y < ARENA.height; y += grid) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(ARENA.width, y);
    ctx.stroke();
  }

  ctx.strokeStyle = COLORS.border;
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, ARENA.width - 4, ARENA.height - 4);
}

// Small fading ring where the player clicked, like a move command ping.
function drawMarker(ctx, marker) {
  // marker.color lets Attack Move pings look different from move pings
  if (!marker) return;
  const t = marker.age / marker.life; // 0 → 1
  ctx.globalAlpha = 1 - t;
  ctx.strokeStyle = marker.color ?? COLORS.marker;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(marker.x, marker.y, 6 + t * 10, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 1;
}

function drawPlayer(ctx, player) {
  // Windup: a line toward the target that fills in until the attack lands
  if (player.attack) {
    const a = player.attack;
    const progress = Math.min(
      1,
      Math.max(0, (performance.now() - a.startedAt) / (a.landsAt - a.startedAt))
    );
    ctx.strokeStyle = COLORS.windup;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(player.x, player.y);
    ctx.lineTo(
      player.x + (a.target.x - player.x) * progress,
      player.y + (a.target.y - player.y) * progress
    );
    ctx.stroke();
  }

  // Dashed path line to the destination
  if (player.target) {
    ctx.strokeStyle = "rgba(155, 229, 138, 0.35)";
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(player.x, player.y);
    ctx.lineTo(player.target.x, player.target.y);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.fillStyle = COLORS.player;
  ctx.beginPath();
  ctx.arc(player.x, player.y, player.radius, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = COLORS.playerRing;
  ctx.lineWidth = 3;
  ctx.stroke();
}

// ============================================================
// MODULE: ATTACK RANGE TRAINING
// Every module exposes the same shape so the game loop can treat
// them alike:
//   createState(level)                  → fresh module state for a difficulty level
//   update(state, { player, dt, now })  → advance one frame
//   hitTest(state, point)               → distance from point to this module's
//                                         target if the point is on it, else null
//   handleRightClick(state, point, env) → true if the click was used
//   getAttackTargets(state)             → targets that can be attacked now
//   attackTarget(state, target, env)    → try to attack one of those targets
//                                         (used by right-click and Attack Move)
//   renderBelow / renderAbove(ctx, state, env) → draw under/over player
//   getStats(state)                     → small object for the UI
// ============================================================
const ATTACK_RANGE_CONFIG = {
  enemyRadius: 14,
  // Walking speed comes from DIFFICULTY.attackRange (normal: 130 px/s).
  respawnDelay: 0.6, // seconds between one enemy ending and the next spawning
  clickTolerance: 4, // extra pixels around the enemy that still count as a click on it
  textLife: 0.9, // seconds a floating message stays visible

  // Spawning: the enemy's "home" spot is this far beyond the edge of the
  // player's range, so it starts outside range but close by.
  spawnGapMin: 40,
  spawnGapMax: 140,

  // Wandering: short walks to random points near home, sometimes pausing.
  wanderRadius: 150, // how far from home a walk may go
  moveDurationMax: 1.4, // seconds; a walk ends early if it takes longer
  pauseChance: 0.45, // chance of pausing after each walk
  pauseMin: 0.3, // seconds
  pauseMax: 1.0,
  lifetime: 12, // seconds before an unattacked enemy leaves and a new one spawns

  // Missed opportunity: after the enemy leaves range, the player has this
  // long for it to come back before the opportunity counts as missed.
  outOfRangeGrace: 0.5, // seconds
};

function distance(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

// The range circle belongs to the player, not to a module. The game loop draws
// it while Attack Move is active or when "Always show attack range" is on.
// (Still guarded so it's drawn at most once per frame.)
let rangeCircleDrawnAt = null;
function drawAttackRangeOnce(ctx, player, now, attackMoveActive = false) {
  if (rangeCircleDrawnAt === now) return;
  rangeCircleDrawnAt = now;
  ctx.fillStyle = COLORS.rangeFill;
  ctx.strokeStyle = attackMoveActive ? COLORS.rangeStrokeAttackMove : COLORS.rangeStroke;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(player.x, player.y, PLAYER_CONFIG.attackRange, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

// A target (anything with x, y, radius) counts as "in range" as soon as its
// edge touches the range circle. Shared by Attack Range and Last-Hit.
function isInAttackRange(player, enemy) {
  return (
    distance(player.x, player.y, enemy.x, enemy.y) <=
    PLAYER_CONFIG.attackRange + enemy.radius
  );
}

// How well an attack command uses the player's range, measured from
// center to center at the moment the command is issued. The effective
// maximum matches isInAttackRange, so a valid attack is at most 100%.
function measureAttackRange(player, target) {
  const attackDistance = distance(player.x, player.y, target.x, target.y);
  const maxAttackDistance = PLAYER_CONFIG.attackRange + target.radius;
  return { attackDistance, maxAttackDistance, utilization: attackDistance / maxAttackDistance };
}

// ============================================================
// SHARED LANE
// Used only while Last-Hit and Attack Range are both enabled. The lane is
// one fixed anchor point for that run; minions spawn right next to it and
// enemies spawn around it and wander around it. Each module still owns
// and respawns its own unit; the lane only decides where. With just one
// of the two modules on, there is no lane and spawning works as before.
// ============================================================
const LANE_CONFIG = {
  anchorDistanceMin: 230, // anchor distance from the player when the lane is created
  anchorDistanceMax: 300,
  edgeMargin: 170, // keeps the anchor, and most wandering around it, inside the arena
  minionSpread: 50, // minions spawn within this distance of the anchor
  enemySpawnMin: 70, // enemies spawn this far from the anchor
  enemySpawnMax: 150,
  // Minion–enemy spacing, center to center, while both modules are on.
  unitSeparation: 45, // hard minimum: enforced at spawn and while the enemy walks
  preferredSeparation: 70, // spawns aim for at least this much when there's room
  spawnTries: 16,
};

// seed: an existing unit position to build the lane around (so nothing has to
// be moved or reset when the second module is turned on), or null.
function createLane(player, seed = null) {
  let x, y;
  if (seed) {
    x = seed.x;
    y = seed.y;
  } else {
    const angle = Math.random() * Math.PI * 2;
    const dist = randomBetween(LANE_CONFIG.anchorDistanceMin, LANE_CONFIG.anchorDistanceMax);
    x = player.x + Math.cos(angle) * dist;
    y = player.y + Math.sin(angle) * dist;
  }
  return { anchor: clampToArena(x, y, LANE_CONFIG.edgeMargin) };
}

// A spawn point minDist..maxDist from the lane anchor, inside the arena.
// It is never closer than unitSeparation (45) to another unit. Among the
// random tries, a point at least preferredSeparation (70) away is preferred,
// and with preferOutOfRange, one outside the player's current range too.
// If none of the fixed number of tries is far enough, the fallback is the
// point maxDist from the anchor directly away from the nearest unit, which
// is always at least maxDist (>= 50) from it. No unbounded retries.
function pickLaneSpawn(lane, { minDist, maxDist, margin, others, player, preferOutOfRange, radius }) {
  let best = null;
  for (let i = 0; i < LANE_CONFIG.spawnTries; i++) {
    const angle = Math.random() * Math.PI * 2;
    const dist = randomBetween(minDist, maxDist);
    const pos = clampToArena(
      lane.anchor.x + Math.cos(angle) * dist,
      lane.anchor.y + Math.sin(angle) * dist,
      margin
    );
    const separation = others.length
      ? Math.min(...others.map((o) => distance(pos.x, pos.y, o.x, o.y)))
      : Infinity;
    if (separation < LANE_CONFIG.unitSeparation) continue; // never too close
    const roomy = separation >= LANE_CONFIG.preferredSeparation;
    const outOfRange =
      distance(player.x, player.y, pos.x, pos.y) > PLAYER_CONFIG.attackRange + radius;
    if (roomy && (!preferOutOfRange || outOfRange)) return pos;
    const score = (roomy ? 2 : 0) + (preferOutOfRange && outOfRange ? 1 : 0);
    if (!best || score > best.score) best = { ...pos, score };
  }
  if (best) return { x: best.x, y: best.y };

  // Fallback: straight away from the unit nearest the anchor
  let nearest = others[0];
  for (const o of others) {
    if (distance(o.x, o.y, lane.anchor.x, lane.anchor.y) < distance(nearest.x, nearest.y, lane.anchor.x, lane.anchor.y)) nearest = o;
  }
  let ux = lane.anchor.x - nearest.x;
  let uy = lane.anchor.y - nearest.y;
  const len = Math.hypot(ux, uy);
  if (len < 1e-9) {
    ux = 1;
    uy = 0;
  } else {
    ux /= len;
    uy /= len;
  }
  return clampToArena(lane.anchor.x + ux * maxDist, lane.anchor.y + uy * maxDist, margin);
}

function makeEnemy(x, y, home, speed) {
  const c = ATTACK_RANGE_CONFIG;
  return {
    x,
    y,
    radius: c.enemyRadius,
    speed, // px/s, from the module's difficulty
    home: { x: home.x, y: home.y },
    mode: "pause", // "walk" or "pause"
    modeTimer: randomBetween(c.pauseMin, c.pauseMax), // short pause right after spawning
    walkTarget: null,
    age: 0,
    // The current chance to attack: { startedAt, outSince } while open, else null
    opportunity: null,
  };
}

// With a lane: spawn around the anchor (away from other units, preferably
// outside the player's range) and use the anchor as home, so it wanders
// near the lane. Without a lane: the original behavior below.
function spawnEnemy(
  player,
  lane = null,
  others = [],
  speed = getDifficultySettings("attackRange").enemySpeed
) {
  const c = ATTACK_RANGE_CONFIG;
  const r = c.enemyRadius;
  const margin = r + 10;
  if (lane) {
    const pos = pickLaneSpawn(lane, {
      minDist: LANE_CONFIG.enemySpawnMin,
      maxDist: LANE_CONFIG.enemySpawnMax,
      margin,
      others,
      player,
      preferOutOfRange: true,
      radius: r,
    });
    return makeEnemy(pos.x, pos.y, lane.anchor, speed);
  }

  // Pick a home spot outside the player's range but nearby, inside the arena.
  // Near a corner some angles land off-arena, so try a few and keep the best.
  let best = null;
  for (let i = 0; i < 12; i++) {
    const angle = Math.random() * Math.PI * 2;
    const dist = PLAYER_CONFIG.attackRange + r + randomBetween(c.spawnGapMin, c.spawnGapMax);
    const pos = clampToArena(
      player.x + Math.cos(angle) * dist,
      player.y + Math.sin(angle) * dist,
      margin
    );
    const d = distance(player.x, player.y, pos.x, pos.y);
    if (!best || d > best.d) best = { ...pos, d };
    if (d > PLAYER_CONFIG.attackRange + r) break; // outside range: good enough
  }

  return makeEnemy(best.x, best.y, best, speed);
}

// Start a short walk to a random point near the enemy's home. With obstacles
// (the minion, in a shared lane), a few extra tries avoid picking a target
// inside an obstacle's separation circle; without obstacles this is unchanged.
function startWalk(enemy, obstacles = []) {
  const c = ATTACK_RANGE_CONFIG;
  const pick = () => {
    const angle = Math.random() * Math.PI * 2;
    const dist = Math.random() * c.wanderRadius;
    return clampToArena(
      enemy.home.x + Math.cos(angle) * dist,
      enemy.home.y + Math.sin(angle) * dist,
      enemy.radius + 10
    );
  };
  const tooClose = (p) =>
    obstacles.some((o) => distance(p.x, p.y, o.x, o.y) < LANE_CONFIG.unitSeparation);
  let target = pick();
  for (let i = 0; i < 4 && tooClose(target); i++) target = pick();
  enemy.walkTarget = target;
  enemy.mode = "walk";
  enemy.modeTimer = c.moveDurationMax;
}

// After the enemy's normal step from (oldX, oldY), keep it outside every
// obstacle's separation circle. A step that would end inside is turned into
// a slide: the part of the step that points into the circle is dropped and
// the enemy keeps walking at its normal speed along the circle's edge, so it
// walks around the minion instead of stopping or jumping. A step aimed almost
// straight at the minion can't slide; it just stops at the edge and counts
// as blocked, so the enemy picks a new walk. If it somehow started inside,
// it steps straight out no faster than it walks. If the arena edge would push
// it back in, it stays where it was. Returns true if it was blocked.
function keepEnemySeparated(enemy, oldX, oldY, step, obstacles) {
  const S = LANE_CONFIG.unitSeparation;
  let blocked = false;
  for (const o of obstacles) {
    const d = distance(enemy.x, enemy.y, o.x, o.y);
    if (d >= S) continue;
    const oldD = distance(oldX, oldY, o.x, o.y);
    if (oldD < S) {
      // Started inside: walk straight out
      const ux = oldD > 1e-9 ? (oldX - o.x) / oldD : 1;
      const uy = oldD > 1e-9 ? (oldY - o.y) / oldD : 0;
      const push = Math.min(step, S - oldD);
      enemy.x = oldX + ux * push;
      enemy.y = oldY + uy * push;
      continue;
    }
    const vx = enemy.x - oldX;
    const vy = enemy.y - oldY;
    const len = Math.hypot(vx, vy);
    const nx = (oldX - o.x) / oldD; // outward normal at the starting point
    const ny = (oldY - o.y) / oldD;
    const inward = vx * nx + vy * ny; // negative: heading into the circle
    let tx = vx - inward * nx; // what's left after dropping the inward part
    let ty = vy - inward * ny;
    const tLen = Math.hypot(tx, ty);
    if (tLen < len * 0.1) {
      // Almost head-on: stop at the edge of the circle
      blocked = true;
      enemy.x = o.x + nx * S;
      enemy.y = o.y + ny * S;
      continue;
    }
    // Slide along the edge at walking speed, then settle onto the circle
    tx = (tx / tLen) * len;
    ty = (ty / tLen) * len;
    let sx = oldX + tx - o.x;
    let sy = oldY + ty - o.y;
    const sLen = Math.hypot(sx, sy);
    if (sLen < S) {
      sx = (sx / sLen) * S;
      sy = (sy / sLen) * S;
    }
    enemy.x = o.x + sx;
    enemy.y = o.y + sy;
  }
  const inside = clampToArena(enemy.x, enemy.y, enemy.radius);
  enemy.x = inside.x;
  enemy.y = inside.y;
  const violates = (x, y) => obstacles.some((o) => distance(x, y, o.x, o.y) < S - 1e-6);
  if (violates(enemy.x, enemy.y) && !violates(oldX, oldY)) {
    enemy.x = oldX;
    enemy.y = oldY;
    blocked = true;
  }
  return blocked;
}

// obstacles: units the enemy must keep its distance from (only in a shared
// lane). With none, movement is exactly as before.
function updateEnemyMovement(enemy, dt, obstacles = []) {
  const c = ATTACK_RANGE_CONFIG;
  enemy.modeTimer -= dt;

  if (enemy.mode === "pause") {
    if (enemy.modeTimer <= 0) startWalk(enemy, obstacles);
    return;
  }

  const dx = enemy.walkTarget.x - enemy.x;
  const dy = enemy.walkTarget.y - enemy.y;
  const d = Math.hypot(dx, dy);
  const step = enemy.speed * dt;
  const oldX = enemy.x;
  const oldY = enemy.y;

  if (d <= step) {
    enemy.x = enemy.walkTarget.x;
    enemy.y = enemy.walkTarget.y;
  } else {
    enemy.x += (dx / d) * step;
    enemy.y += (dy / d) * step;
  }

  const blocked = obstacles.length > 0 && keepEnemySeparated(enemy, oldX, oldY, step, obstacles);

  // Walk finished (arrived, ran out of time, or stuck against the minion):
  // pause, or change direction
  if (d <= step || enemy.modeTimer <= 0 || blocked) {
    if (Math.random() < c.pauseChance) {
      enemy.mode = "pause";
      enemy.modeTimer = randomBetween(c.pauseMin, c.pauseMax);
    } else {
      startWalk(enemy, obstacles);
    }
  }
}

// Open, keep, or close the enemy's attack opportunity for this frame.
// Returns true when an opportunity was just missed.
function updateOpportunity(enemy, inRange, now) {
  const graceMs = ATTACK_RANGE_CONFIG.outOfRangeGrace * 1000;
  if (inRange) {
    if (!enemy.opportunity) enemy.opportunity = { startedAt: now, outSince: null };
    else enemy.opportunity.outSince = null; // came back in time: same opportunity
    return false;
  }
  if (!enemy.opportunity) return false;
  if (enemy.opportunity.outSince === null) enemy.opportunity.outSince = now;
  if (now - enemy.opportunity.outSince >= graceMs) {
    enemy.opportunity = null; // closed, so it can only be counted once
    return true;
  }
  return false;
}

function addText(state, text, x, y, color) {
  const p = clampToArena(x, y, 30); // keep messages readable near the edges
  state.texts.push({ text, x: p.x, y: p.y, color, age: 0 });
}

const AttackRangeModule = {
  createState(level = DEFAULT_DIFFICULTY) {
    return {
      difficulty: level,
      settings: getDifficultySettings("attackRange", level),
      enemy: null,
      respawnTimer: 0.3,
      texts: [],
      // reactionTimes, attackDistances and rangeUtilizations get one entry per
      // landed attack, all measured when the attack command was issued.
      stats: { hits: 0, missed: 0, reactionTimes: [], attackDistances: [], rangeUtilizations: [] },
    };
  },

  update(state, { player, dt, now, lane = null, targets = [] }) {
    // Age floating messages
    for (const t of state.texts) t.age += dt;
    state.texts = state.texts.filter((t) => t.age < ATTACK_RANGE_CONFIG.textLife);

    // Waiting for the next enemy
    if (!state.enemy) {
      state.respawnTimer -= dt;
      if (state.respawnTimer <= 0) {
        state.enemy = spawnEnemy(player, lane, targets, state.settings.enemySpeed);
      }
      return;
    }

    const enemy = state.enemy;
    // In a shared lane, keep away from the other units (the minion)
    updateEnemyMovement(enemy, dt, lane ? targets.filter((t) => t !== enemy) : []);
    enemy.age += dt;

    if (updateOpportunity(enemy, isInAttackRange(player, enemy), now)) {
      state.stats.missed += 1;
      addText(state, "Missed", enemy.x, enemy.y - 24, COLORS.textMiss);
    }

    // Lifetime over: the enemy leaves. An opportunity still open counts as missed.
    if (enemy.age >= ATTACK_RANGE_CONFIG.lifetime) {
      if (enemy.opportunity) {
        state.stats.missed += 1;
        addText(state, "Missed", enemy.x, enemy.y - 24, COLORS.textMiss);
      }
      state.enemy = null;
      state.respawnTimer = ATTACK_RANGE_CONFIG.respawnDelay;
    }
  },

  hitTest(state, point) {
    const enemy = state.enemy;
    if (!enemy) return null;
    const d = distance(point.x, point.y, enemy.x, enemy.y);
    return d <= enemy.radius + ATTACK_RANGE_CONFIG.clickTolerance ? d : null;
  },

  getAttackTargets(state) {
    return state.enemy ? [state.enemy] : [];
  },

  handleRightClick(state, point, env) {
    if (this.hitTest(state, point) === null) return false; // not our click: let the player move
    return this.attackTarget(state, state.enemy, env);
  },

  // Shared by right-click and Attack Move, so both score the same way.
  attackTarget(state, enemy, { player, now }) {
    if (isAttacking(player)) return true; // ignore clicks during a windup

    if (isInAttackRange(player, enemy)) {
      // Reaction time is the player's: measured at the click, not when the
      // windup finishes. It only counts if the attack actually lands.
      // Entry is checked once per frame, so a click can land just before it was recorded
      const enteredAt = enemy.opportunity?.startedAt ?? now;
      const reaction = Math.max(0, now - enteredAt);
      // Attack distance and range utilization: also taken at the command
      const range = measureAttackRange(player, enemy);
      startAttack(player, now, {
        target: enemy,
        isValid: () => state.enemy === enemy,
        onLand: () => {
          state.stats.hits += 1;
          state.stats.reactionTimes.push(reaction);
          state.stats.attackDistances.push(range.attackDistance);
          state.stats.rangeUtilizations.push(range.utilization);
          addText(state, `Hit ${Math.round(reaction)} ms`, enemy.x, enemy.y - 24, COLORS.textHit);
          state.enemy = null;
          state.respawnTimer = ATTACK_RANGE_CONFIG.respawnDelay;
        },
        onCancel: (reason) => {
          if (reason === "range") {
            addText(state, "Out of Range", enemy.x, enemy.y - 24, COLORS.textWarn);
          }
        },
      });
    } else {
      addText(state, "Out of Range", enemy.x, enemy.y - 24, COLORS.textWarn);
    }
    return true; // the command was used on the enemy, so the player does not move
  },

  renderAbove(ctx, state) {
    const enemy = state.enemy;
    if (enemy) {
      ctx.fillStyle = COLORS.enemy;
      ctx.strokeStyle = COLORS.enemyRing;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(enemy.x, enemy.y, enemy.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    ctx.font = "600 16px 'Chakra Petch', 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    for (const t of state.texts) {
      const progress = t.age / ATTACK_RANGE_CONFIG.textLife;
      ctx.globalAlpha = 1 - progress;
      ctx.fillStyle = t.color;
      ctx.fillText(t.text, t.x, t.y - progress * 18);
    }
    ctx.globalAlpha = 1;
  },

  getStats(state) {
    const last = (list) => (list.length ? list[list.length - 1] : null);
    const average = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
    const { reactionTimes, attackDistances, rangeUtilizations } = state.stats;
    return {
      hits: state.stats.hits,
      missed: state.stats.missed,
      lastReaction: last(reactionTimes),
      avgReaction: average(reactionTimes),
      lastAttackDistance: last(attackDistances),
      avgAttackDistance: average(attackDistances),
      lastUtilization: last(rangeUtilizations),
      avgUtilization: average(rangeUtilizations),
    };
  },
};

// ============================================================
// MODULE: LAST-HIT TRAINING
// One stationary minion at a time. It takes a chunk of damage at
// irregular intervals (like being hit by other minions). The player
// has a fixed attack damage and an attack cooldown, so they must wait
// until the minion's HP is at or below their damage, then attack.
// ============================================================
const LAST_HIT_CONFIG = {
  minionSize: 26, // side of the square minion
  maxHp: 420,
  tickDamageMin: 28, // damage per automatic HP drop
  tickDamageMax: 52,
  tickIntervalMin: 0.6, // seconds between automatic HP drops
  tickIntervalMax: 1.1,
  // Player damage (as a share of max HP) comes from DIFFICULTY.lastHit.
  attackCooldown: 0.9, // seconds; stops spam-clicking from always winning
  respawnDelay: 0.8,
  spawnMinDistance: 70, // minion spawns this far from the player at least…
  spawnMaxDistance: 300, // …and at most this far
  clickTolerance: 4,
  textLife: 0.9,
};

// Fixed damage of the player's attack at a given share of max HP
// (normal: 20% of 420 = 84).
function getPlayerDamage(percent = getDifficultySettings("lastHit").lastHitPercent) {
  return Math.round(LAST_HIT_CONFIG.maxHp * percent);
}

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

// With a lane: right next to the anchor, away from other units.
// Without a lane: the original behavior (somewhere near the player).
function spawnMinion(player, lane = null, others = []) {
  const half = LAST_HIT_CONFIG.minionSize / 2;
  let pos;
  if (lane) {
    pos = pickLaneSpawn(lane, {
      minDist: 0,
      maxDist: LANE_CONFIG.minionSpread,
      margin: half + 24,
      others,
      player,
      preferOutOfRange: false,
      radius: half,
    });
  } else {
    const angle = Math.random() * Math.PI * 2;
    const dist = randomBetween(LAST_HIT_CONFIG.spawnMinDistance, LAST_HIT_CONFIG.spawnMaxDistance);
    pos = clampToArena(
      player.x + Math.cos(angle) * dist,
      player.y + Math.sin(angle) * dist,
      half + 24 // leave room for the health bar
    );
  }
  return {
    x: pos.x,
    y: pos.y,
    half,
    radius: half, // used by the shared range check
    hp: LAST_HIT_CONFIG.maxHp,
    nextTickIn: randomBetween(LAST_HIT_CONFIG.tickIntervalMin, LAST_HIT_CONFIG.tickIntervalMax),
  };
}

function drawFloatingTexts(ctx, texts, life) {
  ctx.font = "600 16px 'Chakra Petch', 'Segoe UI', sans-serif";
  ctx.textAlign = "center";
  for (const t of texts) {
    const progress = t.age / life;
    ctx.globalAlpha = 1 - progress;
    ctx.fillStyle = t.color;
    ctx.fillText(t.text, t.x, t.y - progress * 18);
  }
  ctx.globalAlpha = 1;
}

function endMinion(state) {
  state.minion = null;
  state.respawnTimer = LAST_HIT_CONFIG.respawnDelay;
}

const LastHitModule = {
  createState(level = DEFAULT_DIFFICULTY) {
    return {
      difficulty: level,
      settings: getDifficultySettings("lastHit", level),
      minion: null,
      respawnTimer: 0.3,
      cooldownUntil: 0, // timestamp (ms) when the player can attack again
      texts: [],
      stats: { hits: 0, missed: 0 },
    };
  },

  update(state, { player, dt, lane = null, targets = [] }) {
    for (const t of state.texts) t.age += dt;
    state.texts = state.texts.filter((t) => t.age < LAST_HIT_CONFIG.textLife);

    if (!state.minion) {
      state.respawnTimer -= dt;
      if (state.respawnTimer <= 0) state.minion = spawnMinion(player, lane, targets);
      return;
    }

    const minion = state.minion;
    minion.nextTickIn -= dt;
    if (minion.nextTickIn <= 0) {
      minion.hp -= Math.round(
        randomBetween(LAST_HIT_CONFIG.tickDamageMin, LAST_HIT_CONFIG.tickDamageMax)
      );
      minion.nextTickIn = randomBetween(
        LAST_HIT_CONFIG.tickIntervalMin,
        LAST_HIT_CONFIG.tickIntervalMax
      );
    }

    // Died without the player's last hit
    if (minion.hp <= 0) {
      state.stats.missed += 1;
      addText(state, "Missed last hit", minion.x, minion.y - 30, COLORS.textMiss);
      endMinion(state);
    }
  },

  hitTest(state, point) {
    const m = state.minion;
    if (!m) return null;
    const reach = m.half + LAST_HIT_CONFIG.clickTolerance;
    const onMinion = Math.abs(point.x - m.x) <= reach && Math.abs(point.y - m.y) <= reach;
    return onMinion ? distance(point.x, point.y, m.x, m.y) : null;
  },

  getAttackTargets(state) {
    return state.minion ? [state.minion] : [];
  },

  handleRightClick(state, point, env) {
    if (this.hitTest(state, point) === null) return false;
    return this.attackTarget(state, state.minion, env);
  },

  // Shared by right-click and Attack Move, so both score the same way.
  attackTarget(state, m, { player, now }) {
    if (isAttacking(player)) return true; // ignore clicks during a windup

    if (!isInAttackRange(player, m)) {
      addText(state, "Out of Range", m.x, m.y - 30, COLORS.textWarn);
      return true;
    }
    if (now < state.cooldownUntil) {
      addText(state, "Not ready", m.x, m.y - 30, COLORS.textWarn);
      return true;
    }

    // The 0.9 s cooldown runs from the click, as before. A cancelled
    // attack gives it back, since no attack happened.
    const previousCooldown = state.cooldownUntil;
    state.cooldownUntil = now + LAST_HIT_CONFIG.attackCooldown * 1000;

    startAttack(player, now, {
      target: m,
      // If the minion dies naturally during the windup, update() has already
      // counted the miss and removed it, so the attack is cancelled.
      isValid: () => state.minion === m,
      onLand: () => {
        m.hp -= getPlayerDamage(state.settings.lastHitPercent);
        if (m.hp <= 0) {
          state.stats.hits += 1;
          addText(state, "Last hit!", m.x, m.y - 30, COLORS.textLastHit);
          endMinion(state);
        } else {
          addText(state, "Too early", m.x, m.y - 30, COLORS.textWarn);
        }
      },
      onCancel: () => {
        state.cooldownUntil = previousCooldown;
      },
    });
    return true;
  },

  renderAbove(ctx, state, { player, now }) {
    const m = state.minion;
    if (m) {
      // Square body, so it's easy to tell apart from the round enemy
      ctx.fillStyle = COLORS.minion;
      ctx.strokeStyle = COLORS.minionRing;
      ctx.lineWidth = 3;
      ctx.fillRect(m.x - m.half, m.y - m.half, m.half * 2, m.half * 2);
      ctx.strokeRect(m.x - m.half, m.y - m.half, m.half * 2, m.half * 2);

      // Health bar. A tick marks the last-hit line; once HP is at or below
      // the player's damage, the bar turns gold and gets a bright outline.
      const w = 52;
      const h = 7;
      const bx = m.x - w / 2;
      const by = m.y - m.half - 13;
      const ratio = Math.max(0, m.hp) / LAST_HIT_CONFIG.maxHp;
      const killable = m.hp <= getPlayerDamage(state.settings.lastHitPercent);
      ctx.fillStyle = COLORS.hpBack;
      ctx.fillRect(bx - 1, by - 1, w + 2, h + 2);
      ctx.fillStyle = killable ? COLORS.hpLastHit : COLORS.hpFill;
      ctx.fillRect(bx, by, w * ratio, h);
      if (killable) {
        ctx.strokeStyle = COLORS.hpLastHit;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(bx - 2.5, by - 2.5, w + 5, h + 5);
      }
      const tickX = bx + w * state.settings.lastHitPercent;
      ctx.fillStyle = COLORS.hpThreshold;
      ctx.fillRect(tickX - 1, by - 2, 2, h + 4);
    }

    // Attack cooldown: a thin arc around the player that empties as it recovers
    const remaining = (state.cooldownUntil - now) / (LAST_HIT_CONFIG.attackCooldown * 1000);
    if (remaining > 0) {
      ctx.strokeStyle = COLORS.cooldown;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(
        player.x,
        player.y,
        player.radius + 6,
        -Math.PI / 2,
        -Math.PI / 2 + remaining * Math.PI * 2
      );
      ctx.stroke();
    }

    drawFloatingTexts(ctx, state.texts, LAST_HIT_CONFIG.textLife);
  },

  getStats(state) {
    const { hits, missed } = state.stats;
    const total = hits + missed;
    return { hits, missed, accuracy: total ? hits / total : null };
  },
};

// ============================================================
// MODULE: DODGE TRAINING
// Projectiles fire from points near the arena border, aimed at where
// the player is at that moment, then fly straight (no homing). Touching
// the player is a hit; leaving the arena untouched is a dodge.
// This module has no hitTest/handleRightClick, so it never takes a
// right-click: movement and attacks work exactly as before.
// ============================================================
const DODGE_CONFIG = {
  // Speed and radius (drawn size = collision radius) come from DIFFICULTY.dodge.
  spawnIntervalMin: 1.6, // seconds between shots
  spawnIntervalMax: 2.4,
  firstShotDelay: 1.2, // seconds after the module is turned on
  borderInset: 6, // projectiles start this far inside the arena edge
  minSpawnDistance: 300, // keep the start point at least this far from the player
  trailLength: 34, // drawn only; not part of the hitbox
  hitFlash: 0.35, // seconds the player's red ring shows after a hit
  textLife: 0.9,
};

// A random point near one of the four borders, far enough from the player
// to leave reaction time. Tries several points and keeps the farthest.
function pickProjectileSpawn(player) {
  const c = DODGE_CONFIG;
  const inset = c.borderInset;
  let best = null;
  for (let i = 0; i < 10; i++) {
    const edge = Math.floor(Math.random() * 4);
    const along = Math.random();
    let x, y;
    if (edge === 0) { x = inset + along * (ARENA.width - 2 * inset); y = inset; }
    else if (edge === 1) { x = ARENA.width - inset; y = inset + along * (ARENA.height - 2 * inset); }
    else if (edge === 2) { x = inset + along * (ARENA.width - 2 * inset); y = ARENA.height - inset; }
    else { x = inset; y = inset + along * (ARENA.height - 2 * inset); }
    const d = distance(x, y, player.x, player.y);
    if (!best || d > best.d) best = { x, y, d };
    if (d >= c.minSpawnDistance) break;
  }
  return { x: best.x, y: best.y };
}

// Velocity is fixed at fire time from the player's position then.
function fireProjectile(player, settings = getDifficultySettings("dodge")) {
  const start = pickProjectileSpawn(player);
  const dx = player.x - start.x;
  const dy = player.y - start.y;
  const len = Math.hypot(dx, dy) || 1;
  return {
    x: start.x,
    y: start.y,
    radius: settings.projectileRadius,
    vx: (dx / len) * settings.projectileSpeed,
    vy: (dy / len) * settings.projectileSpeed,
  };
}

function projectileHitsPlayer(projectile, player) {
  return (
    distance(projectile.x, projectile.y, player.x, player.y) <=
    projectile.radius + player.radius
  );
}

// Fully past the arena edge (it starts inside, so this can't fire at spawn).
function projectileLeftArena(p) {
  return (
    p.x < -p.radius || p.x > ARENA.width + p.radius ||
    p.y < -p.radius || p.y > ARENA.height + p.radius
  );
}

const DodgeModule = {
  createState(level = DEFAULT_DIFFICULTY) {
    return {
      difficulty: level,
      settings: getDifficultySettings("dodge", level),
      projectiles: [],
      spawnTimer: DODGE_CONFIG.firstShotDelay,
      hitFlash: 0,
      texts: [],
      stats: { fired: 0, hits: 0, dodges: 0 },
    };
  },

  update(state, { player, dt }) {
    for (const t of state.texts) t.age += dt;
    state.texts = state.texts.filter((t) => t.age < DODGE_CONFIG.textLife);
    state.hitFlash = Math.max(0, state.hitFlash - dt);

    state.spawnTimer -= dt;
    if (state.spawnTimer <= 0) {
      state.projectiles.push(fireProjectile(player, state.settings));
      state.stats.fired += 1;
      state.spawnTimer = randomBetween(DODGE_CONFIG.spawnIntervalMin, DODGE_CONFIG.spawnIntervalMax);
    }

    // Each projectile ends exactly once: as a hit or as a dodge.
    const remaining = [];
    for (const p of state.projectiles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (projectileHitsPlayer(p, player)) {
        state.stats.hits += 1;
        state.hitFlash = DODGE_CONFIG.hitFlash;
        addText(state, "Hit", player.x, player.y - player.radius - 14, COLORS.playerHit);
      } else if (projectileLeftArena(p)) {
        state.stats.dodges += 1;
      } else {
        remaining.push(p);
      }
    }
    state.projectiles = remaining;
  },

  renderAbove(ctx, state, { player }) {
    for (const p of state.projectiles) {
      // Trail behind the projectile (visual only)
      const speed = Math.hypot(p.vx, p.vy) || 1;
      const tx = p.x - (p.vx / speed) * DODGE_CONFIG.trailLength;
      const ty = p.y - (p.vy / speed) * DODGE_CONFIG.trailLength;
      ctx.strokeStyle = COLORS.projectileTrail;
      ctx.lineWidth = p.radius * 1.4;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.lineCap = "butt";

      // Body; the outline is the collision circle
      ctx.fillStyle = COLORS.projectile;
      ctx.strokeStyle = COLORS.projectileEdge;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    if (state.hitFlash > 0) {
      ctx.globalAlpha = state.hitFlash / DODGE_CONFIG.hitFlash;
      ctx.strokeStyle = COLORS.playerHit;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(player.x, player.y, player.radius + 3, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    drawFloatingTexts(ctx, state.texts, DODGE_CONFIG.textLife);
  },

  getStats(state) {
    const { fired, hits, dodges } = state.stats;
    const resolved = hits + dodges;
    return { fired, hits, dodges, dodgeRate: resolved ? dodges / resolved : null };
  },
};

// Module id → logic.
const MODULE_LOGIC = {
  attackRange: AttackRangeModule,
  lastHit: LastHitModule,
  dodge: DodgeModule,
};

// Decide who gets a right-click. Every active module reports whether the
// point is on its target; only the closest target's module handles the
// click, so one click can never attack in two modules. Returns true if a
// module used the click, false if it should become a move command.
function routeRightClick(active, point, env) {
  let bestId = null;
  let bestDistance = Infinity;
  for (const id in active) {
    const d = MODULE_LOGIC[id].hitTest?.(active[id], point);
    if (d !== null && d !== undefined && d < bestDistance) {
      bestDistance = d;
      bestId = id;
    }
  }
  if (bestId === null) return false;
  return MODULE_LOGIC[bestId].handleRightClick(active[bestId], point, env);
}

// ============================================================
// ATTACK MOVE
// A, then left-click: attack the best target already in range, or walk
// to the clicked point if there is none. Targets come from each active
// module's getAttackTargets (Dodge has none), and the attack itself goes
// through that module's attackTarget, so windup, damage, cooldown and
// scoring are exactly the same as a right-click on the target.
// ============================================================
const ATTACK_MOVE_TARGETING = {
  cursor: "cursor", // closest to the click
  player: "player", // closest to the player
};

// Every unit any active module currently has (Dodge has none).
function collectAttackTargets(active) {
  const targets = [];
  for (const id in active) {
    const list = MODULE_LOGIC[id].getAttackTargets?.(active[id]);
    if (list) targets.push(...list);
  }
  return targets;
}

// Lane lifecycle: a lane exists exactly while Last-Hit and Attack Range are
// both enabled. It's created when the second one turns on (built around a
// unit that's already on the field, if any) and stays fixed until either is
// turned off. Returns the lane to keep (the same object, a new one, or null).
function syncLane(lane, active, player) {
  const both = Boolean(active.lastHit && active.attackRange);
  if (!both) return null;
  if (lane) return lane;
  const minion = LastHitModule.getAttackTargets(active.lastHit)[0];
  const enemy = AttackRangeModule.getAttackTargets(active.attackRange)[0];
  const seed = minion ?? (enemy ? enemy.home : null);
  return createLane(player, seed);
}

// Bring the active modules in line with what's enabled and each module's
// difficulty. A module that is turned off, or whose difficulty changed, first
// has any attack aimed at one of its units cancelled (so it can't land on a
// discarded state), then is removed or recreated fresh: new units and zeroed
// stats at the new level. Other modules and the player are left alone.
// Returns the ids of the modules that were restarted.
function syncModules(active, enabled, difficulty, player) {
  const restarted = [];
  for (const id of Object.keys(MODULE_LOGIC)) {
    const level = difficulty[id] ?? DEFAULT_DIFFICULTY;
    const state = active[id];
    if (state && (!enabled[id] || state.difficulty !== level)) {
      const units = MODULE_LOGIC[id].getAttackTargets?.(state) ?? [];
      if (player.attack && units.includes(player.attack.target)) cancelAttack(player, "reset");
      delete active[id];
      if (enabled[id]) restarted.push(id);
    }
    if (enabled[id] && !active[id]) active[id] = MODULE_LOGIC[id].createState(level);
  }
  return restarted;
}

// Returns { id, target } for the single chosen target, or null.
function pickAttackMoveTarget(active, point, player, targeting) {
  const from = targeting === ATTACK_MOVE_TARGETING.player ? player : point;
  let best = null;
  let bestDistance = Infinity;
  for (const id in active) {
    const targets = MODULE_LOGIC[id].getAttackTargets?.(active[id]) ?? [];
    for (const target of targets) {
      if (!isInAttackRange(player, target)) continue; // MVP: only targets already in range
      const d = distance(from.x, from.y, target.x, target.y);
      if (d < bestDistance) {
        bestDistance = d;
        best = { id, target };
      }
    }
  }
  return best;
}

// Returns true if an attack was attempted, false if the caller should move.
function issueAttackMove(active, point, env, targeting) {
  const choice = pickAttackMoveTarget(active, point, env.player, targeting);
  if (!choice) return false;
  return MODULE_LOGIC[choice.id].attackTarget(active[choice.id], choice.target, env);
}

// Keyboard shortcuts must not fire while the person is typing.
function isTypingTarget(element) {
  if (!element) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const nonText = ["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image"];
  return !nonText.includes((element.type || "text").toLowerCase());
}

function drawAttackMoveReticle(ctx, point) {
  ctx.strokeStyle = COLORS.attackMove;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(point.x, point.y, 10, 0, Math.PI * 2);
  ctx.moveTo(point.x - 16, point.y);
  ctx.lineTo(point.x - 5, point.y);
  ctx.moveTo(point.x + 5, point.y);
  ctx.lineTo(point.x + 16, point.y);
  ctx.moveTo(point.x, point.y - 16);
  ctx.lineTo(point.x, point.y - 5);
  ctx.moveTo(point.x, point.y + 5);
  ctx.lineTo(point.x, point.y + 16);
  ctx.stroke();
}

// ============================================================
// TRAINING SESSIONS AND HISTORY (no React)
// A session record is plain JSON. Results reuse each module's getStats,
// keeping only the fields listed below, so scoring definitions don't change.
// ============================================================
const SESSION_RECORD_VERSION = 1;
const HISTORY_STORAGE_KEY = "mechanics-lab-history";
const HISTORY_BACKUP_KEY = "mechanics-lab-history-unreadable";
const HISTORY_LIMIT = 200; // oldest sessions are dropped beyond this

const MODULE_ORDER = ["lastHit", "dodge", "attackRange"];

// Which stats each module's results keep: [field, label, kind]
// kind: "count" (whole number), "percent" (0–1 or null), "ms" (number or null)
const RESULT_FIELDS = {
  lastHit: [
    ["hits", "Successful last hits", "count"],
    ["missed", "Missed last hits", "count"],
    ["accuracy", "Accuracy", "percent"],
  ],
  dodge: [
    ["fired", "Projectiles fired", "count"],
    ["hits", "Hits taken", "count"],
    ["dodges", "Successful dodges", "count"],
    ["dodgeRate", "Dodge rate", "percent"],
  ],
  attackRange: [
    ["hits", "Successful attacks", "count"],
    ["missed", "Missed opportunities", "count"],
    ["avgReaction", "Average reaction time", "ms"],
    ["avgUtilization", "Average range utilization", "percent"],
  ],
};

function newSessionId() {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  } catch {
    // fall through
  }
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// What the person chose before pressing Start. Only enabled modules are kept.
function makeSessionConfig(enabled, difficulty, controls) {
  const modules = MODULE_ORDER.filter((id) => enabled[id] && MODULE_LOGIC[id]);
  return {
    modules,
    difficulty: Object.fromEntries(modules.map((id) => [id, difficulty[id] ?? DEFAULT_DIFFICULTY])),
    controls: { targeting: controls.targeting, showRange: Boolean(controls.showRange) },
  };
}

function pickResults(moduleId, stats) {
  return Object.fromEntries(
    RESULT_FIELDS[moduleId].map(([field]) => [field, stats?.[field] ?? (field === "hits" ? 0 : null)])
  );
}

function buildSessionRecord({ id, startedAt, endedAt, activeMs, config, moduleStats }) {
  return {
    version: SESSION_RECORD_VERSION,
    id,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    durationMs: Math.max(0, endedAt - startedAt),
    activeMs: Math.max(0, Math.round(activeMs)),
    modules: [...config.modules],
    difficulty: { ...config.difficulty },
    controls: { ...config.controls },
    results: Object.fromEntries(config.modules.map((m) => [m, pickResults(m, moduleStats[m])])),
  };
}

// Check one stored session and return a clean copy, or null if it can't be used.
function validateSession(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id) return null;
  const started = Date.parse(raw.startedAt);
  if (!Number.isFinite(started)) return null;
  const durationMs = Number(raw.durationMs);
  if (!Number.isFinite(durationMs) || durationMs < 0) return null;
  if (!Array.isArray(raw.modules)) return null;
  const modules = MODULE_ORDER.filter((m) => raw.modules.includes(m));
  if (modules.length === 0 || modules.length !== new Set(raw.modules).size) return null;

  const difficulty = {};
  const results = {};
  for (const m of modules) {
    const level = raw.difficulty?.[m];
    if (!DIFFICULTY_LEVELS.includes(level)) return null;
    difficulty[m] = level;
    const r = raw.results?.[m];
    if (!r || typeof r !== "object") return null;
    const clean = {};
    for (const [field, , kind] of RESULT_FIELDS[m]) {
      const v = r[field];
      if (kind === "count") {
        if (!Number.isInteger(v) || v < 0) return null;
      } else if (v !== null && !(typeof v === "number" && Number.isFinite(v) && v >= 0)) {
        return null;
      }
      if (kind === "percent" && v !== null && v > 1 + 1e-9) return null;
      clean[field] = v;
    }
    results[m] = clean;
  }
  const endedParsed = Date.parse(raw.endedAt);
  const targeting = Object.values(ATTACK_MOVE_TARGETING).includes(raw.controls?.targeting)
    ? raw.controls.targeting
    : ATTACK_MOVE_TARGETING.cursor;
  return {
    version: SESSION_RECORD_VERSION,
    id: raw.id,
    startedAt: new Date(started).toISOString(),
    endedAt: new Date(Number.isFinite(endedParsed) ? endedParsed : started + durationMs).toISOString(),
    durationMs,
    activeMs: Number.isFinite(Number(raw.activeMs)) ? Math.max(0, Number(raw.activeMs)) : durationMs,
    modules,
    difficulty,
    controls: { targeting, showRange: Boolean(raw.controls?.showRange) },
    results,
  };
}

// Newest first, one entry per id, capped.
function normalizeHistory(sessions) {
  const seen = new Set();
  const out = [];
  for (const s of [...sessions].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(s);
  }
  return out.slice(0, HISTORY_LIMIT);
}

// Turn whatever was stored into a clean list. Accepts the current envelope
// { version, sessions } and an older bare array. Never throws.
// Returns { sessions, skipped, unreadable }.
function parseStoredHistory(text) {
  if (text === null || text === undefined || text === "") return { sessions: [], skipped: 0, unreadable: false };
  let data;
  try {
    data = typeof text === "string" ? JSON.parse(text) : text;
  } catch {
    return { sessions: [], skipped: 0, unreadable: true };
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.sessions) ? data.sessions : null;
  if (!list) return { sessions: [], skipped: 0, unreadable: true };
  const valid = list.map(validateSession).filter(Boolean);
  return { sessions: normalizeHistory(valid), skipped: list.length - valid.length, unreadable: false };
}

function serializeHistory(sessions) {
  return JSON.stringify({ version: SESSION_RECORD_VERSION, sessions });
}

// Where history is kept. Prefers localStorage; if the page can't use it
// (some sandboxed previews block it), falls back to the Claude artifact
// storage API when present, and otherwise to memory for this visit only.
// All methods are async and never throw.
async function createHistoryStore() {
  try {
    const ls = window.localStorage;
    const probe = "__mechanics_lab_probe__";
    ls.setItem(probe, "1");
    ls.removeItem(probe);
    return {
      kind: "localStorage",
      async read(key) {
        return ls.getItem(key);
      },
      async write(key, value) {
        ls.setItem(key, value);
      },
    };
  } catch {
    // localStorage unavailable
  }
  if (typeof window !== "undefined" && window.storage?.get && window.storage?.set) {
    return {
      kind: "artifactStorage",
      async read(key) {
        try {
          const r = await window.storage.get(key, false);
          return r ? r.value : null;
        } catch {
          return null; // missing key
        }
      },
      async write(key, value) {
        const r = await window.storage.set(key, value, false);
        if (!r) throw new Error("storage write failed");
      },
    };
  }
  const memory = {};
  return {
    kind: "memory",
    async read(key) {
      return memory[key] ?? null;
    },
    async write(key, value) {
      memory[key] = value;
    },
  };
}

// Load history. Unreadable data is copied to a backup key before anything
// can overwrite it. Returns { sessions, skipped, unreadable, error }.
async function loadHistory(store) {
  let text = null;
  try {
    text = await store.read(HISTORY_STORAGE_KEY);
  } catch (e) {
    return { sessions: [], skipped: 0, unreadable: false, error: String(e?.message ?? e) };
  }
  const parsed = parseStoredHistory(text);
  if (parsed.unreadable || parsed.skipped > 0) {
    try {
      await store.write(HISTORY_BACKUP_KEY, String(text));
    } catch {
      // best effort
    }
  }
  return { ...parsed, error: null };
}

async function saveHistory(store, sessions) {
  try {
    await store.write(HISTORY_STORAGE_KEY, serializeHistory(sessions));
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
}

// ============================================================
// TRAINING PRESETS (no React)
// A preset is a named, saved session configuration ({ modules, difficulty,
// controls }, the same shape makeSessionConfig produces). Presets are kept
// under their own storage key. Sessions copy the configuration when they
// start, so editing or deleting a preset never touches saved results.
// ============================================================
const PRESET_RECORD_VERSION = 1;
const PRESETS_STORAGE_KEY = "mechanics-lab-presets";
const PRESETS_BACKUP_KEY = "mechanics-lab-presets-unreadable";
const PRESET_LIMIT = 100;
const PRESET_NAME_MAX = 40;

// Check a session configuration and return a clean copy, or null.
function validateConfig(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.modules)) return null;
  const modules = MODULE_ORDER.filter((m) => raw.modules.includes(m));
  if (modules.length === 0 || modules.length !== new Set(raw.modules).size) return null;
  const difficulty = {};
  for (const m of modules) {
    const level = raw.difficulty?.[m];
    if (!DIFFICULTY_LEVELS.includes(level)) return null;
    difficulty[m] = level;
  }
  const targeting = Object.values(ATTACK_MOVE_TARGETING).includes(raw.controls?.targeting)
    ? raw.controls.targeting
    : ATTACK_MOVE_TARGETING.cursor;
  return { modules, difficulty, controls: { targeting, showRange: Boolean(raw.controls?.showRange) } };
}

function configsEqual(a, b) {
  return JSON.stringify(validateConfig(a)) === JSON.stringify(validateConfig(b));
}

// Trimmed name with inner whitespace collapsed.
function cleanPresetName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim();
}

// Returns an error message, or null if the name can be used. exceptId lets a
// preset keep its own name when renaming.
function checkPresetName(name, presets, exceptId = null) {
  const clean = cleanPresetName(name);
  if (!clean) return "Enter a name for the preset.";
  if (clean.length > PRESET_NAME_MAX) return `Keep the name under ${PRESET_NAME_MAX + 1} characters.`;
  const taken = presets.some((p) => p.id !== exceptId && p.name.toLowerCase() === clean.toLowerCase());
  return taken ? "A preset with that name already exists." : null;
}

// Each returns { preset } or { error }. They never change their inputs.
function createPreset(name, config, presets, now = Date.now(), id = newSessionId()) {
  const nameError = checkPresetName(name, presets);
  if (nameError) return { error: nameError };
  const clean = validateConfig(config);
  if (!clean) return { error: "Enable at least one training module first." };
  if (presets.length >= PRESET_LIMIT) return { error: `You can keep up to ${PRESET_LIMIT} presets.` };
  const stamp = new Date(now).toISOString();
  return {
    preset: { version: PRESET_RECORD_VERSION, id, name: cleanPresetName(name), config: clean, createdAt: stamp, updatedAt: stamp },
  };
}

function renamePreset(preset, name, presets, now = Date.now()) {
  const nameError = checkPresetName(name, presets, preset.id);
  if (nameError) return { error: nameError };
  return { preset: { ...preset, name: cleanPresetName(name), updatedAt: new Date(now).toISOString() } };
}

function overwritePreset(preset, config, now = Date.now()) {
  const clean = validateConfig(config);
  if (!clean) return { error: "Enable at least one training module first." };
  return { preset: { ...preset, config: clean, updatedAt: new Date(now).toISOString() } };
}

// The settings-UI state a preset stands for. Modules the preset leaves off
// keep whatever difficulty is currently selected for them.
function presetToSettings(preset, currentDifficulty) {
  const { modules, difficulty, controls } = preset.config;
  return {
    enabled: Object.fromEntries(MODULE_ORDER.map((m) => [m, modules.includes(m)])),
    difficulty: { ...currentDifficulty, ...difficulty },
    controls: { ...controls },
  };
}

function validatePreset(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id) return null;
  const name = cleanPresetName(raw.name);
  if (!name || name.length > PRESET_NAME_MAX) return null;
  const config = validateConfig(raw.config);
  if (!config) return null;
  const created = Date.parse(raw.createdAt);
  if (!Number.isFinite(created)) return null;
  const updated = Date.parse(raw.updatedAt);
  return {
    version: PRESET_RECORD_VERSION,
    id: raw.id,
    name,
    config,
    createdAt: new Date(created).toISOString(),
    updatedAt: new Date(Number.isFinite(updated) && updated >= created ? updated : created).toISOString(),
  };
}

// Alphabetical, one entry per id and per name, capped.
function normalizePresets(presets) {
  const ids = new Set();
  const names = new Set();
  const out = [];
  const sorted = [...presets].sort(
    (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );
  for (const p of sorted) {
    const key = p.name.toLowerCase();
    if (ids.has(p.id) || names.has(key)) continue;
    ids.add(p.id);
    names.add(key);
    out.push(p);
  }
  return out.slice(0, PRESET_LIMIT);
}

// Same contract as parseStoredHistory: never throws.
function parseStoredPresets(text) {
  if (text === null || text === undefined || text === "") return { presets: [], skipped: 0, unreadable: false };
  let data;
  try {
    data = typeof text === "string" ? JSON.parse(text) : text;
  } catch {
    return { presets: [], skipped: 0, unreadable: true };
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.presets) ? data.presets : null;
  if (!list) return { presets: [], skipped: 0, unreadable: true };
  const valid = list.map(validatePreset).filter(Boolean);
  const presets = normalizePresets(valid);
  return { presets, skipped: list.length - presets.length, unreadable: false };
}

function serializePresets(presets) {
  return JSON.stringify({ version: PRESET_RECORD_VERSION, presets });
}

async function loadPresets(store) {
  let text = null;
  try {
    text = await store.read(PRESETS_STORAGE_KEY);
  } catch (e) {
    return { presets: [], skipped: 0, unreadable: false, error: String(e?.message ?? e) };
  }
  const parsed = parseStoredPresets(text);
  if (parsed.unreadable || parsed.skipped > 0) {
    try {
      await store.write(PRESETS_BACKUP_KEY, String(text));
    } catch {
      // best effort
    }
  }
  return { ...parsed, error: null };
}

async function savePresets(store, presets) {
  try {
    await store.write(PRESETS_STORAGE_KEY, serializePresets(presets));
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
}

function describeConfig(config) {
  return config.modules.map((m) => `${MODULE_NAMES[m]} (${DIFFICULTY_LABELS[config.difficulty[m]]})`).join(", ");
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function formatResultValue(value, kind) {
  if (value === null || value === undefined) return "–";
  if (kind === "percent") return `${Math.round(value * 100)}%`;
  if (kind === "ms") return `${Math.round(value)} ms`;
  return String(value);
}

// ============================================================
// REACT COMPONENTS
// ============================================================
// The arena. Gameplay only runs between startSession() and endSession(),
// which the parent calls through a ref. Before the first session and after
// one ends, the arena just draws its frozen state.
const ArenaCanvas = forwardRef(function ArenaCanvas({ onStatus, controls }, ref) {
  const canvasRef = useRef(null);
  const playerRef = useRef(createPlayer());
  const markerRef = useRef(null);
  // Attack Move: whether A mode is active, the cursor in arena units (null
  // when outside the arena), and the control settings from the panel.
  const attackMoveRef = useRef(false);
  const mouseRef = useRef(null);
  const controlsRef = useRef(controls);
  useEffect(() => {
    controlsRef.current = controls;
  }, [controls]);

  function setAttackMove(active) {
    attackMoveRef.current = active;
    // The reticle replaces the system cursor over the arena in A mode
    if (canvasRef.current) canvasRef.current.style.cursor = active ? "none" : "";
  }

  // Keyboard: A enters Attack Move, Escape leaves it. Ignored while typing
  // in a text field, and when Ctrl/Cmd/Alt is held (so Ctrl+A still works).
  useEffect(() => {
    function onKeyDown(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTypingTarget(event.target)) return;
      if (event.key === "a" || event.key === "A") {
        if (sessionRef.current.phase !== "running") return; // A only works while training
        event.preventDefault();
        setAttackMove(true);
      } else if (event.key === "Escape" && attackMoveRef.current) {
        setAttackMove(false);
      }
    }
    // Clicking anywhere outside the arena (e.g. the module panel) or leaving
    // the window also cancels A mode, so it can't linger unnoticed.
    function onMouseDownAnywhere(event) {
      if (event.target !== canvasRef.current && attackMoveRef.current) setAttackMove(false);
    }
    function onBlur() {
      setAttackMove(false);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDownAnywhere, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDownAnywhere, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  // id → module state, only for enabled modules. Lives in a ref so the
  // game loop can read and mutate it without triggering React renders.
  const activeModulesRef = useRef({});
  const renderScaleRef = useRef(1); // backing-store pixels per arena unit
  const laneRef = useRef(null); // shared lane, only while Last-Hit and Attack Range are both on

  // Size the canvas backing store to its on-screen size (including high-DPI
  // screens) so the bigger arena stays sharp at any window size. Game logic
  // and mouse input keep using arena units.
  useEffect(() => {
    const canvas = canvasRef.current;
    function resize() {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round((rect.width * dpr * ARENA.height) / ARENA.width);
      renderScaleRef.current = canvas.width / ARENA.width;
    }
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    window.addEventListener("resize", resize); // also catches zoom / DPR changes
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, []);

  // Session phase lives in a ref so the animation loop and input handlers
  // always see the current value (no stale React closures).
  // phase: "idle" (nothing started yet) | "running" | "ended"
  const sessionRef = useRef({ phase: "idle", activeMs: 0 });

  // Show the starting position in the readout before the first session
  useEffect(() => {
    onStatus(makeStatus());
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useImperativeHandle(ref, () => ({
    // Fresh player, fresh modules at the chosen difficulties, fresh lane.
    startSession(config) {
      const player = createPlayer();
      const active = {};
      const enabled = Object.fromEntries(config.modules.map((id) => [id, true]));
      syncModules(active, enabled, config.difficulty, player);
      playerRef.current = player;
      activeModulesRef.current = active;
      laneRef.current = syncLane(null, active, player);
      markerRef.current = null;
      setAttackMove(false);
      sessionRef.current = { phase: "running", activeMs: 0 };
    },
    // Freeze everything and return the final stats. Returns null if no
    // session is running, so a second End can't produce a second record.
    endSession() {
      if (sessionRef.current.phase !== "running") return null;
      const active = activeModulesRef.current;
      const moduleStats = {};
      for (const id in active) moduleStats[id] = MODULE_LOGIC[id].getStats(active[id]);
      const activeMs = sessionRef.current.activeMs;
      sessionRef.current = { phase: "ended", activeMs };
      cancelAttack(playerRef.current, "ended"); // a pending windup never lands
      setAttackMove(false);
      onStatus(makeStatus());
      return { moduleStats, activeMs };
    },
  }));

  function makeStatus() {
    const player = playerRef.current;
    const active = activeModulesRef.current;
    const moduleStats = {};
    for (const id in active) moduleStats[id] = MODULE_LOGIC[id].getStats(active[id]);
    return {
      x: Math.round(player.x),
      y: Math.round(player.y),
      moving: sessionRef.current.phase === "running" && Boolean(player.target),
      attacking: isAttacking(player),
      attackMove: attackMoveRef.current,
      moduleStats,
    };
  }

  // Game loop
  useEffect(() => {
    const ctx = canvasRef.current.getContext("2d");
    let frameId;
    let lastTime = performance.now();
    let statusTimer = 0;

    function frame(now) {
      // Cap dt so switching tabs doesn't cause a huge jump.
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      const running = sessionRef.current.phase === "running";
      const player = playerRef.current;
      if (running) {
        updatePlayer(player, dt);
        const marker = markerRef.current;
        if (marker) {
          marker.age += dt;
          if (marker.age >= marker.life) markerRef.current = null;
        }
        sessionRef.current.activeMs += dt * 1000;
      }

      const active = activeModulesRef.current;
      const env = {
        player,
        dt,
        now,
        lane: laneRef.current,
        // Every module's current units, read fresh whenever a module asks, so a
        // minion spawned earlier in this frame is already visible to the enemy.
        get targets() {
          return collectAttackTargets(active);
        },
      };
      if (running) {
        for (const id in active) MODULE_LOGIC[id].update(active[id], env);
        updatePlayerAttack(player, now);
      }

      // Draw in arena units; the canvas backing store matches the screen size.
      ctx.setTransform(renderScaleRef.current, 0, 0, renderScaleRef.current, 0, 0);
      drawArena(ctx);
      if (attackMoveRef.current || controlsRef.current.showRange) {
        drawAttackRangeOnce(ctx, player, now, attackMoveRef.current);
      }
      for (const id in active) MODULE_LOGIC[id].renderBelow?.(ctx, active[id], env);
      drawMarker(ctx, markerRef.current);
      drawPlayer(ctx, player);
      for (const id in active) MODULE_LOGIC[id].renderAbove?.(ctx, active[id], env);
      if (attackMoveRef.current && mouseRef.current) drawAttackMoveReticle(ctx, mouseRef.current);
      if (!running) drawSessionOverlay(ctx, sessionRef.current.phase);

      // Update the readout ~10 times per second, not every frame.
      statusTimer += dt;
      if (statusTimer > 0.1) {
        statusTimer = 0;
        if (running) onStatus(makeStatus());
      }

      frameId = requestAnimationFrame(frame);
    }

    frameId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(frameId);
  }, [onStatus]);

  // Convert a mouse event from screen pixels into arena coordinates.
  function toArenaCoords(event) {
    const rect = canvasRef.current.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * ARENA.width,
      y: ((event.clientY - rect.top) / rect.height) * ARENA.height,
    };
  }

  function handleMouseDown(event) {
    if (sessionRef.current.phase !== "running") return; // no input outside a session
    const { x, y } = toArenaCoords(event);
    const player = playerRef.current;

    // Left-click only does something in Attack Move mode
    if (event.button === 0) {
      if (!attackMoveRef.current) return;
      setAttackMove(false); // one command per A press
      const env = { player, now: performance.now() };
      const marker = { x, y, age: 0, life: 0.4, color: COLORS.attackMove };
      if (!issueAttackMove(activeModulesRef.current, { x, y }, env, controlsRef.current.targeting)) {
        // No target in range: Attack Move becomes a move to the clicked point
        cancelAttack(player, "moved");
        setMoveTarget(player, x, y);
        marker.x = player.target.x;
        marker.y = player.target.y;
      }
      markerRef.current = marker;
      return;
    }

    if (event.button !== 2) return;
    // A right-click cancels Attack Move mode, then works as usual
    if (attackMoveRef.current) setAttackMove(false);

    // If the click is on a module's target, the closest one handles it.
    const env = { player, now: performance.now() };
    if (routeRightClick(activeModulesRef.current, { x, y }, env)) return;

    // Nobody used it: it's a click on the ground, so move. As in a MOBA,
    // a move command during the windup cancels the attack.
    cancelAttack(player, "moved");
    setMoveTarget(player, x, y);
    markerRef.current = { ...player.target, age: 0, life: 0.4 };
  }

  return (
    <canvas
      ref={canvasRef}
      width={ARENA.width}
      height={ARENA.height}
      onMouseDown={handleMouseDown}
      onMouseMove={(e) => {
        mouseRef.current = toArenaCoords(e);
      }}
      onMouseLeave={() => {
        mouseRef.current = null;
      }}
      onContextMenu={(e) => e.preventDefault()}
      className="block mx-auto rounded-md cursor-crosshair select-none"
      style={{
        aspectRatio: `${ARENA.width} / ${ARENA.height}`,
        // As wide as the column allows, but short enough that the whole
        // arena fits in the window under the header and readout.
        width: `min(100%, max(560px, calc((100vh - 150px) * ${ARENA.width / ARENA.height})))`,
        height: "auto",
      }}
    />
  );
});

// Dim the arena with a short message when no session is running.
function drawSessionOverlay(ctx, phase) {
  ctx.fillStyle = "rgba(20, 26, 34, 0.55)";
  ctx.fillRect(0, 0, ARENA.width, ARENA.height);
  ctx.fillStyle = "#E8DFC8";
  ctx.textAlign = "center";
  ctx.font = "600 30px 'Chakra Petch', 'Segoe UI', sans-serif";
  const title = phase === "ended" ? "Training ended" : "Ready to train";
  ctx.fillText(title, ARENA.width / 2, ARENA.height / 2 - 10);
  ctx.font = "400 18px 'Chakra Petch', 'Segoe UI', sans-serif";
  ctx.fillStyle = "#9AA7B4";
  ctx.fillText(
    "Choose modules and difficulty, then press Start Training",
    ARENA.width / 2,
    ARENA.height / 2 + 24
  );
}

function formatMs(ms) {
  return ms === null ? "–" : `${Math.round(ms)} ms`;
}

function formatPercent(ratio) {
  return ratio === null ? "–" : `${Math.round(ratio * 100)}%`;
}

function AttackRangeStats({ stats }) {
  if (!stats) return null;
  return (
    <StatList
      rows={[
        ["Successful attacks", stats.hits],
        ["Missed opportunities", stats.missed],
        ["Last reaction", formatMs(stats.lastReaction)],
        ["Average reaction", formatMs(stats.avgReaction)],
        ["Last range utilization", formatPercent(stats.lastUtilization)],
        ["Average range utilization", formatPercent(stats.avgUtilization)],
      ]}
    />
  );
}

function LastHitStats({ stats }) {
  if (!stats) return null;
  return (
    <StatList
      rows={[
        ["Successful last hits", stats.hits],
        ["Missed last hits", stats.missed],
        ["Accuracy", stats.accuracy === null ? "–" : `${Math.round(stats.accuracy * 100)}%`],
      ]}
    />
  );
}

function DodgeStats({ stats }) {
  if (!stats) return null;
  return (
    <StatList
      rows={[
        ["Projectiles fired", stats.fired],
        ["Hits taken", stats.hits],
        ["Successful dodges", stats.dodges],
        ["Dodge rate", stats.dodgeRate === null ? "–" : `${Math.round(stats.dodgeRate * 100)}%`],
      ]}
    />
  );
}

// ---------- Shared UI pieces ----------
// Colors used by the interface (the arena keeps its own COLORS)
const UI = {
  page: "#1A222C",
  panel: "#222C38",
  inset: "#1E2733",
  line: "#3A4757",
  text: "#E8DFC8",
  muted: "#A3AFBC",
  gold: "#C9A24A",
  goldText: "#F2D27A",
  red: "#F08A7A",
  blue: "#8DBBEA",
  warn: "#F2C25B",
};

// One look for every button. variant: primary | secondary | danger | info | quiet
function buttonStyle(variant = "secondary") {
  const map = {
    primary: { background: UI.gold, color: "#1A222C", borderColor: UI.gold },
    secondary: { background: "transparent", color: UI.text, borderColor: UI.line },
    danger: { background: "transparent", color: UI.red, borderColor: UI.red },
    dangerSolid: { background: UI.red, color: "#1A222C", borderColor: UI.red },
    info: { background: "transparent", color: UI.blue, borderColor: UI.blue },
    infoSolid: { background: UI.blue, color: "#1A222C", borderColor: UI.blue },
    load: { background: "transparent", color: UI.goldText, borderColor: UI.gold },
  };
  return { ...map[variant], borderWidth: 1, borderStyle: "solid" };
}

// Focus rings, disabled look, and native control color for the whole app
const GLOBAL_CSS = `
@import url('https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;500;600;700&display=swap');
.ml-root :focus { outline: none; }
.ml-root :focus-visible { outline: 2px solid ${UI.goldText}; outline-offset: 2px; border-radius: 4px; }
.ml-root input[type="checkbox"], .ml-root input[type="radio"] { accent-color: ${UI.gold}; width: 16px; height: 16px; }
.ml-root button:disabled, .ml-root input:disabled, .ml-root label.is-locked { cursor: not-allowed; opacity: 0.45; }
.ml-root summary { cursor: pointer; list-style: none; }
.ml-root summary::-webkit-details-marker { display: none; }
.ml-root details > summary .chev { display: inline-block; transition: transform 120ms; }
.ml-root details[open] > summary .chev { transform: rotate(90deg); }
.ml-root table { border-collapse: collapse; width: 100%; }
.ml-root th { text-align: left; font-weight: 500; color: ${UI.muted}; }
.ml-root .stat-value { font-variant-numeric: tabular-nums; }
@media (prefers-reduced-motion: reduce) { .ml-root details > summary .chev { transition: none; } }
`;

function Panel({ title, id, children, right, tone }) {
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-2 p-3 rounded-md border text-sm"
      style={{ borderColor: tone === "active" ? UI.gold : UI.line, background: UI.panel }}
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 id={id} className="text-base font-semibold" style={{ color: UI.text }}>
          {title}
        </h2>
        {right}
      </div>
      {children}
    </section>
  );
}

// A collapsible panel (native <details>, so it works with keyboard and screen readers)
function CollapsiblePanel({ title, count, defaultOpen = true, children, right }) {
  return (
    <section className="p-3 rounded-md border text-sm" style={{ borderColor: UI.line, background: UI.panel }}>
      <details open={defaultOpen}>
        <summary className="flex items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold" style={{ color: UI.text }}>
            <span className="chev" aria-hidden="true" style={{ color: UI.muted, marginRight: 6 }}>
              ›
            </span>
            {title}
            {count !== undefined && (
              <span style={{ color: UI.muted, fontWeight: 400 }}> ({count})</span>
            )}
          </h2>
          {right}
        </summary>
        <div className="flex flex-col gap-2 mt-2">{children}</div>
      </details>
    </section>
  );
}

function StatList({ rows }) {
  return (
    <dl className="grid gap-y-1" style={{ gridTemplateColumns: "1fr auto", columnGap: 12 }}>
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt style={{ color: UI.muted }}>{label}</dt>
          <dd className="text-right font-semibold stat-value" style={{ color: UI.text }}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// ---------- Session bar (header) ----------
const PHASE_LABELS = { idle: "Ready", running: "Training", ended: "Session ended" };

function SessionBar({ phase, elapsedMs, onStart, onEnd, onShowResults, canShowResults, message }) {
  const running = phase === "running";
  return (
    <div className="flex flex-wrap items-center gap-3" style={{ marginLeft: "auto" }}>
      <div className="flex items-baseline gap-2">
        <span role="status" aria-live="polite" style={{ color: running ? UI.goldText : UI.muted }}>
          {PHASE_LABELS[phase]}
        </span>
        {running && (
          <span
            role="timer"
            aria-live="off"
            aria-label="Elapsed time"
            className="text-xl font-semibold stat-value"
            style={{ color: UI.goldText, minWidth: "3.5em" }}
          >
            {formatDuration(elapsedMs)}
          </span>
        )}
      </div>
      {!running && canShowResults && (
        <button type="button" className="rounded px-3 py-2" style={buttonStyle("secondary")} onClick={onShowResults}>
          View results
        </button>
      )}
      <button
        type="button"
        onClick={running ? onEnd : onStart}
        className="rounded px-4 py-2 font-semibold"
        style={{ ...buttonStyle(running ? "danger" : "primary"), minWidth: 150 }}
      >
        {running ? "End Training" : "Start Training"}
      </button>
      {message && (
        <p role="alert" className="w-full text-sm" style={{ color: UI.warn, textAlign: "right" }}>
          {message}
        </p>
      )}
    </div>
  );
}

// ---------- Live stats (only while training) ----------
function LiveStatsPanel({ config, moduleStats }) {
  return (
    <Panel title="Live stats" id="live-stats-title" tone="active">
      {config.modules.map((id) => (
        <div key={id} className="p-2 rounded border" style={{ borderColor: UI.line, background: UI.inset }}>
          <div className="flex justify-between gap-2 mb-1">
            <span className="font-semibold">{MODULE_NAMES[id]}</span>
            <span style={{ color: UI.goldText }}>{DIFFICULTY_LABELS[config.difficulty[id]]}</span>
          </div>
          {id === "lastHit" && <LastHitStats stats={moduleStats.lastHit} />}
          {id === "dodge" && <DodgeStats stats={moduleStats.dodge} />}
          {id === "attackRange" && <AttackRangeStats stats={moduleStats.attackRange} />}
        </div>
      ))}
    </Panel>
  );
}

// ---------- Attack Move controls ----------
function ControlsPanel({ controls, onChange, locked }) {
  const lockedClass = locked ? "is-locked" : "cursor-pointer";
  const option = (value, label) => (
    <label className={`flex items-center gap-2 ${lockedClass}`}>
      <input
        type="radio"
        name="attack-move-targeting"
        disabled={locked}
        checked={controls.targeting === value}
        onChange={() => onChange({ ...controls, targeting: value })}
      />
      <span>{label}</span>
    </label>
  );
  return (
    <Panel title="Attack Move" id="attack-move-title">
      <p style={{ color: UI.muted }}>Press A, then left-click. Esc or right-click cancels.</p>
      <fieldset className="flex flex-col gap-1" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend style={{ color: UI.text, marginBottom: 4 }}>Target the in-range unit closest to</legend>
        {option(ATTACK_MOVE_TARGETING.cursor, "the cursor")}
        {option(ATTACK_MOVE_TARGETING.player, "your character")}
      </fieldset>
      <label className={`flex items-center gap-2 mt-1 ${lockedClass}`}>
        <input
          type="checkbox"
          disabled={locked}
          checked={controls.showRange}
          onChange={() => onChange({ ...controls, showRange: !controls.showRange })}
        />
        <span>Always show attack range</span>
      </label>
    </Panel>
  );
}

// One line with the actual numbers for the selected level.
function describeDifficulty(id, level) {
  const s = getDifficultySettings(id, level);
  if (id === "lastHit") {
    return `Damage ${getPlayerDamage(s.lastHitPercent)} (${Math.round(s.lastHitPercent * 100)}% of ${LAST_HIT_CONFIG.maxHp} HP)`;
  }
  if (id === "dodge") return `${s.projectileSpeed} px/s, ${s.projectileRadius} px radius`;
  if (id === "attackRange") return `Enemy speed ${s.enemySpeed} px/s`;
  return "";
}

// Segmented Easy / Normal / Hard. Arrow keys move the selection (radio-group pattern).
function DifficultyPicker({ moduleId, level, onChange, locked }) {
  const refs = useRef({});
  function onKeyDown(e) {
    if (locked) return;
    const i = DIFFICULTY_LEVELS.indexOf(level);
    let next = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = DIFFICULTY_LEVELS[(i + 1) % DIFFICULTY_LEVELS.length];
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = DIFFICULTY_LEVELS[(i + DIFFICULTY_LEVELS.length - 1) % DIFFICULTY_LEVELS.length];
    if (!next) return;
    e.preventDefault();
    onChange(moduleId, next);
    refs.current[next]?.focus();
  }
  return (
    <div className="mt-2">
      <div className="flex gap-1" role="radiogroup" aria-label={`${MODULE_NAMES[moduleId]} difficulty`} onKeyDown={onKeyDown}>
        {DIFFICULTY_LEVELS.map((l) => {
          const selected = l === level;
          return (
            <button
              key={l}
              ref={(el) => (refs.current[l] = el)}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              disabled={locked}
              onClick={() => !selected && !locked && onChange(moduleId, l)}
              className="flex-1 rounded px-2 py-1"
              style={{
                borderWidth: 1,
                borderStyle: "solid",
                borderColor: selected ? UI.gold : UI.line,
                background: selected ? "#3A3220" : "transparent",
                color: selected ? UI.goldText : UI.muted,
                fontWeight: selected ? 600 : 400,
                opacity: locked && !selected ? 0.45 : 1,
              }}
            >
              {DIFFICULTY_LABELS[l]}
            </button>
          );
        })}
      </div>
      <p className="mt-1" style={{ color: UI.muted }}>
        {DIFFICULTY_SUMMARY[moduleId]}{" "}
        <span style={{ color: UI.text }}>{describeDifficulty(moduleId, level)}</span>
      </p>
    </div>
  );
}

function ModulePanel({ enabled, onToggle, difficulty, onDifficulty, locked }) {
  return (
    <Panel title="Training modules" id="modules-title">
      <p style={{ color: UI.muted }}>Pick any combination and a difficulty for each.</p>
      {MODULES.map((m) => {
        const ready = Boolean(MODULE_LOGIC[m.id]);
        const on = Boolean(enabled[m.id]);
        return (
          <div
            key={m.id}
            className="p-3 rounded-md border"
            style={{ borderColor: on ? UI.gold : UI.line, background: UI.inset }}
          >
            <label className={`flex gap-2 ${ready && !locked ? "cursor-pointer" : "is-locked"}`}>
              <input
                type="checkbox"
                style={{ marginTop: 3, flexShrink: 0 }}
                disabled={!ready || locked}
                checked={on}
                onChange={() => onToggle(m.id)}
              />
              <span>
                <span className="block font-semibold" style={{ color: UI.text }}>
                  {m.name}
                </span>
                <span className="block" style={{ color: UI.muted }}>
                  {ready ? m.description : "Coming in a later phase."}
                </span>
              </span>
            </label>
            {ready && on && (
              <DifficultyPicker
                moduleId={m.id}
                level={difficulty[m.id] ?? DEFAULT_DIFFICULTY}
                onChange={onDifficulty}
                locked={locked}
              />
            )}
          </div>
        );
      })}
    </Panel>
  );
}

// ---------- Results ----------
const MODULE_SHORT_NAMES = { lastHit: "Last-hit", dodge: "Dodge", attackRange: "Attack range" };

function SessionResults({ session }) {
  const meta = [
    ["Date", new Date(session.startedAt).toLocaleString()],
    ["Duration", formatDuration(session.durationMs)],
    ["Attack Move targets", session.controls.targeting === ATTACK_MOVE_TARGETING.player ? "closest to you" : "closest to cursor"],
    ["Attack range shown", session.controls.showRange ? "always" : "only in Attack Move"],
  ];
  return (
    <div className="flex flex-col gap-3 text-sm">
      <dl className="grid gap-y-1" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", columnGap: 16 }}>
        {meta.map(([k, v]) => (
          <div key={k}>
            <dt style={{ color: UI.muted }}>{k}</dt>
            <dd className="font-semibold">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))" }}>
        {session.modules.map((id) => (
          <section
            key={id}
            aria-label={`${MODULE_NAMES[id]} results`}
            className="p-3 rounded-md border"
            style={{ borderColor: UI.line, background: UI.inset }}
          >
            <div className="flex justify-between gap-2 mb-2">
              <h3 className="font-semibold">{MODULE_NAMES[id]}</h3>
              <span style={{ color: UI.goldText }}>{DIFFICULTY_LABELS[session.difficulty[id]]}</span>
            </div>
            <dl className="grid gap-y-1" style={{ gridTemplateColumns: "1fr auto", columnGap: 12 }}>
              {RESULT_FIELDS[id].map(([field, label, kind]) => (
                <div key={field} className="contents">
                  <dt style={{ color: UI.muted }}>{label}</dt>
                  <dd className="text-right font-semibold text-base stat-value">
                    {formatResultValue(session.results[id][field], kind)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  );
}

// Modal dialog: focus moves to Close on open, Tab stays inside, Escape closes,
// and focus returns to whatever was focused before.
function ResultsDialog({ session, title, note, onClose }) {
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const previouslyFocused = document.activeElement;
    closeRef.current?.focus();
    function onKey(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;
      const focusable = dialogRef.current.querySelectorAll("button, [href], input, [tabindex]:not([tabindex='-1'])");
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
    };
  }, []);
  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
        background: "rgba(10, 14, 20, 0.72)",
        zIndex: 50,
      }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="results-dialog-title"
        className="w-full rounded-md border p-4 overflow-y-auto"
        style={{ maxWidth: 760, maxHeight: "90vh", borderColor: UI.gold, background: UI.panel, color: UI.text }}
      >
        <div className="flex items-center justify-between gap-2 mb-3">
          <h2 id="results-dialog-title" className="text-lg font-semibold" style={{ color: UI.goldText }}>
            {title}
          </h2>
          <button ref={closeRef} type="button" onClick={onClose} className="rounded px-3 py-1" style={buttonStyle("secondary")}>
            Close
          </button>
        </div>
        {note && (
          <p className="mb-3 text-sm" style={{ color: UI.warn }}>
            {note}
          </p>
        )}
        <SessionResults session={session} />
      </div>
    </div>
  );
}

// ---------- Presets ----------
function PresetsPanel({ presets, loading, notice, locked, currentConfig, onCreate, onLoad, onRename, onOverwrite, onDelete }) {
  // One inline form or confirmation at a time: { kind, id?, name?, error? }
  const [editing, setEditing] = useState(null);
  useEffect(() => {
    if (locked) setEditing(null);
  }, [locked]);
  const small = "rounded px-2 py-1 text-xs font-medium";

  function submitName() {
    const result = editing.kind === "create" ? onCreate(editing.name) : onRename(editing.id, editing.name);
    if (result) setEditing({ ...editing, error: result });
    else setEditing(null);
  }

  function nameForm(placeholder, actionLabel) {
    const errorId = "preset-name-error";
    return (
      <div className="flex flex-col gap-1">
        <label className="flex flex-col gap-1">
          <span style={{ color: UI.muted }}>Preset name</span>
          <input
            type="text"
            autoFocus
            placeholder={placeholder}
            maxLength={PRESET_NAME_MAX}
            value={editing.name}
            aria-invalid={Boolean(editing.error)}
            aria-describedby={editing.error ? errorId : undefined}
            onChange={(e) => setEditing({ ...editing, name: e.target.value, error: null })}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitName();
              if (e.key === "Escape") setEditing(null);
            }}
            className="rounded px-2 py-1"
            style={{ borderWidth: 1, borderStyle: "solid", borderColor: editing.error ? UI.red : UI.line, background: UI.page, color: UI.text }}
          />
        </label>
        {editing.error && (
          <span id={errorId} role="alert" style={{ color: UI.red }}>
            {editing.error}
          </span>
        )}
        <div className="flex gap-2">
          <button type="button" className={small} style={buttonStyle("primary")} onClick={submitName}>
            {actionLabel}
          </button>
          <button type="button" className={small} style={buttonStyle("secondary")} onClick={() => setEditing(null)}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  function confirmRow(p, question, actionLabel, variant, action) {
    return (
      <div role="group" aria-label={question} className="flex flex-wrap items-center gap-2">
        <span style={{ color: variant === "dangerSolid" ? UI.red : UI.warn }}>{question}</span>
        <button type="button" className={small} style={buttonStyle(variant)} onClick={() => { action(p.id); setEditing(null); }}>
          {actionLabel}
        </button>
        <button type="button" autoFocus className={small} style={buttonStyle("secondary")} onClick={() => setEditing(null)}>
          Cancel
        </button>
      </div>
    );
  }

  return (
    <CollapsiblePanel title="Training presets" count={loading ? undefined : presets.length}>
      {notice && <p style={{ color: UI.warn }}>{notice}</p>}
      {editing?.kind === "create" ? (
        nameForm("e.g. Lane warm-up", "Save preset")
      ) : (
        <button
          type="button"
          className="rounded px-3 py-1"
          style={buttonStyle("load")}
          disabled={locked || loading}
          onClick={() => setEditing({ kind: "create", name: "", error: null })}
        >
          + Save current settings
        </button>
      )}
      {loading ? (
        <p style={{ color: UI.muted }}>Loading presets…</p>
      ) : presets.length === 0 ? (
        <p style={{ color: UI.muted }}>No presets yet. Choose modules and difficulty, then save them here to reuse later.</p>
      ) : (
        <ul className="flex flex-col gap-2" style={{ listStyle: "none", margin: 0, padding: 0, maxHeight: 340, overflowY: "auto" }}>
          {presets.map((p) => {
            const isCurrent = configsEqual(p.config, currentConfig);
            const mine = editing && editing.id === p.id;
            return (
              <li
                key={p.id}
                className="flex flex-col gap-1 p-2 rounded border"
                style={{ borderColor: isCurrent ? UI.gold : UI.line, background: UI.inset }}
              >
                {mine && editing.kind === "rename" ? (
                  nameForm("Preset name", "Save name")
                ) : (
                  <>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-semibold" style={{ color: UI.text, overflowWrap: "anywhere" }}>
                        {p.name}
                      </span>
                      {isCurrent && (
                        <span className="text-xs" style={{ color: UI.goldText }}>
                          current
                        </span>
                      )}
                    </div>
                    <span style={{ color: UI.muted }}>{describeConfig(p.config)}</span>
                  </>
                )}
                {mine && editing.kind === "overwrite" && confirmRow(p, "Replace with current settings?", "Update", "infoSolid", onOverwrite)}
                {mine && editing.kind === "delete" && confirmRow(p, "Delete this preset?", "Delete", "dangerSolid", onDelete)}
                {!mine && (
                  <div className="flex gap-1">
                    <button type="button" className={small} style={buttonStyle("load")} disabled={locked} onClick={() => onLoad(p.id)} aria-label={`Load preset ${p.name}`} title="Apply these settings (doesn't start training)">
                      Load
                    </button>
                    <button type="button" className={small} style={buttonStyle("secondary")} disabled={locked} onClick={() => setEditing({ kind: "rename", id: p.id, name: p.name, error: null })} aria-label={`Rename preset ${p.name}`}>
                      Rename
                    </button>
                    <button type="button" className={small} style={buttonStyle("info")} disabled={locked || isCurrent} onClick={() => setEditing({ kind: "overwrite", id: p.id })} aria-label={`Update preset ${p.name} with current settings`} title={isCurrent ? "Already matches the current settings" : "Overwrite with the current settings"}>
                      Update
                    </button>
                    <button type="button" className={small} style={{ ...buttonStyle("danger"), marginLeft: "auto" }} disabled={locked} onClick={() => setEditing({ kind: "delete", id: p.id })} aria-label={`Delete preset ${p.name}`}>
                      Delete
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </CollapsiblePanel>
  );
}

// ---------- History ----------
const MODULE_NAMES = Object.fromEntries(MODULES.map((m) => [m.id, m.name]));

const STORAGE_LABELS = {
  localStorage: "Saved in this browser (localStorage).",
  artifactStorage: "Saved with Claude artifact storage (this preview blocks localStorage).",
  memory: "Storage is unavailable here, so history only lasts until this page is closed.",
};

function HistoryPanel({ history, loading, storageKind, notice, onView, onDelete, locked, defaultOpen }) {
  const [confirmId, setConfirmId] = useState(null);
  const small = "rounded px-2 py-1 text-xs font-medium";
  return (
    <CollapsiblePanel
      title="Training history"
      count={loading ? undefined : history.length}
      defaultOpen={defaultOpen}
      right={storageKind && <span className="text-xs" style={{ color: UI.muted }}>{STORAGE_LABELS[storageKind]}</span>}
    >
      {notice && <p style={{ color: UI.warn }}>{notice}</p>}
      {loading ? (
        <p style={{ color: UI.muted }}>Loading history…</p>
      ) : history.length === 0 ? (
        <p style={{ color: UI.muted }}>No completed sessions yet. Finish a training session to see it here.</p>
      ) : (
        <div style={{ maxHeight: 300, overflow: "auto" }}>
          <table>
            <caption className="sr-only">Completed training sessions, newest first</caption>
            <thead>
              <tr style={{ borderBottom: `1px solid ${UI.line}` }}>
                <th scope="col" className="py-1 px-2">Date</th>
                <th scope="col" className="py-1 px-2">Duration</th>
                <th scope="col" className="py-1 px-2">Modules</th>
                <th scope="col" className="py-1 px-2 text-right"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {history.map((s) => {
                const when = new Date(s.startedAt).toLocaleString();
                return (
                  <tr key={s.id} style={{ borderBottom: `1px solid ${UI.line}` }}>
                    <td className="py-2 px-2" style={{ whiteSpace: "nowrap" }}>{when}</td>
                    <td className="py-2 px-2 stat-value">{formatDuration(s.durationMs)}</td>
                    <td className="py-2 px-2" style={{ color: UI.muted }}>
                      {s.modules.map((m) => `${MODULE_SHORT_NAMES[m]} (${DIFFICULTY_LABELS[s.difficulty[m]]})`).join(", ")}
                    </td>
                    <td className="py-2 px-2 text-right" style={{ whiteSpace: "nowrap" }}>
                      {confirmId === s.id ? (
                        <span role="group" aria-label="Delete this session?" className="flex items-center gap-2" style={{ justifyContent: "flex-end" }}>
                          <span style={{ color: UI.red }}>Delete this session?</span>
                          <button type="button" className={small} style={buttonStyle("dangerSolid")} onClick={() => { setConfirmId(null); onDelete(s.id); }}>
                            Delete
                          </button>
                          <button type="button" autoFocus className={small} style={buttonStyle("secondary")} onClick={() => setConfirmId(null)}>
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <span className="flex gap-2" style={{ justifyContent: "flex-end" }}>
                          <button type="button" className={small} style={buttonStyle("load")} disabled={locked} title={locked ? "End training to view past sessions" : undefined} onClick={() => onView(s)} aria-label={`View session from ${when}`}>
                            View
                          </button>
                          <button type="button" className={small} style={buttonStyle("danger")} disabled={locked} title={locked ? "End training to manage history" : undefined} onClick={() => setConfirmId(s.id)} aria-label={`Delete session from ${when}`}>
                            Delete
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </CollapsiblePanel>
  );
}

export default function MechanicsLab() {
  const [status, setStatus] = useState({ x: 0, y: 0, moving: false, moduleStats: {} });
  const [enabled, setEnabled] = useState({ attackRange: true, lastHit: true, dodge: true });
  const [difficulty, setDifficulty] = useState({
    lastHit: DEFAULT_DIFFICULTY,
    dodge: DEFAULT_DIFFICULTY,
    attackRange: DEFAULT_DIFFICULTY,
  });
  function changeDifficulty(id, level) {
    setDifficulty((prev) => ({ ...prev, [id]: level }));
  }
  const [controls, setControls] = useState({
    targeting: ATTACK_MOVE_TARGETING.cursor,
    showRange: false,
  });

  function toggleModule(id) {
    setEnabled((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  // ---- Session state (React) ----
  const arenaRef = useRef(null);
  const [session, setSession] = useState({ phase: "idle", startedAt: null, config: null, id: null });
  const [elapsedMs, setElapsedMs] = useState(0);
  const [sessionMessage, setSessionMessage] = useState("");
  const locked = session.phase === "running";

  // The visible timer ticks a few times a second; the duration that gets
  // saved is computed from timestamps at End, not from this display.
  useEffect(() => {
    if (session.phase !== "running") return undefined;
    setElapsedMs(Date.now() - session.startedAt);
    const timer = setInterval(() => setElapsedMs(Date.now() - session.startedAt), 250);
    return () => clearInterval(timer);
  }, [session.phase, session.startedAt]);

  // ---- History (React state; storage only on load, end and delete) ----
  const storeRef = useRef(null);
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [storageKind, setStorageKind] = useState(null);
  const [historyNotice, setHistoryNotice] = useState("");
  const [historyRevision, setHistoryRevision] = useState(0); // bumps only on user changes
  const [viewing, setViewing] = useState(null); // { session, title, note }
  const [lastResult, setLastResult] = useState(null); // the session that just ended

  // ---- Presets (same storage adapter, separate key) ----
  const [presets, setPresets] = useState([]);
  const [presetsLoading, setPresetsLoading] = useState(true);
  const [presetsNotice, setPresetsNotice] = useState("");
  const [presetsRevision, setPresetsRevision] = useState(0); // bumps only on user changes

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const store = await createHistoryStore();
      const [loaded, loadedPresets] = await Promise.all([loadHistory(store), loadPresets(store)]);
      if (cancelled) return;
      storeRef.current = store;
      const presetNotices = [];
      if (loadedPresets.error) presetNotices.push(`Couldn't read saved presets (${loadedPresets.error}).`);
      if (loadedPresets.unreadable) presetNotices.push("Saved presets were unreadable, so they were set aside.");
      if (loadedPresets.skipped > 0) presetNotices.push(`${loadedPresets.skipped} saved preset(s) were damaged or duplicates and were skipped.`);
      setPresetsNotice(presetNotices.join(" "));
      setPresets((current) => normalizePresets([...current, ...loadedPresets.presets]));
      setPresetsLoading(false);
      setStorageKind(store.kind);
      const notices = [];
      if (loaded.error) notices.push(`Couldn't read saved history (${loaded.error}).`);
      if (loaded.unreadable) notices.push("Saved history was unreadable, so it was set aside and history starts empty.");
      if (loaded.skipped > 0) notices.push(`${loaded.skipped} saved session(s) were damaged or outdated and were skipped.`);
      setHistoryNotice(notices.join(" "));
      // Keep anything finished before loading completed (unlikely, but safe)
      setHistory((current) => normalizeHistory([...current, ...loaded.sessions]));
      setHistoryLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Persist after a user change (end of session, delete), never per frame
  const historyRef = useRef(history);
  historyRef.current = history;
  useEffect(() => {
    if (historyRevision === 0 || !storeRef.current) return;
    let cancelled = false;
    saveHistory(storeRef.current, historyRef.current).then((error) => {
      if (!cancelled && error) setHistoryNotice(`Couldn't save history (${error}). It is kept for this visit only.`);
    });
    return () => {
      cancelled = true;
    };
  }, [historyRevision, historyLoading]);

  const presetsRef = useRef(presets);
  presetsRef.current = presets;
  useEffect(() => {
    if (presetsRevision === 0 || !storeRef.current) return;
    let cancelled = false;
    savePresets(storeRef.current, presetsRef.current).then((error) => {
      if (!cancelled && error) setPresetsNotice(`Couldn't save presets (${error}). Changes are kept for this visit only.`);
    });
    return () => {
      cancelled = true;
    };
  }, [presetsRevision, presetsLoading]);

  // All preset actions are refused while a session is running.
  // Create/rename return an error message, or null on success.
  function commitPresets(next) {
    setPresets(normalizePresets(next));
    setPresetsRevision((r) => r + 1);
  }
  function handleCreatePreset(name) {
    if (session.phase === "running") return "End training first.";
    const result = createPreset(name, makeSessionConfig(enabled, difficulty, controls), presets);
    if (result.error) return result.error;
    commitPresets([...presets, result.preset]);
    return null;
  }
  function handleRenamePreset(id, name) {
    if (session.phase === "running") return "End training first.";
    const preset = presets.find((p) => p.id === id);
    if (!preset) return "That preset no longer exists.";
    const result = renamePreset(preset, name, presets);
    if (result.error) return result.error;
    commitPresets(presets.map((p) => (p.id === id ? result.preset : p)));
    return null;
  }
  function handleOverwritePreset(id) {
    if (session.phase === "running") return;
    const preset = presets.find((p) => p.id === id);
    if (!preset) return;
    const result = overwritePreset(preset, makeSessionConfig(enabled, difficulty, controls));
    if (result.error) {
      setPresetsNotice(result.error);
      return;
    }
    setPresetsNotice("");
    commitPresets(presets.map((p) => (p.id === id ? result.preset : p)));
  }
  function handleDeletePreset(id) {
    if (session.phase === "running") return;
    commitPresets(presets.filter((p) => p.id !== id));
  }
  // Apply a preset to the settings UI. Doesn't start training.
  function handleLoadPreset(id) {
    if (session.phase === "running") return;
    const preset = presets.find((p) => p.id === id);
    if (!preset) return;
    const next = presetToSettings(preset, difficulty);
    setEnabled(next.enabled);
    setDifficulty(next.difficulty);
    setControls(next.controls);
    setSessionMessage("");
  }

  function startTraining() {
    if (session.phase === "running") return;
    const config = makeSessionConfig(enabled, difficulty, controls);
    if (config.modules.length === 0) {
      setSessionMessage("Enable at least one training module first.");
      return;
    }
    setSessionMessage("");
    setViewing(null);
    arenaRef.current.startSession(config);
    const startedAt = Date.now();
    setElapsedMs(0);
    setSession({ phase: "running", startedAt, config, id: newSessionId() });
  }

  function endTraining() {
    if (session.phase !== "running") return;
    const snapshot = arenaRef.current.endSession();
    if (!snapshot) return; // already ended
    const endedAt = Date.now();
    const record = buildSessionRecord({
      id: session.id,
      startedAt: session.startedAt,
      endedAt,
      activeMs: snapshot.activeMs,
      config: session.config,
      moduleStats: snapshot.moduleStats,
    });
    setSession((prev) => ({ ...prev, phase: "ended" }));
    setElapsedMs(record.durationMs);
    setHistory((prev) => normalizeHistory([record, ...prev.filter((s) => s.id !== record.id)]));
    setHistoryRevision((r) => r + 1);
    setLastResult(record);
    setViewing({ session: record, title: "Training results", note: null });
  }

  function deleteSession(id) {
    setHistory((prev) => prev.filter((s) => s.id !== id));
    setHistoryRevision((r) => r + 1);
    setViewing((v) => (v && v.session.id === id ? null : v));
  }

  // History starts collapsed on narrow screens so setup stays close to the arena
  const [historyOpenByDefault] = useState(() => typeof window === "undefined" || window.innerWidth >= 1024);

  return (
    <div
      className="ml-root min-h-screen p-4"
      style={{ background: UI.page, color: UI.text, fontFamily: "'Chakra Petch', 'Segoe UI', system-ui, sans-serif" }}
    >
      <style>{GLOBAL_CSS}</style>

      <header className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h1 className="text-2xl font-bold tracking-wide" style={{ color: UI.gold }}>
            Mechanics Lab
          </h1>
          <p className="text-sm" style={{ color: UI.muted }}>
            Right-click to move or attack. Press A and left-click to Attack Move. Dodge the orange projectiles.
          </p>
        </div>
        <SessionBar
          phase={session.phase}
          elapsedMs={elapsedMs}
          onStart={startTraining}
          onEnd={endTraining}
          canShowResults={session.phase === "ended" && Boolean(lastResult)}
          onShowResults={() => lastResult && setViewing({ session: lastResult, title: "Training results", note: null })}
          message={sessionMessage}
        />
      </header>

      <p className="md:hidden mb-4 p-3 rounded-md text-sm" style={{ background: "#3A2E1A", color: "#E8C987" }}>
        Training needs a desktop browser with a mouse. You can look around here,
        but right-click controls won't work on touch screens.
      </p>

      <div className="flex flex-col lg:flex-row gap-4">
        <main className="flex-1 min-w-0 flex flex-col gap-4">
          <div>
            <ArenaCanvas ref={arenaRef} onStatus={setStatus} controls={controls} />
            <div className="mt-2 text-sm flex flex-wrap gap-x-6 gap-y-1" style={{ color: UI.muted }}>
              <span>
                {status.attacking ? "Attacking" : status.moving ? "Moving" : "Standing"}
              </span>
              {status.attackMove && <span style={{ color: "#FF6B5E" }}>Attack Move</span>}
              <span style={{ marginLeft: "auto", opacity: 0.7 }}>
                Position: {status.x}, {status.y}
              </span>
            </div>
          </div>
          <HistoryPanel
            history={history}
            loading={historyLoading}
            storageKind={storageKind}
            notice={historyNotice}
            locked={locked}
            defaultOpen={historyOpenByDefault}
            onView={(s) => setViewing({ session: s, title: "Session results", note: null })}
            onDelete={deleteSession}
          />
        </main>
        <aside aria-label="Training setup" className="lg:w-72 lg:flex-shrink-0 flex flex-col gap-4">
          {locked && session.config && <LiveStatsPanel config={session.config} moduleStats={status.moduleStats} />}
          {locked && (
            <p className="p-2 rounded-md text-sm" style={{ background: "#2C2A22", color: UI.goldText, border: `1px solid ${UI.gold}` }}>
              Settings and presets are locked while you train. End training to change them.
            </p>
          )}
          <ModulePanel
            enabled={enabled}
            onToggle={toggleModule}
            difficulty={difficulty}
            onDifficulty={changeDifficulty}
            locked={locked}
          />
          <ControlsPanel controls={controls} onChange={setControls} locked={locked} />
          <PresetsPanel
            presets={presets}
            loading={presetsLoading}
            notice={presetsNotice}
            locked={locked}
            currentConfig={makeSessionConfig(enabled, difficulty, controls)}
            onCreate={handleCreatePreset}
            onLoad={handleLoadPreset}
            onRename={handleRenamePreset}
            onOverwrite={handleOverwritePreset}
            onDelete={handleDeletePreset}
          />
        </aside>
      </div>
      {viewing && (
        <ResultsDialog
          session={viewing.session}
          title={viewing.title}
          note={viewing.note}
          onClose={() => setViewing(null)}
        />
      )}
    </div>
  );
}
