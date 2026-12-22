import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const VALID_TRACKS = new Set(['recommended', 'preview', 'legacy'])

test('compatibility.json follows schema and aligns with package.json engines.dsh', () => {
  const compat = JSON.parse(readFileSync(join(ROOT, 'compatibility.json'), 'utf8'))
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

  assert.equal(compat.schemaVersion, 1, 'compatibility.json schemaVersion must be 1')
  assert.equal(typeof compat.recommendedHost, 'string', 'recommendedHost must be a string')
  assert.ok(compat.recommendedHost.length > 0, 'recommendedHost must be non-empty')
  assert.ok(Array.isArray(compat.supportedHosts) && compat.supportedHosts.length > 0, 'supportedHosts must be non-empty array')

  const seen = new Set()
  for (const target of compat.supportedHosts) {
    assert.equal(typeof target.version, 'string')
    assert.ok(target.version.length > 0)
    assert.ok(VALID_TRACKS.has(target.track), `invalid track: ${target.track}`)
    assert.equal(seen.has(target.version), false, `duplicate supportedHost: ${target.version}`)
    seen.add(target.version)
  }

  const recommended = compat.supportedHosts.find((t) => t.version === compat.recommendedHost)
  assert.ok(recommended, `recommendedHost ${compat.recommendedHost} must appear in supportedHosts`)
  assert.equal(recommended.track, 'recommended', `recommendedHost ${compat.recommendedHost} must have track "recommended"`)

  assert.equal(typeof pkg.engines?.dsh, 'string', 'package.json engines.dsh must be declared')
  assert.ok(
    pkg.engines.dsh.includes(compat.recommendedHost),
    `package.json engines.dsh (${pkg.engines.dsh}) should reference recommendedHost (${compat.recommendedHost})`,
  )
})
