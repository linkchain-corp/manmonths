# v0.9.1 驗證紀錄（2026-12-17）

實際 ORCA 環境的驗證與 Mock（假 Orca、假 GitHub、JSDOM、靜態展示頁）的驗證分開記錄。Mock 結果不代表實際 ORCA 的行為。

## 一、實際 ORCA 環境（Orca 1.4.311，Windows 11，dev 安裝）

| 項目 | 方式 | 結果 |
| --- | --- | --- |
| 重新開啟已關閉的審核 Chat（不搶焦點） | `orca bot chats open 77ca13da-51c2-4bab-8245-d5dba0f12052 --bot "PR 審核"`（不加 `--focus`），連續兩次 | 兩次都回傳原 Session ID、`focused:false`；沒有建立新 Chat。**未能以 CLI 證明畫面上只有一個頁籤、焦點沒有移動，需人工目視確認。** |
| 頁籤是否已開啟的判斷 | `orca agent show` | 初測時已關閉的 Chat 回傳空的 places；但之後 PR 84194 的 Chat 9a245078 在頁籤已關閉時仍列出位置（見下方）。結論：`agent show` 不能判斷頁籤是否顯示，外掛不再使用它判斷。 |
| Model／Effort 可否查詢 | `orca agent read`、`agent show`、`bot chats` | 只有 `agent`，沒有 Model／Effort；因此 Home Chat 主控相關的切換改為詢問使用者。 |
| 不觸發 AI 回合寫入 Home Chat | `orca orchestration send --to "bot:New bot" --type status`（測試訊息 msg_5704a704103b） | 以使用者訊息出現在 New bot 的 Home Chat（cd55324d-…），Bot 回覆 NO_REPLY；`agent send` 一定開新回合。結論：沒有不觸發回合的方式 → 回報功能預設關閉。**此測試在 New bot 的 Home Chat 留下一則測試訊息與 Bot 的 NO_REPLY 回覆。** |
| 新版本來源 | 匿名 GET `raw.githubusercontent.com/linkchain-corp/manmonths/main/orca-catalog.json` | HTTP 200；目錄中 `linkchain-corp.tfs-pr-browser` 的正式版本只有 0.8.7 → 目前安裝 0.9.1 視為較新（開發版），不顯示「有新版本」、不通知。 |
| 面板載入 v0.9.1 | `orca plugin shot linkchain-corp.tfs-pr-browser --width 320／400／760`（深色；Orca 視窗在前景時無法切換淺色，`themeApplied:false`） | 三種寬度都正常繪製、無錯誤；顯示 v0.8.7 更新提示「v0.9.0 → v0.9.1，本次包含 1 個版本」與 v0.9.1 重點、三則注意事項；沒有新版本時「有新版本」不顯示。 |
| 接續時重新開啟頁籤（PR 84194） | 實際送審：請求 939603be、380e8171（直接派送，接續 Chat 9a245078） | **發現問題**：任務記為 `tab: present`，但使用者確認「PR 審核」工作區沒有該頁籤 → `agent show` 對已關閉的 Chat 也會列出位置，不能判斷頁籤是否顯示。已改為每次接續前都呼叫 `bot chats open`（不加 `--focus`）。 |
| 接續時重新開啟頁籤（修正後） | 實際送審：請求 4ba2a768（直接派送，接續 Chat b621fc9d） | 任務 `tab: opened`；使用者目視確認出現「PR 84194 複審 · 4ba2a76…」頁籤，只有一個，畫面仍停在 Home、焦點未移動。 |
| 接續上限顯示 | 實際送審：Chat 6538b41d 收到 4 次請求（新建 1＋接續 3），上限 3 | 計算正確，但「3/3」讓使用者以為少算一次 → 原因改寫為「此審核 Chat 已送審 4 次（首次 1 次＋接續 3 次），已達接續上限 3 次。」，設定說明註明不含第一次送審。 |
| Home Chat 回報開關與直接派送 | 開啟回報後以直接派送送審（請求 4ba2a768） | 依設計不回報（任務沒有回報紀錄、Home Chat 無訊息）；但畫面看不出不適用 → 加上「僅 Home Chat 主控」標籤與依 Bot 顯示的適用說明。 |
| 新版本檢查（背景） | dev 安裝的 Worker 實際執行 | storage `updateCheck.runtime` 有最後成功時間、最新版本 0.8.7、未通知（安裝版本較新）。 |
| Home Chat 完成回報（Home Chat 主控，請求 455b95a5） | 實際送審，開啟回報 | 回報送達原 Home Chat；外掛訊息以使用者訊息出現，Bot 回覆「沒有需要回報的內容」，與預期不同 → 改為只送精簡資料、請 Bot 用 2–4 行繁中親口回報（改版後待實際 ORCA 再驗收）。 |
| `orca plugin check .` | — | 通過。 |

未在實際 ORCA 執行（需人工驗收）：

- 實際送審：直接派送／Home Chat 主控的新建與接續、四種派送方式切換、Model／Effort 詢問、送出前確認區塊與「建立新 Chat 並送審」、確認後安排變更、取消不送出、PR 忙碌與 STATUS 衝突。
- 關閉「重新開啟頁籤」設定時在背景接續；Home Chat 主控接續時的頁籤效果。
- Home Chat 完成回報改版後（Bot 親口回報）的實際效果；Home Chat 忙碌等待、只回報一次未在實際環境重現。
- 新版本檢查的 ORCA 通知與「有新版本」提示：目前 GitHub 上沒有比 0.9.1 新的正式版本，無法在實際環境觸發；限流與逾時也未在實際環境重現。
- 設定 → 更新紀錄 →「外掛版本與更新」與審核 Bot 兩個新開關的實際操作（html 面板不支援 `plugin shot --act`）。
- 淺色主題的實際 ORCA 畫面。
- ORCA 重新啟動、外掛停用再啟用後的行為。

## 二、自動化（Mock）

- `orca plugin test .`：630 通過，0 失敗，0 略過（v0.9.0 為 602 項）。
- 新增 `test/v091.test.ts`（21 項，假 Orca＋暫存資料夾內的真實 SQLite 檔＋假 GitHub 回應）：

| 情境 | 結果 |
| --- | --- |
| 重新開啟頁籤 | 每次接續前都以 `bot chats open`（不 focus）開啟，`tab=opened`（第二次接續再開一次）；設定關閉 `off`、Orca 不支援 `unsupported`、開啟失敗 `failed`，三者都照常送到同一 Chat；Home Chat 主控也開啟指定的審核 Chat |
| 確認後安排變更 | 任務帶的 `chatExpect` 與派送時不同（另一個 Chat、或原為新建現在可接續）→ `chat_plan_changed`，沒有 send／launch；相符時照常完成 |
| 實際 Agent | 原 Chat 的 agent 與 Bot 不同 → 新建（`chat_agent`）；切到 Home Chat 主控 → 未回答的任務停在 `chat_compat_unknown`、不送出；預覽回報 ask |
| 完成回呼 | 每個完成的審核呼叫一次 `onFinished`，帶結果與 Home Chat ID |
| 設定遷移 | 未儲存過上限 → 0（不限制）；明確儲存的 5 保留；重新開啟頁籤預設開、Home Chat 回報預設關；只改開關不影響上限 |
| 送出前確認 | 首次與一般接續不需確認；達到自訂上限 → `confirmNew`、原因「此審核 Chat 已送審 2 次（首次 1 次＋接續 1 次），已達接續上限 1 次。」，沒有 token 不排入；過期 token 再次確認並說明已變更；帶正確 token 才新建；直接派送 → Home Chat 主控詢問接續／新建，選接續後沿用同一 Chat（Home Chat 未新建）且之後不再詢問；選新建則 `user_new`；使用者選新建與相同版本重複審核合併在一個確認、一次送出 |
| 設定 API | `chatReuse.get/set` 預設值、部分更新、型別與範圍檢查 |
| Home Chat 回報（端到端） | 預設關閉 → 記為 skipped/off、Home Chat 沒有訊息；開啟後完成的審核在原 Home Chat 留一則 `[TFSPR-REPORT]`（含 PR 42 與請 Bot 2–4 行回報的要求，不含 NO_REPLY 與 REQ/HOME 標記），其他 Bot 的 Home Chat 沒有；審核任務仍為 completed |
| Home Chat 回報（單元） | 非 Home Chat 主控、送出時關閉、現在關閉、沒有 Home Chat → 略過；Home Chat working 或同一 Bot 交辦中 → 等待，閒置後送一次；同一請求重複排入不再送；Home Chat 已變更 → 略過、不送其他 Chat；送出結果不明 → unknown、不重送；Orca 明確拒絕（未套用）→ 重試成功；重新啟動時 sending → unknown、不送 |
| 目錄挑選 | 0.10.0 ＞ 0.9.10 ＞ 0.9.9；其他外掛的 9.9.9、無 Commit 的版本、預發布版本、沒有 Commit 的項目都不採用；來源不是本 Repository 的同 ID 項目拒絕；空目錄、格式錯誤 |
| 通知 | 有新版本 → 一則通知，標題與內容與需求一致；同版本不再通知；重新啟動（同一 storage）仍不通知且提示立即顯示；更高版本再通知；更新後（已安裝最新）不提示、不通知 |
| 失敗處理 | 逾時、限流（403＋remaining 0，下次檢查延到 reset 之後）、HTTP 500、JSON 錯誤：記錄錯誤、保留上次成功的結果；通知關閉不通知也不記錄已通知；需要較新 Orca → 不算可安裝；開發版比目錄新 → ahead、不通知 |
| 計時與請求 | 同時兩次檢查只發一個請求；`start` 重複呼叫只有一個計時器；關閉自動檢查 → 不排程、不連線；只請求目錄網址 |

- `panel-dom.test.ts` 新增 6 項（JSDOM）：新建 Chat 的確認區塊文字、按鈕帶 token、取消不送出；Model／Effort 詢問與接續次數顯示；「有新版本」位置（緊接在三個頁籤後）、圖示＋文字、tooltip、彈出資訊、查看更新資訊開啟 CHANGELOG、更新後消失；版本設定開關與頻率存入 `prefs.updateCheck`、立即檢查、前往外掛管理顯示說明；審核 Bot 兩個開關即時儲存、「僅 Home Chat 主控」標籤與依派送方式切換的適用說明；偏好預設值；儲存時設定區塊立即出現「儲存中…」遮罩（`aria-busy`），回覆後移除。
- 既有測試依新規則更新：`chat-reuse-v090.test.ts`（模式切換改為 compat_unknown／接受後接續、預設不限制且自訂 5 仍有效）、`dispatch-routes-v090.test.ts`（四種路徑中的 Home 新建改為使用者選擇；新增四個方向的模式切換接續；新建 Chat 需確認 token）、版本相關（manifest 0.9.1、更新紀錄 37 版、偏好預設多 `updateCheck`）。

## 三、畫面（Mock 靜態展示頁）

以實際 `panel.html` 片段與 `style.css`，在 Edge headless 以固定寬度 iframe 擷取（Orca 主題變數以近似值代入，非 Orca 實際畫面）：深色／淺色 × 320／400／760px。

- 「有新版本」：760／400px 顯示圖示＋文字、緊接頁籤；320px（≤560px）只顯示圖示、與頁籤同列，頁籤文字以省略號縮短，無水平捲軸。彈出資訊不超出面板。
- 送出前確認區塊、審核 Bot 兩個開關、「外掛版本與更新」區塊在三種寬度與兩種主題都可閱讀，無溢出。
