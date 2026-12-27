/**
 * INV-12 静态架构红线不变量锁（毫秒级、100% 确定性、零网络/零写盘）
 *
 * 覆盖四大结构红线（对照 NEXTGEN-BLUEPRINT.md 与 D2-10 审计）：
 * - INV-12A: 零循环依赖 DAG（Tarjan 强连通分量 SCC，节点数 >= 2 严格为 0；区分运行时值图与全量静态模块图）
 * - INV-12B: 零散落厂商硬编码（INV-ARCH-2：profiles/ 与适配器声明文件之外禁止厂商特权逻辑与散落字面特判）
 * - INV-12C: 10/10 全票表决负资产清零哨兵（cache-warmer / checkpoint-choice / goal-resume / adapter）
 *            + 核心代码模块 600 行巨石红线（总行数一条 0.6.7 起撤掉：它逼着把代码写挤）
 * - INV-12D: 纯核心模块宿主解耦防污染守卫（区分运行时值依赖与仅类型导入，显式只缩不增宿主边界白名单，
 *            禁止纯核心模块新增 @deepseek-ai/dsh-* / cordis 直接引入，白名单去耦合自动提示收紧）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SPEC_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SPEC_DIR, '../../..')

const CODE_SCAN_DIRS = ['src', 'subscription'] as const

/** 单个产品代码模块（.ts / .tsx / .mjs）巨石红线。 */
const MAX_CODE_MODULE_LINES = 600

/** 10/10 全票表决删除的子系统（在 src/ 与 subscription/ 任意深度均禁止存在）。 */
const BANNED_SUBSYSTEM_STEMS = new Set(['cache-warmer', 'checkpoint-choice', 'goal-resume'])
/** 10/10 全票表决删除的顶层遗留垫片路径。 */
const BANNED_LEGACY_PATHS = new Set(['subscription/adapter.ts', 'src/adapter.ts'])

/**
 * INV-ARCH-2 允许出现声明式厂商数据的目录与文件：
 * - profiles/（L1 声明式 ProviderProfile）
 * - adapters/、adapter/、quota-adapters/（L4 额度/供应商适配器目录）
 * - provider-profile(s).*、quota-adapter(s).*、migrate-legacy.*、legacy-import.*
 */
const VENDOR_EXEMPT_PATH_RE =
  /(?:^|\/)(?:profiles|adapters?|quota-adapters?)\/|(?:^|\/)(?:provider-?profiles?|quota-?adapters?|migrate-?legacy|legacy-?import)\.(?:ts|tsx|mjs)$/

/** 禁止散落在核心路由/调度/传输/前端中的厂商特权符号。 */
const BANNED_PRIVILEGE_SYMBOLS = new Set([
  'ollamaFirst',
  'ollamaPair',
  'KEEP_WARM_LINES',
  'GO_FLASH_MAX_OUTPUT',
  'OLLAMA_MIN_USD',
])

/** 禁止作为硬编码分支/查表键散落于核心逻辑的厂商路由与额度标识。 */
const VENDOR_ROUTE_IDS = new Set([
  'go',
  'ollama',
  'opencode-go',
  'ollama-cloud',
  'command-code',
  'synthetic',
  'qwen-token-plan',
  'qwen-token-plan-cn',
])

/** 禁止散落匹配的具体厂商字面量（域名、私有会话头、command-code 标识）。 */
const SCATTERED_VENDOR_LITERAL_RE =
  /(?:^command-code$|commandcode\.ai|commandcode-session-id|synthetic\.new|ollama\.com|opencode\.ai|x-opencode-session)/i

const CODE_FILE_RE = /\.(?:ts|tsx|mjs)$/
const DECL_FILE_RE = /\.d\.m?ts$/

/** DSH / Cordis 宿主包名匹配规则（含 @deepseek-ai/dsh-*、@deepseek-ai/cordis、cordis、@cordisjs/* 及子路径）。 */
const HOST_MODULE_SPECIFIER_RE = /^(?:@deepseek-ai\/(?:dsh-[^/]+|cordis)|cordis|@cordisjs\/[^/]+)(?:\/|$)/
/** 模板字符串与动态拼接前缀匹配（防止 `import(\`@deepseek-ai/dsh-${x}\`)` / `import(\`@deepseek-ai/${x}\`)` 等绕过字面量检查）。 */
const HOST_MODULE_TEMPLATE_PREFIX_RE = /^(?:@deepseek-ai\/(?:$|dsh|cordis)|cordis(?:\/|$)|@cordisjs\/)/
const GLOBAL_OBJECT_NAMES: ReadonlySet<string> = new Set(['globalThis', 'global', 'window', 'self'])

/**
 * INV-12D 运行时值依赖白名单（显式、最小、只缩不增）。
 * 仅允许当前确实依赖 DSH / Cordis 运行时值（import / export ... from / dynamic import() / require / require.resolve / createRequire）的适配层文件；
 * 一旦脱离运行时值依赖，测试会自动失败并提示降级至 HOST_TYPE_ONLY_ALLOWLIST 或彻底移除。
 */
const HOST_ADAPTER_VALUE_ALLOWLIST: ReadonlySet<string> = new Set([
  'src/remote.ts',
  'subscription/account-line.ts',
  'subscription/differences.ts',
  'subscription/endings.ts',
  'subscription/flash-model.ts',
  'subscription/history.ts',
  'subscription/index.ts',
])

/**
 * INV-12D 仅类型宿主依赖白名单（显式、最小、只缩不增）。
 * 仅允许当前仅通过 `import type` / `export type` / `import()` 类型查询 / `declare module` 引用 DSH / Cordis 的文件；
 * 禁止升级为运行时值依赖，且一旦脱离所有宿主类型依赖，测试会自动失败并提示从白名单移除。
 */
const HOST_TYPE_ONLY_ALLOWLIST: ReadonlySet<string> = new Set([
  'src/client/remote.ts',
  'subscription/bridge-port.ts',
  'subscription/client-accounts.tsx',
  'subscription/client-live.tsx',
  'subscription/client-pending.tsx',
  'subscription/client.tsx',
  'subscription/contracts.ts',
  'subscription/failures.ts',
  'subscription/hide-keys.ts',
  'subscription/host-commands.ts',
  'subscription/host-providers.ts',
  'subscription/live-state.ts',
  'subscription/request.ts',
  'subscription/send-gate.ts',
  'subscription/send-types.ts',
  'subscription/send.ts',
  'subscription/session-warmer.ts',
  'subscription/step.ts',
])

type HostDepForm =
  | 'import'
  | 'export-from'
  | 'import-equals'
  | 'dynamic-import'
  | 'require'
  | 'require-resolve'
  | 'import-type'
  | 'declare-module'
  | 'reference-types'

interface HostDependency {
  readonly file: string
  readonly line: number
  readonly specifier: string
  readonly kind: 'value' | 'type'
  readonly form: HostDepForm
}

interface ModuleEdge {
  readonly from: string
  readonly to: string
  readonly kind: 'runtime' | 'type'
}

interface SccReport {
  readonly nodes: readonly string[]
  readonly internalEdges: readonly ModuleEdge[]
}

interface HardcodeViolation {
  readonly file: string
  readonly line: number
  readonly rule: 'privilege-symbol' | 'vendor-branch' | 'vendor-case' | 'vendor-literal' | 'vendor-table' | 'vendor-list'
  readonly detail: string
}

function toPosixRel(absPath: string): string {
  return path.relative(ROOT, absPath).split(path.sep).join('/')
}

function collectFiles(dirs: readonly string[], match: (rel: string) => boolean): string[] {
  const out: string[] = []
  const walk = (absDir: string): void => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'lib') continue
      const full = path.join(absDir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else {
        const rel = toPosixRel(full)
        if (match(rel)) out.push(rel)
      }
    }
  }
  for (const dir of dirs) {
    const abs = path.join(ROOT, dir)
    if (fs.existsSync(abs)) walk(abs)
  }
  return out.sort()
}

function countLines(content: string): number {
  if (content.length === 0) return 0
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length
}

function parseSource(rel: string, content: string): ts.SourceFile {
  const kind = rel.endsWith('.tsx') ? ts.ScriptKind.TSX : rel.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS
  return ts.createSourceFile(rel, content, ts.ScriptTarget.ESNext, true, kind)
}

function resolveRelativeModule(fromRel: string, specifier: string, moduleSet: ReadonlySet<string>): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../') && specifier !== '.' && specifier !== '..') {
    return undefined
  }
  const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier))
  const candidates = [
    normalized,
    normalized.replace(/\.js$/, '.ts'),
    normalized.replace(/\.js$/, '.tsx'),
    normalized.replace(/\.jsx$/, '.tsx'),
    `${normalized}.ts`,
    `${normalized}.tsx`,
    `${normalized}.mjs`,
    `${normalized}/index.ts`,
    `${normalized}/index.tsx`,
    `${normalized}/index.mjs`,
  ]
  for (const candidate of candidates) {
    if (moduleSet.has(candidate)) return candidate
  }
  return undefined
}

function isImportTypeOnly(stmt: ts.ImportDeclaration): boolean {
  const clause = stmt.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    const elements = clause.namedBindings.elements
    return elements.length > 0 && elements.every(el => el.isTypeOnly)
  }
  return false
}

function isExportTypeOnly(stmt: ts.ExportDeclaration): boolean {
  if (stmt.isTypeOnly) return true
  if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
    const elements = stmt.exportClause.elements
    return elements.length > 0 && elements.every(el => el.isTypeOnly)
  }
  return false
}

function buildModuleGraph(codeFiles: readonly string[]): {
  readonly fullAdj: Map<string, Set<string>>
  readonly runtimeAdj: Map<string, Set<string>>
  readonly edges: ModuleEdge[]
  readonly parsed: Map<string, ts.SourceFile>
  readonly rawText: Map<string, string>
} {
  const moduleSet = new Set(codeFiles)
  const fullAdj = new Map<string, Set<string>>()
  const runtimeAdj = new Map<string, Set<string>>()
  const parsed = new Map<string, ts.SourceFile>()
  const rawText = new Map<string, string>()
  const edges: ModuleEdge[] = []

  for (const rel of codeFiles) {
    fullAdj.set(rel, new Set())
    runtimeAdj.set(rel, new Set())
  }

  for (const rel of codeFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    rawText.set(rel, content)
    const sf = parseSource(rel, content)
    parsed.set(rel, sf)

    const seenEdgeKind = new Map<string, 'runtime' | 'type'>()
    const recordEdge = (target: string, typeOnly: boolean): void => {
      fullAdj.get(rel)!.add(target)
      if (!typeOnly) runtimeAdj.get(rel)!.add(target)
      const prev = seenEdgeKind.get(target)
      if (prev !== 'runtime') {
        seenEdgeKind.set(target, typeOnly ? 'type' : 'runtime')
      }
    }

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolveRelativeModule(rel, stmt.moduleSpecifier.text, moduleSet)
        if (target) recordEdge(target, isImportTypeOnly(stmt))
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolveRelativeModule(rel, stmt.moduleSpecifier.text, moduleSet)
        if (target) recordEdge(target, isExportTypeOnly(stmt))
      }
    }

    for (const [to, kind] of [...seenEdgeKind.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      edges.push({ from: rel, to, kind })
    }
  }

  return { fullAdj, runtimeAdj, edges, parsed, rawText }
}

/** 标准 Tarjan 强连通分量算法，返回所有节点数 >= 2 的 SCC（按字典序稳定排序）。 */
function tarjanScc(adj: ReadonlyMap<string, ReadonlySet<string>>, allEdges: readonly ModuleEdge[]): SccReport[] {
  let nextIndex = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const rawComponents: string[][] = []

  const strongConnect = (v: string): void => {
    indices.set(v, nextIndex)
    lowlink.set(v, nextIndex)
    nextIndex += 1
    stack.push(v)
    onStack.add(v)

    const neighbors = [...(adj.get(v) ?? [])].sort()
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = []
      while (true) {
        const w = stack.pop()!
        onStack.delete(w)
        comp.push(w)
        if (w === v) break
      }
      if (comp.length >= 2) {
        comp.sort()
        rawComponents.push(comp)
      }
    }
  }

  for (const node of [...adj.keys()].sort()) {
    if (!indices.has(node)) strongConnect(node)
  }

  rawComponents.sort((a, b) => a[0]!.localeCompare(b[0]!))

  return rawComponents.map(nodes => {
    const memberSet = new Set(nodes)
    const internalEdges = allEdges
      .filter(e => memberSet.has(e.from) && memberSet.has(e.to))
      .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    return { nodes, internalEdges }
  })
}

function formatSccs(label: string, sccs: readonly SccReport[]): string {
  const lines = [`${label}: 检出 ${sccs.length} 组循环依赖 SCC（节点数 >= 2）`]
  sccs.forEach((scc, i) => {
    lines.push(`  SCC-${i + 1} (${scc.nodes.length} nodes): ${scc.nodes.join(', ')}`)
    for (const e of scc.internalEdges) {
      lines.push(`    - ${e.from} -> ${e.to} [${e.kind}]`)
    }
  })
  return lines.join('\n')
}

function isStringLit(node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
}

function scanVendorHardcodes(codeFiles: readonly string[], parsed: ReadonlyMap<string, ts.SourceFile>): HardcodeViolation[] {
  const violations: HardcodeViolation[] = []

  for (const rel of codeFiles) {
    if (VENDOR_EXEMPT_PATH_RE.test(rel)) continue
    const sf = parsed.get(rel)!
    const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    const snippetOf = (node: ts.Node): string => node.getText(sf).replace(/\s+/g, ' ').slice(0, 96)
    const push = (rule: HardcodeViolation['rule'], node: ts.Node, detail: string): void => {
      violations.push({ file: rel, line: lineOf(node), rule, detail })
    }

    const visit = (node: ts.Node): void => {
      // 1. 禁止的厂商特权逻辑符号（如 ollamaFirst / ollamaPair / KEEP_WARM_LINES 等）
      if (ts.isIdentifier(node) && BANNED_PRIVILEGE_SYMBOLS.has(node.text)) {
        push('privilege-symbol', node, node.text)
      }

      // 2. 二元等值/不等值比较中的硬编码厂商路由分支（如 route === 'ollama' / route === 'go'）
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind
        const isEquality =
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken
        if (isEquality) {
          const lit = isStringLit(node.right) ? node.right : isStringLit(node.left) ? node.left : undefined
          if (lit && VENDOR_ROUTE_IDS.has(lit.text)) {
            push('vendor-branch', node, snippetOf(node))
          }
        }
      }

      // 2b. switch/case 硬编码厂商路由分支
      if (ts.isCaseClause(node) && isStringLit(node.expression) && VENDOR_ROUTE_IDS.has(node.expression.text)) {
        push('vendor-case', node, `case '${node.expression.text}'`)
      }

      // 3. 散落厂商域名 / 私有会话头 / command-code 字面量（排除类型字面量与长散文注释）
      if (isStringLit(node) && !ts.isLiteralTypeNode(node.parent)) {
        const text = node.text.trim()
        if (text.length <= 120 && SCATTERED_VENDOR_LITERAL_RE.test(text)) {
          const alreadyBranch =
            text.toLowerCase() === 'command-code' && (ts.isBinaryExpression(node.parent) || ts.isCaseClause(node.parent))
          if (!alreadyBranch) {
            push('vendor-literal', node, JSON.stringify(text))
          }
        }
      }

      // 4. 散落硬编码多厂商查表对象（同时包含 >= 2 个厂商键，如 { go: ..., ollama: ... }）
      if (ts.isObjectLiteralExpression(node)) {
        const keys: string[] = []
        for (const prop of node.properties) {
          if (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop) || ts.isShorthandPropertyAssignment(prop)) {
            const name = prop.name
            if (ts.isIdentifier(name) || isStringLit(name)) keys.push(name.text)
          }
        }
        const matched = keys.filter(k => VENDOR_ROUTE_IDS.has(k))
        if (matched.length >= 2) {
          push('vendor-table', node, `object keys [${matched.join(', ')}]`)
        }
      }

      // 4b. 散落硬编码多厂商数组（如 ['go', 'ollama', ...]）
      if (ts.isArrayLiteralExpression(node)) {
        const matched = node.elements
          .filter(isStringLit)
          .map(e => e.text)
          .filter(k => VENDOR_ROUTE_IDS.has(k))
        if (matched.length >= 2) {
          push('vendor-list', node, `array [${matched.join(', ')}]`)
        }
      }

      ts.forEachChild(node, visit)
    }

    visit(sf)
  }

  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule))
}

function formatHardcodes(violations: readonly HardcodeViolation[]): string {
  const byFile = new Map<string, HardcodeViolation[]>()
  for (const v of violations) {
    const list = byFile.get(v.file) ?? []
    list.push(v)
    byFile.set(v.file, list)
  }
  const lines = [`INV-ARCH-2 违规总计: ${violations.length} 处，涉及 ${byFile.size} 个非 profiles/适配器 文件:`]
  for (const [file, list] of byFile) {
    lines.push(`  ${file} (${list.length}):`)
    for (const v of list) {
      lines.push(`    L${v.line} [${v.rule}] ${v.detail}`)
    }
  }
  return lines.join('\n')
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

function evalConstString(expr: ts.Expression): string | undefined {
  const u = unwrapExpr(expr)
  if (isStringLit(u)) return u.text
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalConstString(u.left)
    if (left === undefined) return undefined
    const right = evalConstString(u.right)
    return right === undefined ? undefined : left + right
  }
  if (ts.isTemplateExpression(u)) {
    let out = u.head.text
    for (const span of u.templateSpans) {
      const part = evalConstString(span.expression)
      if (part === undefined) return undefined
      out += part + span.literal.text
    }
    return out
  }
  return undefined
}

function extractStaticPrefix(expr: ts.Expression): string | undefined {
  const u = unwrapExpr(expr)
  if (isStringLit(u)) return u.text
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const leftConst = evalConstString(u.left)
    if (leftConst !== undefined) {
      const rightPrefix = extractStaticPrefix(u.right)
      return rightPrefix !== undefined ? leftConst + rightPrefix : leftConst
    }
    return extractStaticPrefix(u.left)
  }
  if (ts.isTemplateExpression(u)) {
    let prefix = u.head.text
    for (const span of u.templateSpans) {
      const part = evalConstString(span.expression)
      if (part === undefined) {
        const sub = extractStaticPrefix(span.expression)
        if (sub !== undefined) prefix += sub
        break
      }
      prefix += part + span.literal.text
    }
    return prefix
  }
  return undefined
}

function extractHostSpecifier(expr: ts.Expression): string | undefined {
  const exact = evalConstString(expr)
  if (exact !== undefined) {
    return HOST_MODULE_SPECIFIER_RE.test(exact) ? exact : undefined
  }
  const prefix = extractStaticPrefix(expr)
  if (prefix !== undefined && HOST_MODULE_TEMPLATE_PREFIX_RE.test(prefix)) {
    return `${prefix}...`
  }
  return undefined
}

function getMemberObject(expr: ts.Expression, propName: string): ts.Expression | undefined {
  const u = unwrapExpr(expr)
  if (ts.isPropertyAccessExpression(u) && u.name.text === propName) return u.expression
  if (ts.isElementAccessExpression(u) && evalConstString(u.argumentExpression) === propName) return u.expression
  return undefined
}

function isCreateRequireCall(expr: ts.Expression, createRequireNames: ReadonlySet<string>): boolean {
  const u = unwrapExpr(expr)
  if (!ts.isCallExpression(u)) return false
  const callee = unwrapExpr(u.expression)
  if (ts.isIdentifier(callee)) return createRequireNames.has(callee.text)
  return getMemberObject(callee, 'createRequire') !== undefined
}

function isRequireExpr(
  expr: ts.Expression,
  requireAliases: ReadonlySet<string>,
  createRequireNames: ReadonlySet<string>,
): boolean {
  const u = unwrapExpr(expr)
  if (ts.isIdentifier(u) && requireAliases.has(u.text)) return true
  if (isCreateRequireCall(u, createRequireNames)) return true
  const reqObj = getMemberObject(u, 'require')
  if (reqObj) {
    const obj = unwrapExpr(reqObj)
    if (ts.isIdentifier(obj) && GLOBAL_OBJECT_NAMES.has(obj.text)) return true
  }
  return false
}

function isImportMeta(expr: ts.Expression): boolean {
  const u = unwrapExpr(expr)
  return ts.isMetaProperty(u) && u.keywordToken === ts.SyntaxKind.ImportKeyword && u.name.text === 'meta'
}

function scanHostDependencies(
  codeFiles: readonly string[],
  parsed: ReadonlyMap<string, ts.SourceFile>,
): Map<string, HostDependency[]> {
  const result = new Map<string, HostDependency[]>()

  for (const rel of codeFiles) {
    const sf = parsed.get(rel)!
    const deps: HostDependency[] = []
    const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1
    const push = (pos: number, specifier: string, kind: 'value' | 'type', form: HostDepForm): void => {
      deps.push({ file: rel, line: lineOf(pos), specifier, kind, form })
    }

    const createRequireNames = new Set<string>(['createRequire'])
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        (stmt.moduleSpecifier.text === 'node:module' || stmt.moduleSpecifier.text === 'module') &&
        stmt.importClause?.namedBindings &&
        ts.isNamedImports(stmt.importClause.namedBindings)
      ) {
        for (const el of stmt.importClause.namedBindings.elements) {
          if (!el.isTypeOnly && (el.propertyName?.text ?? el.name.text) === 'createRequire') {
            createRequireNames.add(el.name.text)
          }
        }
      }
    }

    const requireAliases = new Set<string>(['require'])
    const resolveAliases = new Set<string>()
    const trackAlias = (name: string, rhs: ts.Expression): void => {
      const u = unwrapExpr(rhs)
      if (
        (ts.isIdentifier(u) && createRequireNames.has(u.text)) ||
        getMemberObject(u, 'createRequire') !== undefined
      ) {
        createRequireNames.add(name)
      } else if (isRequireExpr(u, requireAliases, createRequireNames)) {
        requireAliases.add(name)
      } else {
        const resolveTarget = getMemberObject(u, 'resolve')
        if (resolveTarget && (isRequireExpr(resolveTarget, requireAliases, createRequireNames) || isImportMeta(resolveTarget))) {
          resolveAliases.add(name)
        }
      }
    }
    const collectRequireAliases = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name)) {
          trackAlias(node.name.text, node.initializer)
        } else if (ts.isObjectBindingPattern(node.name) && isRequireExpr(node.initializer, requireAliases, createRequireNames)) {
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue
            const prop = el.propertyName
              ? ts.isIdentifier(el.propertyName) || isStringLit(el.propertyName)
                ? el.propertyName.text
                : undefined
              : el.name.text
            if (prop === 'resolve') resolveAliases.add(el.name.text)
          }
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        trackAlias(node.left.text, node.right)
      }
      ts.forEachChild(node, collectRequireAliases)
    }
    collectRequireAliases(sf)

    for (const ref of sf.typeReferenceDirectives) {
      if (HOST_MODULE_SPECIFIER_RE.test(ref.fileName)) {
        push(ref.pos, ref.fileName, 'type', 'reference-types')
      }
    }

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (HOST_MODULE_SPECIFIER_RE.test(spec)) {
          push(node.getStart(sf), spec, isImportTypeOnly(node) ? 'type' : 'value', 'import')
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (HOST_MODULE_SPECIFIER_RE.test(spec)) {
          push(node.getStart(sf), spec, isExportTypeOnly(node) ? 'type' : 'value', 'export-from')
        }
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        isStringLit(node.moduleReference.expression)
      ) {
        const spec = node.moduleReference.expression.text
        if (HOST_MODULE_SPECIFIER_RE.test(spec)) {
          push(node.getStart(sf), spec, node.isTypeOnly ? 'type' : 'value', 'import-equals')
        }
      } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
        const arg0 = node.arguments[0]!
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const spec = extractHostSpecifier(arg0)
          if (spec) push(node.getStart(sf), spec, 'value', 'dynamic-import')
        } else if (isRequireExpr(node.expression, requireAliases, createRequireNames)) {
          const spec = extractHostSpecifier(arg0)
          if (spec) push(node.getStart(sf), spec, 'value', 'require')
        } else {
          const callee = unwrapExpr(node.expression)
          const resolveTarget = getMemberObject(callee, 'resolve')
          const isRequireResolve =
            (ts.isIdentifier(callee) && resolveAliases.has(callee.text)) ||
            (resolveTarget !== undefined &&
              (isRequireExpr(resolveTarget, requireAliases, createRequireNames) || isImportMeta(resolveTarget)))
          if (isRequireResolve) {
            const spec = extractHostSpecifier(arg0)
            if (spec) push(node.getStart(sf), spec, 'value', 'require-resolve')
          }
        }
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        isStringLit(node.argument.literal)
      ) {
        const spec = node.argument.literal.text
        if (HOST_MODULE_SPECIFIER_RE.test(spec)) {
          push(node.getStart(sf), spec, 'type', 'import-type')
        }
      } else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
        const spec = node.name.text
        if (HOST_MODULE_SPECIFIER_RE.test(spec)) {
          push(node.getStart(sf), spec, 'type', 'declare-module')
        }
      }

      ts.forEachChild(node, visit)
    }

    visit(sf)
    deps.sort((a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier) || a.form.localeCompare(b.form))
    result.set(rel, deps)
  }

  return result
}

function formatHostViolations(label: string, violations: readonly HostDependency[], annotate?: (file: string) => string): string {
  const lines = [`${label}: 检出 ${violations.length} 处违规引入`]
  for (const v of violations) {
    const tag = annotate ? ` ${annotate(v.file)}` : ''
    lines.push(`  ${v.file}:${v.line} [${v.kind}/${v.form}] ${v.specifier}${tag}`)
  }
  return lines.join('\n')
}

const CODE_FILES = collectFiles(CODE_SCAN_DIRS, rel => CODE_FILE_RE.test(rel) && !DECL_FILE_RE.test(rel))
const GRAPH = buildModuleGraph(CODE_FILES)
const HOST_DEPS = scanHostDependencies(CODE_FILES, GRAPH.parsed)

describe('INV-12A · 零循环依赖 DAG (Tarjan SCC === 0)', () => {
  it('运行时值依赖图（排除 import/export type）SCC 数量必须为 0', () => {
    const runtimeEdges = GRAPH.edges.filter(e => e.kind === 'runtime')
    const runtimeSccs = tarjanScc(GRAPH.runtimeAdj, runtimeEdges)
    expect(runtimeSccs, formatSccs('运行时值循环', runtimeSccs)).toEqual([])
  })

  it('全仓静态模块图（含 import/export type）Tarjan SCC 数量必须严格为 0', () => {
    const fullSccs = tarjanScc(GRAPH.fullAdj, GRAPH.edges)
    expect(fullSccs, formatSccs('全仓静态模块循环', fullSccs)).toEqual([])
  })
})

describe('INV-12B · 零散落厂商硬编码 (INV-ARCH-2)', () => {
  it('核心路由/调度/传输/前端目录（profiles/ 与适配器声明之外）不得出现硬编码厂商特权逻辑与字面特判', () => {
    const violations = scanVendorHardcodes(CODE_FILES, GRAPH.parsed)
    expect(violations, formatHardcodes(violations)).toEqual([])
  })
})

describe('INV-12C · 已表决负资产清零哨兵 & 规模护栏', () => {
  it('10/10 全票表决删除的 4 个负资产模块（cache-warmer / checkpoint-choice / goal-resume / adapter）已彻底移除且零残留引用', () => {
    const presentDeadFiles = CODE_FILES.filter(rel => {
      if (BANNED_LEGACY_PATHS.has(rel)) return true
      const stem = path.posix.basename(rel).replace(CODE_FILE_RE, '')
      return BANNED_SUBSYSTEM_STEMS.has(stem)
    }).map(rel => `${rel} (${countLines(GRAPH.rawText.get(rel)!)} 行)`)

    const staleImports: string[] = []
    for (const rel of CODE_FILES) {
      const sf = GRAPH.parsed.get(rel)!
      for (const stmt of sf.statements) {
        if ((ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const spec = stmt.moduleSpecifier.text
          const resolved = resolveRelativeModule(rel, spec, new Set(CODE_FILES))
          const baseStem = path.posix.basename(spec).replace(CODE_FILE_RE, '')
          const hitsDeadSubsystem = BANNED_SUBSYSTEM_STEMS.has(baseStem)
          const hitsLegacyAdapter = resolved !== undefined && BANNED_LEGACY_PATHS.has(resolved)
          if (hitsDeadSubsystem || hitsLegacyAdapter) {
            const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1
            staleImports.push(`${rel}:${line} -> ${spec}`)
          }
        }
      }
    }

    const msg = [
      `负资产模块残留: ${presentDeadFiles.length} 个文件, ${staleImports.length} 处静态引用`,
      ...presentDeadFiles.map(f => `  [FILE] ${f}`),
      ...staleImports.map(r => `  [IMPORT] ${r}`),
    ].join('\n')

    expect({ presentDeadFiles, staleImports }, msg).toEqual({
      presentDeadFiles: [],
      staleImports: [],
    })
  })

  it(`核心入口与全部产品代码模块不得突破 ${MAX_CODE_MODULE_LINES} 行巨石红线`, () => {
    const monoliths = CODE_FILES.map(rel => ({
      rel,
      lines: countLines(GRAPH.rawText.get(rel)!),
    }))
      .filter(m => m.lines > MAX_CODE_MODULE_LINES)
      .sort((a, b) => b.lines - a.lines || a.rel.localeCompare(b.rel))

    const msg = [
      `突破 ${MAX_CODE_MODULE_LINES} 行巨石红线的代码模块共 ${monoliths.length} 个:`,
      ...monoliths.map(m => `  ${m.rel}: ${m.lines} 行 (+${m.lines - MAX_CODE_MODULE_LINES})`),
    ].join('\n')

    expect(monoliths, msg).toEqual([])
  })
})

describe('INV-12D · 纯核心模块宿主解耦防污染守卫', () => {
  it('运行时值依赖（import / export ... from / import() / require / require.resolve）仅允许出现在 HOST_ADAPTER_VALUE_ALLOWLIST 内', () => {
    const violations: HostDependency[] = []
    for (const rel of CODE_FILES) {
      if (HOST_ADAPTER_VALUE_ALLOWLIST.has(rel)) continue
      for (const dep of HOST_DEPS.get(rel) ?? []) {
        if (dep.kind === 'value') violations.push(dep)
      }
    }

    const msg = formatHostViolations(
      'INV-12D 非宿主值适配层文件违规引入 DSH / Cordis 运行时值依赖',
      violations,
      file => (HOST_TYPE_ONLY_ALLOWLIST.has(file) ? '(位于仅类型白名单，禁止升级为运行时值依赖)' : '(受保护纯核心模块)'),
    )

    expect(violations, msg).toEqual([])
  })

  it('纯核心模块（非宿主白名单）禁止新增任何 DSH / Cordis 仅类型（import type / export type / import() 类型查询 / declare module）直接引入', () => {
    const violations: HostDependency[] = []
    let protectedCoreCount = 0
    for (const rel of CODE_FILES) {
      if (HOST_ADAPTER_VALUE_ALLOWLIST.has(rel) || HOST_TYPE_ONLY_ALLOWLIST.has(rel)) continue
      protectedCoreCount += 1
      for (const dep of HOST_DEPS.get(rel) ?? []) {
        if (dep.kind === 'type') violations.push(dep)
      }
    }

    const msg = formatHostViolations(
      `INV-12D 受保护纯核心模块（共 ${protectedCoreCount} 个）违规引入 DSH / Cordis 仅类型依赖`,
      violations,
      () => '(受保护纯核心模块)',
    )

    expect(violations, msg).toEqual([])
  })

  it('宿主白名单必须最小、互斥且只缩不增（已解耦或降级为仅类型依赖的文件须及时收紧白名单）', () => {
    const codeFileSet = new Set(CODE_FILES)
    const overlap = [...HOST_ADAPTER_VALUE_ALLOWLIST].filter(rel => HOST_TYPE_ONLY_ALLOWLIST.has(rel)).sort()
    const missingFiles = [...HOST_ADAPTER_VALUE_ALLOWLIST, ...HOST_TYPE_ONLY_ALLOWLIST]
      .filter(rel => !codeFileSet.has(rel))
      .sort()

    const staleValueAllowlist: string[] = []
    for (const rel of [...HOST_ADAPTER_VALUE_ALLOWLIST].sort()) {
      if (!codeFileSet.has(rel)) continue
      const deps = HOST_DEPS.get(rel) ?? []
      const hasValue = deps.some(d => d.kind === 'value')
      const hasType = deps.some(d => d.kind === 'type')
      if (!hasValue) {
        staleValueAllowlist.push(
          hasType
            ? `${rel}（已无运行时值依赖，仅剩 type 依赖 -> 请降级移入 HOST_TYPE_ONLY_ALLOWLIST）`
            : `${rel}（已彻底脱离宿主依赖 -> 请从 HOST_ADAPTER_VALUE_ALLOWLIST 移除）`,
        )
      }
    }

    const staleTypeOnlyAllowlist: string[] = []
    for (const rel of [...HOST_TYPE_ONLY_ALLOWLIST].sort()) {
      if (!codeFileSet.has(rel)) continue
      const deps = HOST_DEPS.get(rel) ?? []
      if (deps.length === 0) {
        staleTypeOnlyAllowlist.push(`${rel}（已彻底脱离宿主依赖 -> 请从 HOST_TYPE_ONLY_ALLOWLIST 移除）`)
      }
    }

    const msg = [
      'INV-12D 宿主边界白名单存在冗余/过期项（白名单必须最小、互斥、只缩不增）:',
      ...overlap.map(f => `  [OVERLAP] ${f} 同时存在于值白名单与仅类型白名单`),
      ...missingFiles.map(f => `  [MISSING] ${f} 已不存在，请从白名单移除`),
      ...staleValueAllowlist.map(s => `  [SHRINK-VALUE] ${s}`),
      ...staleTypeOnlyAllowlist.map(s => `  [SHRINK-TYPE] ${s}`),
    ].join('\n')

    expect({ overlap, missingFiles, staleValueAllowlist, staleTypeOnlyAllowlist }, msg).toEqual({
      overlap: [],
      missingFiles: [],
      staleValueAllowlist: [],
      staleTypeOnlyAllowlist: [],
    })
  })
})
