import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const MAX_README_LINES = 130

function extractH2Headings(markdown) {
  const headings = []
  let inFence = false
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = line.match(/^##\s+(.+?)\s*$/)
    if (match) headings.push(match[1])
  }
  return headings
}

test('extractH2Headings ignores headings inside fenced code blocks', () => {
  const sample = [
    '## Install',
    '```md',
    '## Not a heading',
    '```',
    '## First run',
  ].join('\n')
  assert.deepEqual(extractH2Headings(sample), ['Install', 'First run'])
})

test('README.md and README_ZH.md stay concise and keep identical H2 section structure', () => {
  const en = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const zh = readFileSync(join(ROOT, 'README_ZH.md'), 'utf8')

  const enLines = en.trimEnd().split(/\r?\n/).length
  const zhLines = zh.trimEnd().split(/\r?\n/).length
  assert.ok(enLines <= MAX_README_LINES, `README.md has ${enLines} lines (max ${MAX_README_LINES})`)
  assert.ok(zhLines <= MAX_README_LINES, `README_ZH.md has ${zhLines} lines (max ${MAX_README_LINES})`)

  const enH2 = extractH2Headings(en)
  const zhH2 = extractH2Headings(zh)
  assert.ok(enH2.length >= 6, `README.md should have at least 6 H2 sections, got ${enH2.length}`)
  assert.equal(
    enH2.length,
    zhH2.length,
    `README.md (${enH2.length}) and README_ZH.md (${zhH2.length}) drifted in H2 section count`,
  )
})

test('README release asset links match package.json version', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  for (const name of ['README.md', 'README_ZH.md']) {
    const content = readFileSync(join(ROOT, name), 'utf8')
    const tarballMatches = [...content.matchAll(/local-dual-model-orchestrator-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz/g)]
    for (const match of tarballMatches) {
      assert.equal(match[1], pkg.version, `${name} references tarball version ${match[1]}, expected ${pkg.version}`)
    }
    assert.equal(
      /@local\/dual-model-orchestrator@latest\b/.test(content),
      false,
      `${name} must not recommend @latest install spec`,
    )
  }
})
