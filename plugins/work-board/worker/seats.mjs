// 執行中的專案與工作依「開始執行的先後」固定座位，新的排在後面，不會因為 Agent 更新而互換。
export const HOLD_MS = 2 * 60000; // 停下來且已看過後，先留在原位多久
export const KEEP_MS = 10 * 60000; // 多久內再開始執行，會回到原本的座位

const ORDER = { wait: 0, unread: 1, run: 2, idle: 3 };

export function createSeats() {
  const seats = new Map();
  let next = 0;

  /** 更新一個項目的座位。seat 只在有座位時存在；held 代表剛停下來、位置先不動。 */
  function sit(key, item, running, now) {
    let s = seats.get(key);
    if (running) {
      if (!s || (s.left !== null && now - s.left > KEEP_MS)) seats.set(key, s = { n: ++next, left: null });
      s.left = null;
    } else if (s) s.left ??= now;
    if (s && !running && now - s.left > KEEP_MS) { seats.delete(key); s = null; }
    item.seat = s?.n ?? null;
    item.held = Boolean(s && !running && now - s.left < HOLD_MS);
  }

  return {
    arrange(projects, now = Date.now()) {
      const started = (p) => Math.min(...p.jobs.filter((j) => j.status === 'run').map((j) => j.since));
      // 同時出現的項目依開始時間入座，外掛重新啟動後順序才合理
      for (const p of [...projects].sort((a, b) => started(a) - started(b) || 0)) {
        sit(`p:${p.id}`, p, p.jobs.some((j) => j.status === 'run'), now);
        for (const j of [...p.jobs].sort((a, b) => a.since - b.since)) sit(`j:${j.id}`, j, j.status === 'run', now);
      }
      const place = (j) => (j.held && j.status === 'idle' ? ORDER.run : ORDER[j.status]);
      for (const p of projects) {
        p.jobs.sort((a, b) => place(a) - place(b) || (place(a) === ORDER.run ? a.seat - b.seat : b.since - a.since));
      }
    }
  };
}
