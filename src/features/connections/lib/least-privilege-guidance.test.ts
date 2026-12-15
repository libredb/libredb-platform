import { describe, expect, it } from 'vitest'
import { ENGINE_IDS, engineSpec, isEngineId } from './engines'
import { LEAST_PRIVILEGE_GUIDANCE } from './least-privilege-guidance'

describe('least-privilege guidance', () => {
  it('names only engines Platform offers, and reaches each engine spec', () => {
    const engines = Object.keys(LEAST_PRIVILEGE_GUIDANCE)
    expect(engines.sort()).toEqual(['mongodb', 'mssql', 'mysql', 'oracle', 'postgres', 'redis'])
    for (const engine of engines) {
      expect(isEngineId(engine), engine).toBe(true)
      const guidance = engineSpec(engine).guidance
      expect(guidance, engine).toBe(LEAST_PRIVILEGE_GUIDANCE[engine])
      expect(guidance?.statements.length, engine).toBeGreaterThan(0)
    }
  })

  it('an engine without guidance has none in its spec', () => {
    const without = ENGINE_IDS.filter((engine) => !(engine in LEAST_PRIVILEGE_GUIDANCE))
    expect(without.length).toBe(ENGINE_IDS.length - 6)
    for (const engine of without) expect(engineSpec(engine), engine).not.toHaveProperty('guidance')
  })
})
