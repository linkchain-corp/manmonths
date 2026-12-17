# v0.9.0 驗證紀錄（2026-12-16）

## 自動化

- `orca plugin test .`：602 通過，0 失敗，0 略過（v0.8.7 為 581 項；補充修正前為 592 項）。補充修正期間有一次 `history-ops.test.ts`「export to a v0.6.0 data center」單次失敗，未修改相關程式，之後連續兩次全部通過，判定為既有的偶發失敗。
- `orca plugin check .`：通過。
- 新增 `test/chat-reuse-v090.test.ts`（11 項，假 Orca＋暫存資料夾內的真實 SQLite 檔）：

| 情境 | 結果 |
| --- | --- |
| 識別鍵 | Collection（不分大小寫、尾端斜線）＋Project＋Repository＋PR ID＋Bot ID；缺任一項不建立對應 |
| 接續送出 | 第二次審核以 `agent send` 送到同一 Chat，未再 launch；新的 Request ID；交辦含「接續審核」、前次請求與禁止互動式提問；對應的接續次數＋1 |
| 每次獨立歷程 | 兩筆歷程各自保存 Request ID、Chat ID、審核時 SHA、新建／接續與前次請求 |
| 接續上限 | 自訂 2：第 4 次改建新 Chat（limit_reached，保留舊 Chat ID 與原因）；0：連續 7 次接續；預設 5：第 7 次改建 |
| 相容性 | Model 變更（agent_changed）、審核類型變更（scope_changed）、SOUL.md 變更（soul_changed）、使用者選擇（user_new）皆建立新 Chat 並記錄原因；未變更時接續 |
| 忙碌狀態 | working、waiting、blocked 與待回答的問題（pending question）：不送出、不改建新 Chat，標示 chat_busy |
| 前次未結案 | 同一 Chat 上的審核仍在進行：預覽回報 previous_open |
| STATUS 衝突 | 相同結果重複不視為衝突；不同結果出現後，下次接續前發現並暫停（previous_conflict），歷程保留第一個結果與後續結果；確認後重新排隊並接續，之後不再因同一衝突暫停 |
| 單次衝突 | `cli-tasks.test.ts`：相同結果忽略、不同結果標示 status_conflict，確認後完成，結論維持第一個結果 |
| Codex 與多 Bot | Codex Bot 在自己的 Home 建立並接續自己的 Chat；同一 PR 不同 Bot、不同 PR 各自對應；對應到其他 Bot 的 Chat 不接續（chat_foreign） |
| 已關閉／已刪除 Chat | 已關閉：以 `bot chats --all` 找回並接續；已刪除：chat_missing 新建；CLI 不支援 `--all`：cli_no_all 新建 |
| Orca 重新啟動 | 接續中的任務依原請求恢復，不重送、不重建；回合被併入（`turn: shared`）而無結果時標示 result_missing，不視為完成；對應關係保留 |
| SQLite 升級 | v0.8.7 結構（無 `review_chats`）開啟後自動建立資料表，既有審核歷程不變，`user_version` 仍為 1（可退回 v0.8.7）；重複開啟不重建、資料保留；無效對應拒絕寫入 |
| 舊行為相容 | 沒有對應資料庫（JSON 歷程）時每次建立新 Chat；升級前建立的任務沿用 1.1.0 交辦內容 |

## 補充修正（2026-12-17）

新增 `test/dispatch-routes-v090.test.ts`（8 項）與 `panel-dom.test.ts` 1 項：

| 情境 | 結果 |
| --- | --- |
| 直接派送・新建 | 外掛 `agent launch` 建立審核 Chat；路徑記為 direct_new |
| 直接派送・接續 | 外掛 `agent send` 送到原 Chat，未再 launch；未經 Home Chat；路徑記為 direct_reuse |
| Home Chat 主控・新建 | 外掛只送到 Home Chat，由 Home Chat 建立審核 Chat 並回報；外掛未 launch；路徑記為 home_new |
| Home Chat 主控・接續 | 外掛只送到 Home Chat（不直接送審核 Chat）；Home 交辦內容含「指定審核 chat」與該 Chat ID、不建立新 chat；Home Chat 以 `agent send` 送到指定 Chat 並回報 `[TFSPR-DELEGATED]`；外掛驗證後追蹤、對應接續次數＋1；歷程 dispatchMode=home、dispatchRoute=home_reuse、保留 Home Chat 與審核 Chat ID；任務診斷 byRoute 四種各 1 |
| Home Chat 回報非指定 Chat | delegation_invalid（說明非外掛指定的原審核 Chat），不追蹤、不更新對應；該 Chat 對下次送審視為前次未結案 |
| 送審前 STATUS 衝突（直接派送、Home Chat 主控各一） | 回傳確認：選項依序為「確認採用第一個結果並接續」「建立新 Chat 審核」，未建立任務；選擇採用第一個結果後，前次歷程記錄 keep_first、結論維持第一個結果，本次接續原 Chat（Home Chat 主控仍經 Home Chat）；下次送審不再因同一衝突暫停；再次衝突時選擇建立新 Chat 則新建（user_new） |
| 前次任務仍待確認（status_conflict） | 送審確認後前次任務結案（keep_first），本次接續原 Chat 完成 |
| 非衝突的阻擋（Chat 忙碌） | 只提供建立新 Chat；帶 keep_first 送出也不會記錄任何確認 |
| 面板 | 衝突確認顯示兩個按鈕、預設為採用第一個結果，不顯示「仍要送出」；點選後以 `chat: keep_first`／`chat: new` 送出；派送路徑文字 |

發布 ZIP：重新產生 `plugins/tfs-pr-browser.zip`，排除 `node_modules`。

## 尚未驗證

- Home Chat 主控接續只以假 Orca 驗證：實際 Home Chat（Claude／Codex）是否依交辦把內容送到指定 Chat、不另建 Chat，尚未實測。
- 未在實際 Orca 與公司 TFS 端到端執行接續審核（POC 已於 Orca 1.4.311 驗證 `agent send`、`bot chats --all`、waiting 狀態形態）。
- blocked 狀態在 POC 中未實際觸發，僅依 CLI 文件與假 Orca 驗證。
- Codex Agent 只以假 Orca 驗證，未實際接續 Codex Chat。
- 長時間接續（接近上限）後的 AI 審核品質、Context 壓縮的影響。
- 面板（勾選建立新 Chat、接續上限設定、SOUL.md 提醒、確認採用第一個結果）未以 Orca 瀏覽器實際操作截圖。
