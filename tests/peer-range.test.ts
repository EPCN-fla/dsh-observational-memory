/**
 * Host-compatibility regression guard for the DSH 0.3.0 release-candidate line.
 *
 * The host enforces each plugin's `peerDependencies` at install and startup
 * with `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`.
 * Every DSH peer covers the 0.3.0 release-candidate corridor from rc.1 up to,
 * but not including, the final release. The compatibility matrix records the
 * exact hosts audited by this release; later 0.3.0 RCs remain admissible by design.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
) as {
  engines: { dsh: string }
  dshCompatibility: Record<string, { cordis: string; schemastery: string }>
  dsh: { client: { inject: string[] } }
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
  dependencies?: Record<string, string>
}

/** The host's own predicate (plugin-compatibility.ts). */
const admits = (hostVersion: string, range: string): boolean =>
  semver.satisfies(hostVersion, range, { includePrerelease: true })

const PEER_RANGE = '>=0.3.0-rc.1 <0.3.0'
const SUPPORTED_HOSTS = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5'] as const
const REFUSED_HOSTS = [
  '0.1.5-rc.2',
  '0.1.7-rc.2',
  '0.2.0-rc.2',
  '0.2.1-rc.5',
  '0.2.2-alpha.3',
  '0.2.2-rc.1',
  '0.2.2-rc.5',
  '0.2.2',
  '0.3.0-alpha.1',
  '0.3.0',
] as const

const dshPeers = Object.entries(manifest.peerDependencies).filter(([name]) =>
  name.startsWith('@deepseek-ai/dsh-'),
)

describe('DSH peer ranges', () => {
  it('shares host-owned runtime packages instead of installing private copies', () => {
    for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/schemastery']) {
      expect(manifest.dependencies ?? {}).not.toHaveProperty(name)
      expect(manifest.peerDependencies[name]).toBeDefined()
    }
    expect(manifest.peerDependencies['@deepseek-ai/schemastery']).toBe('~3.20.0')
    const cohort = manifest.dshCompatibility[process.env.DSH_TEST_VERSION ?? '0.3.0-rc.5']
    expect(manifest.devDependencies['@deepseek-ai/cordis']).toBe(cohort.cordis)
    expect(manifest.devDependencies['@deepseek-ai/schemastery']).toBe(cohort.schemastery)
  })

  it('declares a peer range for every consumed host package', () => {
    expect(dshPeers.map(([name]) => name).sort()).toEqual([
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-compaction',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-session',
      '@deepseek-ai/dsh-settings',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-typert-protocol',
    ])
  })

  it('declares the 0.3.0 release-candidate corridor for every DSH peer', () => {
    expect(manifest.engines.dsh).toBe(PEER_RANGE)
    expect(new Set(dshPeers.map(([, range]) => range))).toEqual(new Set([PEER_RANGE]))
  })

  for (const host of SUPPORTED_HOSTS) {
    it(`admits dsh ${host}`, () => {
      for (const [name, range] of dshPeers) {
        expect(admits(host, range), `${name} range "${range}" must admit ${host}`).toBe(true)
      }
    })
  }

  for (const host of REFUSED_HOSTS) {
    it(`refuses dsh ${host}`, () => {
      for (const [name, range] of dshPeers) {
        expect(admits(host, range), `${name} range "${range}" must refuse ${host}`).toBe(false)
      }
    })
  }

  it('loads the Plugins page provider instead of the retired settings plugin', () => {
    expect(manifest.dsh.client.inject).toContain('@deepseek-ai/dsh-client-ui-plugin-manager')
    expect(manifest.dsh.client.inject).not.toContain('@deepseek-ai/dsh-client-ui-settings-plugins')
  })

  it('keeps later 0.3.0 release candidates inside the peer corridor', () => {
    for (const [name, range] of dshPeers) {
      expect(admits('0.3.0-rc.6', range), `${name} range "${range}" must admit future 0.3.0 RCs`).toBe(true)
    }
  })

  it('keeps the @deepseek-ai devDependency cohort on the newest supported host', () => {
    const versions = new Set(
      Object.entries(manifest.devDependencies)
        .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
        .map(([, version]) => version),
    )
    expect(versions).toEqual(new Set([process.env.DSH_TEST_VERSION ?? '0.3.0-rc.5']))
  })
})
