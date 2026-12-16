# Preview regression tests

From the repository root:

```powershell
node --test plugins/marp-mermaid-preview/test/*.test.cjs
node plugins/marp-mermaid-preview/test/create-fixture.mjs
node plugins/marp-mermaid-preview/test/serve.mjs
```

Open `http://127.0.0.1:18727/editor/index.html` in Orca's browser and select the plugin's `.orca/image-fixture` directory with **載入圖片資料夾**. Load `/test/browser-tests.js` as a script on that page and call `window.runPreviewTests()`. Results are also available as `window.previewTestResults`. The server simulates the documented text-only Orca document session, serves the production editor with an offline-style CSP, and binds only to loopback.

To inspect a real document without changing it, pass `--document <path>` to `serve.mjs`, then select the document's folder with the regular file input. The path and file contents are never saved in the repository. Generated fixtures go in `.orca/`, which is excluded from plugin releases.

Coverage: relative path boundaries, Unicode/spaces/encoding, folder replacement and blob cleanup, ambiguous paths, Markdown/HTML/SVG images, Marp backgrounds and inline images, missing/corrupt resources, source updates, theme changes, document/slide reading position, and slide navigation.
