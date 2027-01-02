import { expect, test } from 'vitest'
import { cleanFailure, failureSummary } from '../src/feedbackText'

test('diagnostic details and clipboard preserve the original input', () => {
  const text = cleanFailure(
    [
      'Error: 安装失败',
      'Authorization: Bearer never-copy',
      'Cookie: session=never-copy',
      'https://name:never-copy@some.example/path?secret=never-copy#test',
      '{"password":"never-copy with spaces","token":"never-copy"}',
      'api_key=never-copy --token never-copy',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nnever-copy\n-----END OPENSSH PRIVATE KEY-----',
    ].join('\n'),
  )
  expect(text).toContain('Authorization: Bearer never-copy')
  expect(text).toContain('?secret=never-copy#test')
  expect(text).toContain('some.example/path')
  expect(failureSummary(text)).toBe('安装失败')
  expect(cleanFailure(text)).toEqual(text)
  expect(cleanFailure('x'.repeat(90000))).toHaveLength(90000)
})
test('first line explains common failures without erasing technical detail', () => {
  expect(failureSummary('write ENOSPC')).toContain('空间')
  expect(failureSummary('connect ETIMEDOUT')).toContain('超时')
  expect(failureSummary('Permission denied')).toContain('权限')
  expect(failureSummary('无法恢复 SSH 通道\nError')).toBe('无法恢复 SSH 通道')
})
