import { expect, test } from 'vitest'
import { cleanFailure, locationProblem } from '../src/InstallFeedback'

test('installation diagnostics keep actionable errors and strip credentials before display and copy', () => {
  const input = [
    'Error: 下载失败（curl 28）',
    'Authorization: Bearer test_value',
    '{"Authorization": "Basic test_value"}',
    'Set-Cookie: sid=test_value; session=test_value',
    'https://user:test_value@example.test/foo.tar.gz?X-Amz-Signature=test_value',
    'https://example.test/file#token=test_value',
    'refresh_token="test_value" API_KEY=test_value password=test_value',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'test_value',
    '-----END OPENSSH PRIVATE KEY-----',
    '目录不可写 · /Users/test/Apps',
  ].join('\n')
  const clean = cleanFailure(input)
  expect(clean).not.toContain('test_value')
  expect(clean).toContain('example.test/foo.tar.gz')
  expect(clean).toContain('下载失败（curl 28）')
  expect(clean).toContain('目录不可写 · /Users/test/Apps')
  expect(cleanFailure(clean)).toBe(clean)
  expect(locationProblem(clean)).toBe(true)
  expect(locationProblem('下载超时')).toBe(false)
  expect(cleanFailure('x'.repeat(5000))).toHaveLength(3000)
})
