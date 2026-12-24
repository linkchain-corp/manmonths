// 專案代表色。白字放上去都看得清楚；順序讓先後加入的專案顏色差最多。
export const PALETTE = ['#2563c9', '#8f5a1e', '#7c4dd6', '#2b7a3d', '#c2337f', '#0f7a78', '#6b7015', '#b93a3a', '#4c55c4', '#1f7399', '#96449e', '#5b6675'];
const ORCA_DEFAULT = '#737373';

/** 已分配過的專案維持原色；新專案拿目前最少人用的顏色。回傳是否有新分配。 */
export function assignColors(saved, ids) {
  let changed = false;
  for (const id of ids) {
    if (Number.isInteger(saved[id])) continue;
    const used = PALETTE.map((_, i) => Object.values(saved).filter((v) => v === i).length);
    saved[id] = used.indexOf(Math.min(...used));
    changed = true;
  }
  return changed;
}

/** 使用者在 Orca 設定的專案顏色優先（灰色是 Orca 的未設定值） */
export const colorOf = (index, badge) =>
  (/^#[0-9a-f]{6}$/i.test(badge || '') && badge.toLowerCase() !== ORCA_DEFAULT ? badge : PALETTE[index % PALETTE.length]);
