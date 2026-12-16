// Test-only helper: removes a test's temporary folder without ever hiding the test's own result.
import { rmSync } from 'node:fs'

/**
 * Called from `finally` blocks and test cleanup. On Windows a file that is still open (a SQLite handle left open by
 * an assertion that failed halfway) cannot be removed, and an EPERM thrown here would replace the assertion error
 * that actually failed the test. So the removal is retried briefly and, if it still fails, only reported: the folder
 * stays in the temp directory and the test keeps its real outcome.
 */
export function removeTemp(dir: string | undefined | null): void {
  if (!dir) return
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  catch (e: any) { console.log('    (temp folder kept: ' + dir + ' — ' + (e?.code || e) + ')') }
}
