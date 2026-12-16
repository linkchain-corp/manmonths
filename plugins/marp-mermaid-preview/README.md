# Markdown Marp & Mermaid 預覽套件 (Orca Extension)

這是為 **[Orca](https://github.com/stablyai/orca)** 打造的強大 Markdown 增強預覽自訂編輯器（Custom Editor）。

整合了 **[Marp](https://marp.app/)** 投影片簡報引擎與 **[Mermaid](https://mermaid.js.org/)** 架構圖表渲染引擎，提供雙模式即時預覽、簡報全螢幕播放、Orca 介面深淺主題自動連動與 PDF 列印匯出功能。

---

## 1.0.3 版本說明

- 新增本機圖片資料夾載入，支援 Markdown／HTML 圖片、SVG 圖片參照與 Marp 背景圖；處理中文、空白檔名及相對路徑。找不到或無法解碼的圖片會列出路徑與原因。
- 重新渲染會保留目前段落或投影片，包括文字更新、主題切換和圖片載入。文件／簡報模式各自保留位置，手動翻頁維持原有行為。
- Marp 產生的 emoji 使用文字顯示，避免向隔離預覽無法連線的外部 CDN 請求圖片。

## ✨ 主要特色 (Features)

1. **雙預覽模式自動偵測**：
   - **Marp 簡報模式**：當 Markdown 文件的 YAML Frontmatter 含有 `marp: true` 時，自動啟動 Marp 投影片簡報模式。
   - **文件預覽模式**：一般 Markdown 文件自動以清晰優雅的 GitHub 風格進行排版呈現。
   - 頂部工具列亦支援隨時手動強制切換 `[ 自動 ]`、`[ 簡報 ]` 或 `[ 文件 ]`。

2. **完整支援 Mermaid 即時圖表**：
   - 支援在簡報與一般文件中內嵌 ```` ```mermaid ```` 語法代碼區塊。
   - 支援 Flowchart（流程圖）、Sequence Diagram（循序圖）、Class Diagram（類別圖）、State Diagram（狀態圖）、ER Diagram（實體關聯圖）、Gantt（甘特圖）、Pie（圓餅圖）、Git Graph 等。
   - 圖表語法錯誤時即時提示，不影響整體頁面渲染。

3. **Marp 簡報專業播放與瀏覽體驗**：
   - 支援 **單頁居中投影片** 與 **連續垂直捲動** 兩種版面檢視。
   - 內建投影片分頁控制（上一頁、下一頁、總頁數指示器）。
   - 支援完整鍵盤導航：`Space` / `→` / `PgDn` 下一張，`←` / `PgUp` 上一張，`Home` 第一張，`End` 最後一張。
   - 支援 **一鍵全螢幕簡報播放**（快捷鍵 `F` 或 `F5`）。

4. **深度 Orca 整合**：
   - 透過 `window.orca.document.session()` 與編輯器即時同步，打字時無延遲即時更新。
   - 即時響應 Orca 深色 / 淺色主題變更，Mermaid 與代碼高亮色彩自動無縫切換。
   - 完全離線運作，遵循嚴格的 CSP 安全規範（所有核心庫均本地打包，無任何外部 CDN 依賴）。

5. **匯出與列印**：
   - 內建 `🖨️ 匯出 PDF` 按鈕，針對簡報模式自動設定每張投影片 16:9 滿版分頁，方便直接另存為簡報 PDF。

---

## 🚀 安裝方式 (Installation)

### 方式一：在 Orca 中透過 Marketplace 來源安裝
1. 開啟 Orca，前往 **Settings → Plugins → Marketplace Sources**。
2. 確認已加入來源：
   - **URL**: `https://github.com/linkchain-corp/manmonths.git`
   - **Ref / Branch**: `main`
3. 在插件列表中找到 **Markdown Marp & Mermaid 預覽**（`linkchain-corp.marp-mermaid-preview`），點選 **Install** 安裝並啟用。

### 方式二：本機開發與測試模式 (Local Development)
1. 開啟 Orca，前往 **Settings → Plugins → Local Development**。
2. 點選 **Add**，將路徑指向此套件目錄：
   ```text
   F:\Orca_繁中語言套件\plugins\marp-mermaid-preview
   ```
3. 即可在 Orca 中立即載入並測試。

---

## 💡 使用指南 (Usage)

在 Orca 編輯器中打開任何 `.md` 或 `.markdown` 檔案時：
1. 在編輯器分頁右上角的檢視切換列（View Toggle），除了原本的 **Source** 外，會出現 **Marp & Mermaid 預覽** 選項。
2. 點擊切換為預覽檢視，即可享受即時渲染的簡報與圖表！

### 本機圖片

文件包含 `![圖說](架構圖/圖片.svg)` 等本機圖片時，畫面上方會出現 **載入圖片資料夾**。點擊後選擇 **Markdown 所在資料夾**；也可以選圖片子資料夾，或包含文件與圖片的共同上層資料夾。選取共同上層時，外掛會比對所選資料夾內的 Markdown 文字，確認文件位置後解析 `../` 路徑。

目前 Orca 隔離編輯器只提供文件內容，沒有文件路徑或鄰近檔案讀取 API，因此**首次開啟預覽需要手動選取資料夾**；關閉預覽後需重新選取。資料夾內的圖片只在本機記憶體中使用，不上傳、不寫回文件，也不儲存檔案存取權限。可按 **清除** 立即解除載入，或再次選取資料夾重新讀取已更新的圖片。

支援 SVG、PNG、JPEG、GIF、WebP、AVIF、BMP、ICO，單張上限 32 MiB。外掛不會讀取所選資料夾範圍以外的檔案。若有多份相同 Markdown、或文件尚未儲存而無法確認子目錄，請直接選擇該 Markdown 所在資料夾。SVG 內部額外引用的外部圖片／字型仍需自行嵌入；網路圖片仍遵循 Orca 的連線限制。

---

## 📝 語法範例 (Syntax Examples)

### 1. Marp 簡報語法
在 Markdown 文件開頭加入 `marp: true`：
````markdown
---
marp: true
theme: default
paginate: true
header: "技術分享會 2026"
footer: "Orca Agentic IDE"
---

# 歡迎使用 Marp 簡報 🚀

這是第一張投影片的主標題！
- 支援重點條列
- 支援粗體與斜體

---

<!-- _theme: gaia -->
<!-- _class: lead -->

# 第二張投影片 (Gaia 主題)

這張投影片使用了特別的版型風格！
````

### 2. Mermaid 圖表語法
在簡報或文件中隨時加入 `mermaid` 代碼區塊：
````markdown
```mermaid
flowchart TD
    Start([開始開發]) --> Code[撰寫 Markdown 檔案]
    Code --> Choice{是否包含 marp: true?}
    Choice -->|是| Marp[切換為 Marp 簡報模式]
    Choice -->|否| Doc[切換為一般文件閱讀模式]
    Marp --> Render((即時渲染 Mermaid 圖表))
    Doc --> Render
    Render --> Done([完成展示與匯出 PDF])
```
````

---

## ⌨️ 快捷鍵速查 (Keyboard Shortcuts)

| 快捷鍵 | 動作 |
| :--- | :--- |
| `→` / `↓` / `Space` / `PageDown` | 下一張投影片 |
| `←` / `↑` / `Shift + Space` / `PageUp` | 上一張投影片 |
| `Home` | 回到第一張投影片 |
| `End` | 跳至最後一張投影片 |
| `F` / `F5` | 進入 / 退出全螢幕簡報播放 |
| `Esc` | 退出全螢幕 |

---

## 📦 技術架構 (Architecture)

- **Execution Profile**：`sandboxed-ui`
- **Plugin API**：v1
- **核心依賴**：
  - `@marp-team/marp-core`: v4.4.0（本地打包）
  - `mermaid`: v12.3.0（本地打包）
  - `markdown-it`: GFM Markdown 解析器
  - `highlight.js`: 程式碼高亮著色器
