/* 設定頁「儲存設定」的儲存順序（v1.8.0-alpha.2）。純邏輯，不碰 DOM，方便測試。
 *
 * 順序：
 *   1. TFS 連線設定（以及清單、效能等一般設定）。失敗就停止，其他資料都不寫入、全部保留。
 *   2. 不依賴連線的設定（AI 任務 Prompt 範本、預設傳送模式）。失敗時保留編輯內容，繼續下一步。
 *   3. 依賴連線的設定（專案自訂名稱）。連線設定已儲存後才寫入，確保寫到「新的」Collection：
 *      - 名稱編輯所屬的 Collection 與剛儲存的不同（使用者改了 Collection）→ 不寫入，捨棄這些編輯並說明。
 *      - 寫入失敗 → 保留尚未儲存的名稱，可再按一次儲存。
 * 首次安裝：連線、範本與專案名稱可在同一次「儲存設定」完成（以前先存名稱再存連線，首次安裝時名稱必定失敗）。
 */
(function (root) {
  'use strict';

  const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
  const msgOf = (e) => String(e?.message || e || '未知錯誤');

  /**
   * @param {object} p
   *   saveConnection()            必填
   *   savePrompts                 null 或 async () => any（沒有變更時傳 null）
   *   aliases                     null 或 { count, draftUrl, savedUrl: () => string, save: async () => any, discard: () => void }
   * @returns {{ ok, connectionSaved, steps: { connection, prompts, aliases }, messages: string[] }}
   *   每一步 { status: 'ok'|'error'|'skipped'|'pending'|'discarded', error? }
   */
  async function run({ saveConnection, savePrompts = null, aliases = null } = {}) {
    const steps = {
      connection: { status: 'pending' },
      prompts: { status: savePrompts ? 'pending' : 'skipped' },
      aliases: { status: aliases && aliases.count ? 'pending' : 'skipped' }
    };
    const messages = [];
    try {
      await saveConnection();
      steps.connection = { status: 'ok' };
    } catch (e) {
      steps.connection = { status: 'error', error: msgOf(e) };
      messages.push(`連線設定儲存失敗：${msgOf(e)}。所有變更都尚未儲存，已保留在表單中。`);
      return { ok: false, connectionSaved: false, steps, messages };
    }
    if (savePrompts) {
      try {
        await savePrompts();
        steps.prompts = { status: 'ok' };
      } catch (e) {
        steps.prompts = { status: 'error', error: msgOf(e) };
        messages.push(`AI 任務 Prompt 儲存失敗：${msgOf(e)}（編輯內容已保留，可再儲存一次）`);
      }
    }
    if (aliases && aliases.count) {
      const now = normUrl(typeof aliases.savedUrl === 'function' ? aliases.savedUrl() : aliases.savedUrl);
      if (aliases.draftUrl !== undefined && normUrl(aliases.draftUrl) !== now) {
        aliases.discard?.();
        steps.aliases = { status: 'discarded' };
        messages.push(`Collection 已變更，${aliases.count} 個專案名稱編輯屬於原本的 Collection，未寫入新的 Collection（已捨棄）。`);
      } else {
        try {
          await aliases.save();
          steps.aliases = { status: 'ok' };
        } catch (e) {
          steps.aliases = { status: 'error', error: msgOf(e) };
          messages.push(`專案名稱儲存失敗：${msgOf(e)}（尚未儲存的名稱已保留，可再儲存一次）`);
        }
      }
    }
    const ok = !Object.values(steps).some((s) => s.status === 'error');
    if (!ok) messages.unshift('連線設定已儲存，但部分設定未儲存：');
    return { ok, connectionSaved: true, steps, messages };
  }

  root.TfsSettingsSave = { run, normUrl };
})(typeof window !== 'undefined' ? window : globalThis);
