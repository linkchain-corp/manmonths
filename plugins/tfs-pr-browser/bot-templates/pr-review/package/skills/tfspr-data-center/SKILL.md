---
name: tfspr-data-center
description: 解析本 Bot 關聯的「TFS PR 清單」資料中心與審核歷程位置（唯讀）。需要知道資料中心、審核歷程或 Bot 關聯設定在哪裡時使用；不用於審核 PR，也不寫入任何資料。
---

# 取得資料中心位置

本 Bot 由「TFS PR 清單」外掛以範本建立。外掛把設定與 PR 審核歷程放在一個「資料中心」資料夾，位置可由使用者更改或搬移，所以**每次都要即時解析**，不可沿用記憶中的路徑，也不可假設在 C 槽、`pr-logs` 或 `review-history`。

## 步驟

1. **自己的 Bot ID**：讀取 Bot 資料夾（本 chat 的工作目錄）中的 `bot.json`，取 `id`。這個檔案由 Orca 維護，只讀不改。
2. **本機資料中心位置**：讀取 `%LOCALAPPDATA%\Orca-TFSPR\data-center-location.json`，取 `path`（資料中心資料夾）與 `storageId`。外掛每次開啟、切換或搬移資料中心都會更新這個檔案。
3. **Manifest**：讀取 `<path>\manifest.json`，確認：
   - `format` 是 `orca-tfs-pr-browser`。
   - `storageId` 與步驟 2 相同。
   - `schemaVersion` 是 1 或 2（更大代表外掛較新，停止並回報）。
4. **Bot 關聯設定**：讀取 `<path>\<directories.bots>\bindings\<Bot ID>.json`（`directories.bots` 取自 manifest），確認：
   - `format` 是 `orca-tfs-pr-browser.bot-binding`。
   - `botId` 是自己的 Bot ID。
   - `storageId` 與 manifest 相同。
5. **審核歷程位置**：`<path>\<directories.reviewHistory>`。
   - manifest 有 `storage.reviewHistory`（`engine` 為 `sqlite`）時，資料庫是該資料夾下的 `storage.reviewHistory.file`。
   - 沒有 `storage`（`schemaVersion` 1）時，審核歷程是該資料夾內的 JSON 檔。

manifest 裡的目錄都是相對路徑，以 `/` 分隔，接在 `path` 後面。

## PowerShell 參考（唯讀）

```powershell
$botId = (Get-Content -Raw -Encoding UTF8 .\bot.json | ConvertFrom-Json).id
$loc = Get-Content -Raw -Encoding UTF8 (Join-Path $env:LOCALAPPDATA 'Orca-TFSPR\data-center-location.json') | ConvertFrom-Json
$m = Get-Content -Raw -Encoding UTF8 (Join-Path $loc.path 'manifest.json') | ConvertFrom-Json
$binding = Get-Content -Raw -Encoding UTF8 (Join-Path $loc.path (Join-Path $m.directories.bots "bindings\$botId.json")) | ConvertFrom-Json
$history = Join-Path $loc.path $m.directories.reviewHistory
if ($m.storage.reviewHistory.engine -eq 'sqlite') { $historyFile = Join-Path $history $m.storage.reviewHistory.file }
```

執行後仍要逐項核對步驟 3、4 的條件。

## 找不到或不一致時

- 任何檔案不存在、無法解析，或 `storageId`、`botId` 不一致，就停止，回報「找不到與本 Bot 關聯的資料中心」並說明卡在哪一步。
- 不要搜尋其他磁碟或資料夾，不要猜測位置，也不要自行建立或修正任何檔案。
- 請使用者打開「TFS PR 清單 → 設定 → 資料儲存」確認目前的資料中心，或在「審核 Bot」查看這個 Bot 的關聯狀態。

## 限制

- 只讀。不得寫入、修改、搬移或刪除資料中心內的任何檔案，包括 manifest、關聯設定與審核歷程資料庫。
- 不需要開啟審核歷程資料庫；這一版只需要解析位置。審核歷程由外掛與中繼寫入。
- 不得把解析出的絕對路徑寫進 SOUL.md、MEMORY.md 或其他記憶。
