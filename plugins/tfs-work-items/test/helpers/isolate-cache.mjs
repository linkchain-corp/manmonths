// 測試用：把持久化快取導向暫存資料夾，避免寫入使用者真實的快取目錄，也避免測試之間互相影響
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-cache-'));
process.env.TFS_WORK_ITEMS_CACHE_DIR = dir;
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
export const cacheDir = dir;
