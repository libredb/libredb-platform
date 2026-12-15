import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ENGINE_CATALOG } from '@/shared/lib/engine-catalog/catalog'

// Platform holds no per-engine knowledge in code: what an engine takes comes from the engine catalog of the pinned
// Studio build, so a branch on an engine id would hold back an engine the catalog serves. Only data keyed by engine id
// names one: the least-privilege guidance and the interim key rules, each with the reason in its own docblock.

const SRC = path.resolve(__dirname, '../../../')
const KEYED_BY_ENGINE = new Set([
  path.join(SRC, 'features/connections/lib/least-privilege-guidance.ts'),
  path.join(SRC, 'features/connections/lib/interim-key-rules.ts'),
])
// Files whose literals equal an engine id without being per-engine behaviour, each with its reason.
const NOT_ENGINE_BEHAVIOUR: Readonly<Record<string, string>> = {
  // Static decorative data of the login hero, which draws engine chips and never reaches a connection.
  [path.join(SRC, 'features/auth/lib/hero-demo-data.ts')]: 'decorative login hero data',
}
const SOURCE = /\.(?:ts|tsx)$/
const TEST = /\.test\.(?:ts|tsx)$/
const GOVERNABLE_IDS: ReadonlySet<string> = new Set(ENGINE_CATALOG.filter((entry) => entry.governable).map((entry) => entry.id))

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? listFiles(full) : [full]
  })
}

/** Every string literal of a source text that equals a governable engine id, as `file:line "id"`. */
function literalsIn(file: string, text: string): string[] {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && GOVERNABLE_IDS.has(node.text)) {
      // A module specifier names a package, and an indexed access type such as StorageConfig['s3'] names a member.
      const parent = node.parent
      const specifier = ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)
      const member = ts.isLiteralTypeNode(parent) && ts.isIndexedAccessTypeNode(parent.parent)
      if (!specifier && !member) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart())
        found.push(`${path.relative(SRC, file)}:${line + 1} ${JSON.stringify(node.text)}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function engineLiterals(file: string): string[] {
  return literalsIn(file, readFileSync(file, 'utf8'))
}

describe('no engine literal', () => {
  it('no source under src names an engine id outside the data keyed by engine', () => {
    expect(GOVERNABLE_IDS.size).toBeGreaterThan(6)
    const files = listFiles(SRC).filter(
      (file) => SOURCE.test(file) && !TEST.test(file) && !KEYED_BY_ENGINE.has(file) && !(file in NOT_ENGINE_BEHAVIOUR),
    )
    expect(files.flatMap(engineLiterals)).toEqual([])
  })

  it('refuses a comparison with an engine id, and passes a module specifier and an indexed access type', () => {
    const planted = path.join(SRC, 'planted.ts')
    const text = ["import redis from 'redis'", "type Bucket = StorageConfig['s3']", "if (engine === 'redis') read()"].join('\n')
    expect(literalsIn(planted, text)).toEqual(['planted.ts:3 "redis"'])
  })
})
