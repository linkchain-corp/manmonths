import { assert, test } from 'orca/testing'
import { curlReason } from '../src/client'

test('curl 連線失敗時把 curl 的錯誤原因帶到訊息上', () => {
  assert.equal(curlReason({ code: 6 }, 'curl: (6) Could not resolve host: tfs.example.com\r\n'), '：(6) Could not resolve host: tfs.example.com')
  assert.equal(curlReason({ code: 28 }, 'warning\ncurl: (28) Connection timed out after 8001 milliseconds\n'), '：(28) Connection timed out after 8001 milliseconds')
  assert.equal(curlReason({ killed: true }, ''), '：超過 45 秒未回應，已中止')
  assert.equal(curlReason({ code: 7 }, undefined), '：curl 結束代碼 7')
  assert.equal(curlReason({ code: 'ENOENT' }, ''), '：ENOENT')
  assert.equal(curlReason({}, ''), '')
  assert.equal(curlReason({ code: 35 }, 'curl: (35) ' + 'x'.repeat(300)).length, 1 + 200 + 1)
})
