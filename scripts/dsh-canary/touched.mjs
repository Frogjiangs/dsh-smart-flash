/** Which declarations of DSH our code uses, read from DSH's own type files, and what changed between two versions. */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { SCOPE } from './npm.mjs'

const OURS = ['subscription', 'src']
const slashes = path => path.replaceAll('\\', '/')

function walk(dir, out = []) {
  for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
    const path = slashes(join(dir, entry.name))
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(path, out) }
    else out.push(path)
  }
  return out
}

/**
 * @param ts the TypeScript module
 * @param tree our source tree
 * @param modules folders that hold node_modules; DSH's own packages come from the first one only
 * @returns { uses: { 'pkg#Name.member': { text, doc, at: ['file:line'] } }, declared, manifests, imports, missing }
 *   declared: everything those packages declare, as hashes. Our code cannot see a member of something that went away,
 *   so only this tells a member that is gone from one that is merely out of reach.
 */
export function touched({ ts, tree, modules }) {
  tree = slashes(tree)
  modules = modules.map(slashes)
  const options = {
    target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true, strict: true, allowImportingTsExtensions: true, jsx: ts.JsxEmit.ReactJSX, skipLibCheck: true, types: [],
    lib: ['lib.es2024.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], preserveSymlinks: false,
  }
  const host = ts.createCompilerHost(options)
  const missing = new Set(), imports = new Set()
  host.resolveModuleNameLiterals = (names, from) => names.map(({ text }) => {
    if (text.startsWith('.') || text.startsWith('/')) return ts.resolveModuleName(text, from, options, host)
    const inside = modules.some(dir => slashes(from).startsWith(dir + '/node_modules/'))
    if (text.startsWith(SCOPE) && !inside) imports.add(text)
    const starts = [...inside ? [from] : [], ...(text.startsWith(SCOPE) ? modules.slice(0, 1) : modules).map(dir => dir + '/_.ts')]
    for (const start of starts) {
      const found = ts.resolveModuleName(text, start, options, host)
      if (found.resolvedModule) return found
    }
    if (text.startsWith(SCOPE) && !inside) missing.add(text)
    return { resolvedModule: undefined }
  })
  const program = ts.createProgram(['subscription/index.ts', 'subscription/client.tsx'].map(f => tree + '/' + f), options, host)
  const checker = program.getTypeChecker()
  const printer = ts.createPrinter({ removeComments: true })
  // Installed packages may be links into a store: the package is what follows the last node_modules.
  const packageOf = file => /.*\/node_modules\/(@deepseek-ai\/[^/]+)\//.exec(slashes(file))?.[1]
  const print = node => printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()).replace(/\s+/g, ' ').trim()
  const docOf = node => ts.getJSDocCommentsAndTags(node).map(d => d.getText()).join('\n').replace(/^\s*(\/\*\*|\*\/|\*)\s?|\*\/\s*$/gm, '').replace(/\s+/g, ' ').trim()
  const nameOf = node => {
    const parts = []
    for (let n = node; n && !ts.isSourceFile(n); n = n.parent) {
      if (ts.isModuleDeclaration(n)) continue
      if (n.name && (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name))) parts.unshift(n.name.text)
    }
    return parts.join('.')
  }
  const worth = node => !ts.isTypeParameterDeclaration(node) && !ts.isParameter(node) && !ts.isSourceFile(node) && !ts.isImportClause(node)
    && !ts.isImportSpecifier(node) && !ts.isExportSpecifier(node) && !ts.isNamespaceImport(node)
  const members = node => ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node) ? node.members
    : ts.isEnumDeclaration(node) ? node.members : ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type) ? node.type.members : undefined
  const uses = {}
  const note = (declarations, at) => {
    for (const node of declarations ?? []) {
      const pkg = packageOf(node.getSourceFile().fileName)
      if (!pkg || !worth(node)) continue
      const name = nameOf(node)
      if (!name) continue
      const id = pkg.slice(SCOPE.length) + '#' + name
      const use = uses[id] ??= { texts: new Set(), doc: '', at: new Set() }
      use.at.add(at)
      const inner = members(node)
      if (inner) {
        use.members ??= {}
        for (const m of inner) use.members[m.name ? m.name.getText() : print(m)] = print(m)
      } else use.texts.add(print(ts.isVariableDeclaration(node) ? node.parent.parent : node))
      use.doc ||= docOf(ts.isVariableDeclaration(node) ? node.parent.parent : node)
    }
  }

  // Names that code reaches by a string: services, events and slots.
  const keyed = new Map(), packages = join(modules[0], 'node_modules', SCOPE)
  for (const file of readdirSync(packages).flatMap(name => walk(realpathSync(join(packages, name)))).filter(f => f.endsWith('.d.ts'))) {
    const text = readFileSync(file, 'utf8')
    if (!/interface (Context|Events|\w*Slots?\w*|\w*(?:Map|Registry|Methods|Contract)s?)\b/.test(text)) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2024, true)
    const visit = node => {
      if (ts.isInterfaceDeclaration(node)) for (const m of node.members) {
        if (!m.name || !(ts.isStringLiteral(m.name) || (node.name.text === 'Context' && ts.isIdentifier(m.name)))) continue
        const key = m.name.text
        keyed.set(key, [...keyed.get(key) ?? [], m])
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  const files = OURS.flatMap(dir => walk(tree + '/' + dir)).filter(f => /\.(ts|tsx|mjs)$/.test(f) && !/\.d\.m?ts$/.test(f))
  const byString = /[./:]/
  for (const file of files) {
    const typed = program.getSourceFile(file), source = typed ?? ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2024, true)
    const where = node => relative(tree, file).replaceAll('\\', '/') + ':' + (source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
    const service = node => {
      const up = node.parent
      if (ts.isArrayLiteralExpression(up)) return true
      return ts.isCallExpression(up) && ts.isPropertyAccessExpression(up.expression) && ['get', 'inject', 'provide', 'set'].includes(up.expression.name.text)
    }
    const visit = node => {
      if (ts.isStringLiteralLike(node) && keyed.has(node.text) && (byString.test(node.text) || service(node))) note(keyed.get(node.text), where(node))
      if (typed && ts.isIdentifier(node)) {
        let symbol = checker.getSymbolAtLocation(node)
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
        note(symbol?.declarations, where(node))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }

  const manifests = {}
  for (const id of Object.keys(uses)) {
    const pkg = id.split('#')[0]
    if (manifests[pkg]) continue
    const { version, exports = {}, dsh, engines, peerDependencies = {} } = JSON.parse(readFileSync(join(modules[0], 'node_modules', SCOPE + pkg, 'package.json'), 'utf8'))
    manifests[pkg] = { version, entries: Object.keys(exports).sort(), dsh, engines, peers: Object.keys(peerDependencies).sort() }
  }
  const declared = {}
  for (const source of program.getSourceFiles()) {
    const pkg = packageOf(source.fileName)?.slice(SCOPE.length)
    if (!pkg || !manifests[pkg]) continue
    const visit = node => {
      const name = node.name && worth(node) ? nameOf(node) : ''
      if (name && !ts.isModuleDeclaration(node)) (declared[pkg + '#' + name] ??= new Set()).add(print(ts.isVariableDeclaration(node) ? node.parent.parent : node))
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  const digest = texts => createHash('sha256').update([...texts].sort().join(' ; ')).digest('base64url').slice(0, 10)
  const plain = Object.fromEntries(Object.entries(uses).sort(([a], [b]) => a < b ? -1 : 1).map(([id, u]) =>
    [id, { text: [...u.texts].sort().join(' ; '), ...u.members ? { members: u.members } : {}, doc: u.doc, at: [...u.at] }]))
  return { uses: plain, declared: Object.fromEntries(Object.entries(declared).map(([id, texts]) => [id, digest(texts)])), manifests, imports: [...imports].sort(), missing: [...missing].sort() }
}
