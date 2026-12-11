# Bot 範本

「審核 Bot → 建立 Bot」列出這個資料夾中的每個範本。新增範本只要加一個資料夾，不需要修改 UI 或外掛程式（但要把檔案加進發佈白名單 `scripts/runtime-files.mjs`）。

```
bot-templates/<範本 ID>/
  template.json                       範本識別碼、名稱、描述、版本與預設設定
  package/                            Orca Bot 套件（與 Orca 分享 Bot 的套件格式相同）
    dev.orca.bot-sharing/bot.json     Orca 套件 Manifest（schemaVersion 1）
    SOUL.md                           安裝到 Bot 資料夾的 SOUL.md
    skills/<skill>/SKILL.md …         安裝到 Bot 資料夾的 skills/<skill>/（Orca 會再提供給 agent）
    memory/<主題>.md                  （選用）安裝到 Bot 資料夾的 memory/
```

## template.json

| 欄位 | 說明 |
| --- | --- |
| `format` | 固定 `orca-tfs-pr-browser.bot-template` |
| `schemaVersion` | 固定 `1` |
| `id` | 與資料夾同名，小寫英數與 `-` |
| `name`、`description` | 顯示在建立畫面 |
| `version` | 範本版本（`主.次.修`），記錄在 Bot 關聯設定 |
| `package` | 套件資料夾，通常是 `package` |
| `defaults.botName` | 預設 Bot 名稱 |
| `defaults.agent`、`defaults.agents` | 建議的 agent 與可選 agent |
| `defaults.selectForDispatch` | 建立後是否預設設為送審 Bot |
| `requirements` | 建立前提醒使用者的事項 |

## 規則

- 文字檔中的 `{{botName}}` 會換成使用者輸入的 Bot 名稱；其他 `{{…}}` 會被拒絕。
- 只允許 `SOUL.md`、`skills/<名稱>/…`、`memory/<主題>.md` 與 Orca 套件 Manifest；`skills` 清單必須與 `skills/` 資料夾一致。
- 不可包含本機路徑、帳號、Token、內網網址或真實專案資料。資料中心位置由 Bot 執行時解析，不寫進範本。
- 外掛只把範本安裝到「從外掛建立、而且是建立後才出現」的新 Bot；不會覆蓋既有 Bot、Skills 或記憶。
