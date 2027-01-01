// 透過 Orca 官方 CLI 讀取與操作。以 execFile 執行，不經過 shell。
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

/** Windows 只接受 .exe（.cmd 需要經過 shell）；Linux 與 macOS 的 CLI 沒有副檔名，Linux 內建的檔名是 orca-ide */
export function resolveCli(env = process.env, exists = existsSync, execPath = process.execPath, platform = process.platform) {
  if (platform === 'win32') {
    return [
      env.ORCA_CLI_COMMAND,
      join(dirname(execPath), 'resources', 'bin', 'orca.exe'),
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    ].find((p) => p && /\.exe$/i.test(p) && exists(p)) || null;
  }
  const name = platform === 'darwin' ? 'orca' : 'orca-ide';
  return [
    env.ORCA_CLI_COMMAND,
    env.ORCA_APP_RESOURCES_PATH && join(env.ORCA_APP_RESOURCES_PATH, 'bin', name),
    env.HOME && join(env.HOME, '.local', 'bin', name)
  ].find((p) => p && isAbsolute(p) && exists(p)) || null;
}

/** Worker 自己的終端機身分不能帶給 CLI */
function childEnv() {
  const env = { ...process.env };
  for (const k of ['ORCA_TERMINAL_HANDLE', 'ORCA_SESSION_ID', 'ORCA_PANE_KEY', 'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN']) delete env[k];
  return env;
}

export function runCli(args, timeout = 30000) {
  const file = resolveCli();
  if (!file) return Promise.reject(new Error('找不到 Orca CLI。'));
  return new Promise((resolve, reject) => {
    execFile(file, [...args, '--json'], { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', env: childEnv() }, (error, stdout) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* 下面統一處理 */ }
      if (json?.ok) resolve(json.result);
      else if (error?.killed) reject(new Error('Orca 沒有在時間內回應。'));
      else reject(new Error(json?.error?.message || 'Orca CLI 執行失敗。'));
    });
  });
}
