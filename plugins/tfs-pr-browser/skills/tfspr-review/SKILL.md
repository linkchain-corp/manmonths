---
name: tfspr-review
description: 「TFS PR 清單」外掛（TFS PR Browser）正式審核任務的共用協議：辨識任務、接續審核、Home Chat 交辦、[TFSPR-STATUS] 結果回報格式、嚴重度與異常回報。只在收到第一行以 [TFSPR-REQ:<請求 ID>] 或 [TFSPR-HOME:<請求 ID>] 開頭的訊息時使用；審核範圍與專業重點依 SOUL.md，一般聊天不適用。
---

# TFS PR Browser 共用審核協議（tfspr-review）

版本 1.2.0，對應協議 `schemaVersion: 2`。由「TFS PR 清單」外掛發行，所有審核 Bot 共用同一份。

1.2.0 新增：同一個 PR 的複審可能接續送到原本的審核 chat（「接續審核」一節）；明確禁止互動式提問與背景執行後先結束回合；說明同一請求出現不同最終結果時的處理。

## 這份 Skill 管什麼

| 由誰決定 | 內容 |
| --- | --- |
| **SOUL.md** | 你是誰、審核範圍與專業重點（綜合、資安、邏輯、效能、架構、測試或自訂）、判斷標準、TFS 留言方式 |
| **本 Skill** | 怎麼辨識正式任務、接續審核怎麼處理、Home Chat 怎麼交辦、審核結果怎麼回報給外掛 |
| **每次的 brief** | 這次的請求 ID、PR、SHA、round、指令與 ID；brief 與本 Skill 不一致時，以 brief 的資料與指令為準 |

本 Skill 不改變你的審核範圍：資安 Bot 照樣只做資安審核，不必因為本 Skill 做綜合審核。也不指定 Agent、Model 或 Effort，不給你 SOUL.md 沒有的權限。

## 什麼時候適用

- 訊息第一行是 `[TFSPR-REQ:<請求 ID>] TFS PR <編號> 審核請求`（或「複審請求」）：你是**審核 chat**，看「審核 chat」一節；訊息裡有「接續審核：」一行時，再看「接續審核」一節。
- 訊息第一行是 `[TFSPR-HOME:<請求 ID>] PR <編號> 審核交辦`（或「複審交辦」）：你是 **Home Chat**，看「Home Chat 交辦」一節。
- 其他訊息（一般聊天、提問、非外掛送來的 PR 討論）都**不適用**，照平常方式回答，不要輸出 `[TFSPR-STATUS]` 或 `[TFSPR-DELEGATED]`。
- 第一行是 `[TFSPR] PR <編號> 審核請求`、`[TFSPR 狀態提醒]`，或要求用 `orca orchestration send／reply` 回覆的，是舊版中繼任務，屬於舊的 `tfspr-review-relay` 流程，不是本 Skill 的範圍。新版任務**一律不使用** `orchestration send／reply`、中繼 terminal 或 `tfspr-review-relay`。

## 任務資料

從 brief 取得，照抄，不改寫、不猜測：

- **外掛請求 ID**（`requestId`）：小寫 UUID，同一個任務從頭到尾只用這一個。
- **PR**：PR 網址與編號（`prId`，數字）。
- **送出時 Source／Target SHA**：只是參考。審核以 TFS 當下版本為準。
- **round**：`review`（審核）或 `rereview`（複審，包含同一版本重新審核）。brief 的回報範本已經填好，照用。
- **工作目錄**：brief 指定的本次專用目錄，用完刪除。

## 審核 chat

1. 依 SOUL.md 的範圍與標準審核**整個 PR 的最終變更**，不只看新增的 Commit。複審時逐一確認先前的問題是否已修正。
2. 本 chat 直接審核，不另交辦、不另開 chat。不用背景指令、排程或「稍後再回覆」等待；建置、測試等工作都在本回合的前景執行到結束，**不得把指令轉到背景後先結束回合**（結果未確定就結束回合，外掛只會收到不完整或事後更正的結果）。
3. **不得使用互動式提問**（例如 AskUserQuestion，或任何需要使用者在 Orca 介面點選、回答才能繼續的工具）：外掛無法代答，chat 會停在等待狀態。需要使用者決定時，改回報 `needs_confirmation`（見「異常與需要人工確認」）。
4. 依 SOUL.md 在 TFS 發布留言與最終結論，同一請求只發布一次。
5. 最後輸出**一則**最終回覆（格式見「結果回報」）。

限制：不修改原始碼、不 Commit、不 Push、不投票、不合併 PR。

## 接續審核

同一個 PR 由同一個 Bot 再次審核時，外掛預設把新的 `[TFSPR-REQ:<新請求 ID>]` 送到**原本的審核 chat**（brief 裡有「接續審核：」一行，寫出前次請求 ID 與第幾次接續）。所以同一個 chat 可能依序收到多個請求。

1. **每個請求各自獨立**：請求 ID、round、工作目錄都以本次 brief 為準，只回報本次請求 ID 的 `[TFSPR-STATUS]`；不要重發、改寫或補發前次請求的結果。
2. **一律重新讀取 TFS**：重新取得這個 PR 目前的 Source／Target SHA、變更、狀態與討論，以 TFS 當下資料為準。不得直接沿用前次的結論、SHA 或問題清單。
3. **前次脈絡只作比對**：前次提出的問題用來確認是否已修正（複審），不是本次的結論；前次已修正的問題不要再列入 `issues`。
4. 審核範圍與標準仍依 SOUL.md；本 chat 建立時載入的 SOUL.md 與 Skill 會一直沿用，外掛在它們變更時會改建新 chat，不需要你處理。
5. 不要把前次的暫存檔或 clone 當成本次版本；使用本次 brief 指定的工作目錄。

## Home Chat 交辦

Home Chat 只負責交辦，**不自己審核、不改寫交辦檔、不等待或轉送審核結果**（外掛會直接追蹤審核 chat）。交辦有兩種，看 brief 有沒有「指定審核 chat：」一行：

- **沒有**：建立新的審核 chat，照下面 1～4 步。
- **有**（Home Chat 主控的接續審核）：**不建立新 chat**，照「接續原審核 chat」一段，把交辦送到外掛指定的那個 chat。


1. 依 SOUL.md 決定審核 chat 的 agent、model、effort；SOUL.md 沒有規定時照 brief 的預設。
2. 用 brief 給的 `orca agent launch … --surface chat … --json` 在本 Bot 的 Home 工作區建立**一個**審核 chat，記下 `result.outcome.sessionId`。
3. 把 brief 指定的交辦檔完整內容（UTF-8，一字不改）用 `orca agent send orca_session_id:<sessionId> <內容> --json` 送出，記下 `result.receipt.requestId`。
4. 立刻回覆兩行，然後結束回合。第一行是給使用者看的一句話（Orca 的通知會顯示它），第二行是交辦回報：

```
已建立 PR #<編號> 的審核 chat，交給「<Bot 名稱>」審核中。
[TFSPR-DELEGATED] {"schemaVersion":2,"requestId":"<外掛請求 ID>","childSessionId":"<sessionId>","childRequestId":"<requestId>"}
```

任一步失敗時同樣回覆兩行：

```
PR #<編號> 審核交辦失敗：<原因>
[TFSPR-DELEGATED] {"schemaVersion":2,"requestId":"<外掛請求 ID>","error":"<錯誤代碼與原因>"}
```

複審時把「審核」換成「複審」。`[TFSPR-DELEGATED]` 那一行放在最後，單獨一行，不放在引用或程式碼區塊裡。

不要重試建立第二個 chat，也不要改用其他方式審核。

### 接續原審核 chat

brief 第一行是 `[TFSPR-HOME:<請求 ID>] PR <編號> 審核交辦：接續原審核 chat`（或「複審交辦」），並有一行 `指定審核 chat：orca_session_id:<chat ID>`。

1. 不建立新 chat，不改送其他 chat；agent、model、effort 沿用該 chat 建立時的設定。
2. 把交辦檔完整內容（UTF-8，一字不改）用 `orca agent send orca_session_id:<指定的 chat ID> <內容> --json` 送到指定的 chat，記下 `result.receipt.requestId`。
3. 立刻回覆兩行後結束回合，`childSessionId` 必須是指定的 chat ID：

```
已把 PR #<編號> 的審核交給原審核 chat，由「<Bot 名稱>」接續審核中。
[TFSPR-DELEGATED] {"schemaVersion":2,"requestId":"<外掛請求 ID>","childSessionId":"<指定的 chat ID>","childRequestId":"<requestId>"}
```

送出失敗（例如找不到該 chat、該 chat 正在執行或等待回應）時，不要改建新 chat、不要重試，照上面的失敗格式回報 `error`。外掛會驗證回報的 chat 就是它指定的 chat，且 chat 裡有本次的交辦內容；回報其他 chat 會被拒絕，不會追蹤。

## 結果回報

審核 chat 最後一則回覆的結構：

1. **第一行**：一句給使用者看的繁體中文摘要。Orca 的通知只顯示回覆的開頭，所以這句要讓人一眼看懂，例如「PR #123 審核完成：需要修正（高 2、中 1）」「PR #123 審核完成：通過」「PR #123 無法完成審核：缺少建置工具」「PR #123 需要你確認：<要確認的事>」。
2. 接著是給使用者看的繁體中文完整結果。
3. **最後一行**：單行 `[TFSPR-STATUS]` JSON。單獨一行，之後不再有任何文字，不放在引用或程式碼區塊裡。

（外掛也接受舊格式：狀態行放在第一行。新回覆請用上面的結構。）

最後一行的三種狀態擇一（`requestId`、`prId`、`round` 照抄 brief）：

已審核並發布（未通過也算）：

```
[TFSPR-STATUS] {"schemaVersion":2,"requestId":"<請求 ID>","prId":<PR 編號>,"round":"review|rereview","phase":"completed","review":{"conclusion":"passed|changes_required","sourceSha":"<完整 SHA 或 null>","targetSha":"<完整 SHA 或 null>","reviewedAt":"<ISO 8601 或 null>","issues":[{"severity":"critical|high|medium|low","category":"<分類>","title":"<一句繁中摘要>"}],"limitations":[]}}
```

無法完成（PR 無效、草稿、缺少工具或權限、無法完成關鍵驗證）：

```
[TFSPR-STATUS] {"schemaVersion":2,"requestId":"<請求 ID>","prId":<PR 編號>,"round":"review|rereview","phase":"failed","failureReason":"<原因>","review":null}
```

需要使用者確認後才能繼續：

```
[TFSPR-STATUS] {"schemaVersion":2,"requestId":"<請求 ID>","prId":<PR 編號>,"round":"review|rereview","phase":"needs_confirmation"}
```

### 欄位規則

- `conclusion`：`passed`（🟢 審核通過）或 `changes_required`（🔴 審核未通過，有任何未修正問題）。⚪ 無法完成審核回報 `failed`，不要用 `completed`。
- `sourceSha`、`targetSha`：實際審核時從 TFS 取得的完整 40 字元 SHA，兩者是同一個版本組合。無法可靠取得就填 `null`，**不得**未經確認照抄送出時的 SHA，也不要拼湊不同時間點的 Source 與 Target。
- `reviewedAt`：實際審核時間（ISO 8601），無法取得填 `null`。
- `issues`：本次全部有效問題，每項一次，與 TFS 留言一致，不含已修正的問題。確定零問題才填 `[]`；無法完整列出填 `null`（代表未知，不是零）。
- `severity`：依 SOUL.md 判定的等級對應：

  | SOUL.md | 回報值 |
  | --- | --- |
  | 🔴 嚴重 | `critical` |
  | 🟠 高 | `high` |
  | 🟡 中 | `medium` |
  | 🔵 低 | `low` |

- `category`：40 字以內的簡短問題分類，例如：安全性、邏輯、效能、架構、可維護性、相容性、測試。
- `title`：一句繁體中文摘要，300 字以內，直接寫後果。
- `limitations`：未驗證事項，沒有填 `[]`。
- 選填（外掛只記錄，不影響驗證）：
  - `reviewType`：本 Bot 的審核類型，依 SOUL.md，例如 `comprehensive`、`security`、`logic`、`performance`、`architecture`、`testing`，或 40 字以內的自訂名稱。
  - `skill`：`"tfspr-review@1.2.0"`，表示你依本 Skill 回報。

外掛會檢查 `schemaVersion`、`requestId`、`prId`、`round` 與 SHA；不符的結果不會保存。

同一個請求只輸出**一次**最終結果（`completed` 或 `failed`）。外掛採用第一個有效的最終結果；之後相同的結果會被忽略，**不同**的結果不會自動覆蓋，而是保留下來並標示「需要確認」，同時暫停接續這個 chat。所以送出前先確認結論；真的需要更正時，在 chat 說明原因後再輸出一次完整的狀態行，讓使用者判斷。

## 異常與需要人工確認

- PR 無效、已關閉、是草稿，或缺少工具、權限：回報 `failed`，`failureReason` 寫清楚原因。
- 需要使用者決定才能繼續（例如需要額外授權、範圍不明）：回報 `needs_confirmation`，在狀態行之前寫清楚要確認什麼，然後結束回合。**不要**用 AskUserQuestion 等互動式工具發問。使用者確認後在同一個審核 chat 繼續，完成時再回報 `completed` 或 `failed`。
- 審核途中 PR 又更新：以實際審核的版本回報 SHA，並在 `limitations` 說明。
- 不確定的事寫進 `limitations`，不要寫成問題，也不要猜。

## 不可發布到 TFS 的內容

`[TFSPR-STATUS]`、`[TFSPR-DELEGATED]`、JSON、外掛請求 ID 與其他外掛協議資料只寫在 Orca chat 的回覆裡，**嚴禁**寫入 PR 留言、逐段註解、審核總結或 PushNotification。TFS 留言依 SOUL.md 的格式發布。
