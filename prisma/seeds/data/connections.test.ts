import { describe, expect, it } from 'vitest'
import { parseEngineFields } from '../../../src/features/connections/lib/database-connection.schema'
import { CONNECTIONS } from './connections'

describe('the development seed connections', () => {
  it('each holds a definition and credentials its engine admits, as the connection form would write them', () => {
    expect(CONNECTIONS.length).toBeGreaterThan(0)
    for (const connection of CONNECTIONS) {
      const input = {
        definition: connection.definition,
        readCredential: connection.readCredential,
        writeCredential: connection.writeCredential,
      }
      const parsed = parseEngineFields(connection.engine, input)
      // The seed seals what it holds, so it must hold the values the schemas emit.
      expect(parsed, connection.name).toEqual(JSON.parse(JSON.stringify(input)))
    }
  })
})
