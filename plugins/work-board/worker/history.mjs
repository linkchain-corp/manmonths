// 時間軸紀錄。Orca 只提供「目前狀態從何時開始」，過去的執行與等待時段由外掛自己累積。
// 每個工作是一串 [開始, 結束 | null, 'r' 執行 | 'w' 等你]，最多保留 24 小時。
export const KEEP_MS = 24 * 3600 * 1000;
const KIND = { run: 'r', wait: 'w' };

export function createHistory(saved) {
  const jobs = new Map(Object.entries(saved?.jobs ?? {}).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.map((s) => [...s])]));
  // 上次結束時還沒收尾的時段，先收在最後一次確認存活的時間；若工作其實還在跑，record 會接回去
  const alive = Number(saved?.alive) || 0;
  for (const segs of jobs.values()) {
    const last = segs.at(-1);
    if (last && last[1] === null) last[1] = Math.max(last[0], alive);
  }

  return {
    record(list, now = Date.now()) {
      let changed = false;
      const seen = new Set();
      for (const { id, status, since } of list) {
        seen.add(id);
        const segs = jobs.get(id) ?? [];
        const last = segs.at(-1);
        const kind = KIND[status];
        const at = Math.min(since || now, now);
        if (last && last[1] === null && last[2] !== kind) { last[1] = Math.max(last[0], at); changed = true; }
        if (kind && !(last && last[1] === null)) {
          if (last && last[2] === kind && at <= last[1]) last[1] = null;
          else segs.push([Math.max(at, last?.[1] ?? 0), null, kind]);
          changed = true;
        }
        if (segs.length) jobs.set(id, segs);
      }
      for (const [id, segs] of jobs) {
        const last = segs.at(-1);
        if (!seen.has(id) && last?.[1] === null) { last[1] = now; changed = true; }
        const kept = segs.filter((s) => s[1] === null || s[1] > now - KEEP_MS);
        if (kept.length !== segs.length) { changed = true; if (kept.length) jobs.set(id, kept); else jobs.delete(id); }
      }
      return changed;
    },
    of: (id) => jobs.get(id) ?? [],
    hasOpen: () => [...jobs.values()].some((s) => s.at(-1)?.[1] === null),
    serialize: (now = Date.now()) => ({ alive: now, jobs: Object.fromEntries(jobs) })
  };
}
