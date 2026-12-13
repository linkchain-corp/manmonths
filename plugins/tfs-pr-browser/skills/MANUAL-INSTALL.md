# 手動安裝 tfspr-review（TFS PR Browser 官方共用審核 Skill）

外掛的「設定 → 審核 Bot → 共用審核 Skill」可以直接安裝與更新。需要手動安裝（例如另一台電腦、外掛無法寫入 Bot 資料夾）時，依下列步驟。

## 內容

```
tfspr-review-<版本>/
├─ tfspr-review/
│  ├─ SKILL.md           Skill 本體（AI 讀這個檔案）
│  └─ tfspr-skill.json   版本清單：名稱、版本、協議版本、檔案雜湊
└─ 安裝說明.md            本文件
```

- `tfspr-skill.json` 讓外掛辨識版本與檢查內容是否被修改，**請一起複製，不要編輯**。
- 協議版本（`schemaVersion: 2`）與 Skill 版本分開管理：Skill 改版不代表協議改變。

## 步驟

1. **找到 Bot 資料夾**：Orca 的 Bot 資料夾預設在 `%USERPROFILE%\.orca\bots\` 底下，一個 Bot 一個資料夾。確認資料夾內 `bot.json` 的 `name` 是你要安裝的 Bot。
2. **檢查是否已有同名 Skill**：看 `<Bot 資料夾>\skills\tfspr-review\` 是否存在。
   - 不存在：直接進行步驟 3。
   - 存在：先把整個 `tfspr-review` 資料夾複製到其他地方備份，再刪除它。若裡面沒有 `tfspr-skill.json`，表示是你或別人自建的同名 Skill，請先確認是否還需要。
3. **複製**：把匯出的 `tfspr-review` 資料夾整個複製到 `<Bot 資料夾>\skills\`，結果應是 `<Bot 資料夾>\skills\tfspr-review\SKILL.md`。`skills` 資料夾不存在時自行建立。
4. **不要動其他檔案**：不需要修改 SOUL.md、bot.json、AGENTS.md、CLAUDE.md，也不要刪除舊的 `tfspr-review-relay`（舊版中繼任務可能還在使用）。
5. **開新 Chat**：Orca 會把 `skills\` 提供給 Bot 的 Agent（`.claude\skills`、`.agents\skills`）。已經開著的 Chat 不一定會載入新 Skill，請開一個新的 Bot Chat。
6. **在外掛確認**：回到「設定 → 審核 Bot → 共用審核 Skill」按「重新整理」，該 Bot 應顯示「已是最新版本」。

## 要讓 Bot 主動使用

安裝 Skill 不代表 AI 一定會使用。外掛每次送出的正式審核內容都會要求遵循 `tfspr-review`；也建議在 Bot 的 SOUL.md 加一句（外掛的 Skill 管理區可一鍵複製）：

> 收到 TFS PR Browser 的正式審核任務時，必須遵循 tfspr-review Skill 的審核協議及結果回報格式。

## 移除

刪除 `<Bot 資料夾>\skills\tfspr-review\` 即可。外掛之後送審會改用不依賴 Skill 的完整審核內容，審核照常運作。
