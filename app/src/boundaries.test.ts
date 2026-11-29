import { readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { preProcessFile } from 'typescript'
import { expect, test } from 'vitest'

test('the app has no imports from other Dojima products', () => {
  const root = resolve(import.meta.dirname)
  const paths = readdirSync(root, { recursive: true, encoding: 'utf8' })
  const forbidden = /(?:^|[/\\])(?:credit[^/\\]*|sessionkeycredit[^/\\]*|pledge[^/\\]*)(?:[/\\]|$)/i
  const violations = paths.filter((path) => forbidden.test(path))
  for (const path of paths.filter((path) => /\.[cm]?tsx?$/.test(path))) {
    const { importedFiles } = preProcessFile(readFileSync(resolve(root, path), 'utf8'), true, true)
    for (const { fileName } of importedFiles) {
      const target = relative(root, resolve(root, path, '..', fileName))
      if (forbidden.test(fileName) || forbidden.test(target)) violations.push(`${path}: ${fileName}`)
    }
  }
  expect(violations).toEqual([])
})
