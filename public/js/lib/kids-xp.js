export const XP_PER_SET = 10;

// level = min(10, floor(sqrt(xp/10)) + 1)
export function levelForXp(xp) {
  return Math.min(10, Math.floor(Math.sqrt(xp / 10)) + 1);
}

// Inverse: minimum XP needed to reach a given level
export function xpForLevel(level) {
  return (level - 1) * (level - 1) * 10;
}
