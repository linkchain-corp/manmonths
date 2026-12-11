---
name: tfspr-review-relay
description: 「TFS PR 清單」外掛經中繼（TFSPR-Bot-Relay）送來的審核請求怎麼接單、交辦與回報（[TFSPR-STATUS] 格式）。收到以 [TFSPR] 開頭的審核請求、[TFSPR 狀態提醒]，或審核 chat 要回報結果時使用；審核規範本身以 SOUL.md 為準。
---

# TFSPR 中繼請求與回報

每封請求都附完整步驟與指令。**以請求內容為準**；本文件只是對照用的摘要，兩者不同時依請求。

## 角色

- **Home Chat**：接單、交辦、追蹤、回覆原始請求。不自己審核、不改寫交辦檔，也不在交辦內容加入審核規範。
- **審核 chat**：每次審核或複審由 Home Chat 以 `--chat new` 在本 Bot 底下開一個。直接依 SOUL.md 完整審核並發布，不另交辦 worker、不另開 chat。

## Home Chat 收到「[TFSPR] PR <編號> 審核請求」

1. 保存本信 message ID（`msg_…`）、外掛請求 ID、審核 chat ID 與審核信 message ID 的對應；多筆請求各自保存，不得混用。
2. 回覆接單：`orca orchestration reply --id <本信 message ID> --body-file <回覆檔>`，第一行 `accepted`。
3. 原樣執行請求中的 `orca orchestration send … --chat new --subject "PR <編號> Code Review · <請求 ID>" --body-file "<交辦檔>" --json --full`，指令與檔案內容都不得修改。
4. 從收據 `result.message.to_handle` 取得審核 chat ID（`orca_session_id:` 之後的 UUID），回覆 `reviewing` 並附 `chatId`，結束回合等候。建立失敗時回覆 `failed` 與原因，不要改用其他方式審核。
5. 審核 chat 回覆後，原樣回覆本信：首行 JSON 維持單行，只補 `chatId`，其餘欄位（含 `issues`）不得增刪改寫；第二行起原樣轉送。

## 收到「[TFSPR 狀態提醒]」

- 只追問對應的審核 chat，或依查到的事實回覆原始請求。
- 不得重新派發、不得另開審核 chat、不得自行審核或發布留言。
- 沒有回應時不要猜測；確認從未建立審核 chat 時回覆 `failed`。

## 回覆檔格式

第一行是單行 `[TFSPR-STATUS]` JSON，第二行起是給使用者看的台灣繁體中文內容。一般 chat 文字不能取代對原始請求的回覆。

```
[TFSPR-STATUS] {"schemaVersion":2,"requestId":"<外掛請求 ID>","phase":"<階段>", …}
```

| 階段 | 時機 | 額外欄位 |
| --- | --- | --- |
| `accepted` | Home Chat 接單 | — |
| `reviewing` | 已建立審核 chat | `chatId` |
| `needs_confirmation` | 需要使用者確認（使用者在審核 chat 確認，Home Chat 不代答） | — |
| `completed` | 已審核並發布（未通過也算） | `review` |
| `failed` | 無法完成（PR 無效、草稿、缺少工具或權限） | `failureReason`、`review: null` |

`completed` 的 `review`：

- `conclusion`：`passed`（🟢 審核通過）或 `changes_required`（🔴 審核未通過）。⚪ 無法完成審核回報 `failed`。
- `sourceSha`、`targetSha`：實際審核時從 TFS 取得的完整 SHA；無法可靠取得填 `null`，不得照抄送出時的 SHA。
- `reviewedAt`：ISO 8601；無法取得填 `null`。
- `issues`：本次全部有效問題，每項一次，與 TFS 留言一致，不含已修正問題。`severity` 對應 SOUL.md 的等級：🔴 嚴重 `critical`、🟠 高 `high`、🟡 中 `medium`、🔵 低 `low`；`title` 是一句繁中摘要。確定零問題填 `[]`，無法完整列出填 `null`。
- `limitations`：未驗證事項，沒有填 `[]`。

## 不可發布到 TFS 的內容

`[TFSPR-STATUS]`、JSON、外掛請求 ID 與中繼資料只用於 `orca orchestration reply`。不得寫入 PR 留言、逐段註解、審核總結或 PushNotification。TFS 留言依 SOUL.md 的格式與識別標記發布。
