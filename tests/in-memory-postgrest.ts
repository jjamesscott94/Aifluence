/**
 * In-memory stand-in for the PostgREST endpoint that @supabase/postgrest-js 1.16.1
 * calls. Statement behavior follows PostgREST v12.2.3:
 * - PATCH JSON is parsed as a row and assigned with SET col = pgrst_body.col
 *   (literal values, not SQL expressions).
 * - Filters in the query string (eq, lt, ...) are the WHERE clause of that same
 *   statement, ANDed together.
 * Statements that are in flight together run one after another, each seeing the
 * previous statement's writes, the same way row locks serialize UPDATEs. The
 * assigned value still comes from that request's JSON body.
 */

export interface Row {
  [column: string]: unknown
}

const RESERVED_PARAMS = new Set([
  'select',
  'columns',
  'on_conflict',
  'order',
  'limit',
  'offset',
])

const tables = new Map<string, Row[]>()

interface QueuedStatement {
  input: RequestInfo | URL
  init: RequestInit | undefined
  resolve: (response: Response) => void
  reject: (error: unknown) => void
}

let queue: QueuedStatement[] = []
let flushScheduled = false

export function resetTables(): void {
  tables.clear()
}

export function seedRow(table: string, row: Row): void {
  const rows = tables.get(table) ?? []
  rows.push({ ...row })
  tables.set(table, rows)
}

export function readRows(table: string): Row[] {
  return (tables.get(table) ?? []).map((row) => ({ ...row }))
}

function tableRows(table: string): Row[] {
  const rows = tables.get(table)
  if (rows) return rows
  const created: Row[] = []
  tables.set(table, created)
  return created
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name)
  }
  const record = headers as Record<string, string>
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
  return key ? record[key] : null
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input)
  if (input instanceof URL) return input
  return new URL(input.url)
}

function parseFilters(url: URL): Array<{ column: string; op: string; value: string }> {
  const filters: Array<{ column: string; op: string; value: string }> = []
  url.searchParams.forEach((value, column) => {
    if (RESERVED_PARAMS.has(column)) return
    const separator = value.indexOf('.')
    if (separator <= 0) {
      throw new Error(`unsupported PostgREST filter ${column}=${value}`)
    }
    filters.push({
      column,
      op: value.slice(0, separator),
      value: value.slice(separator + 1),
    })
  })
  return filters
}

function comparisonValue(stored: unknown, raw: string): unknown {
  if (typeof stored === 'number') return Number(raw)
  return raw
}

function rowMatches(row: Row, filters: Array<{ column: string; op: string; value: string }>): boolean {
  return filters.every((filter) => {
    const stored = row[filter.column] ?? null
    if (filter.op === 'is') {
      if (filter.value === 'null') return stored === null
      if (filter.value === 'true') return stored === true
      if (filter.value === 'false') return stored === false
      throw new Error(`unsupported is value ${filter.value}`)
    }
    if (stored === null) return false
    const right = comparisonValue(stored, filter.value)
    if (typeof stored === 'number' && Number.isNaN(right as number)) return false
    switch (filter.op) {
      case 'eq':
        return stored === right
      case 'neq':
        return stored !== right
      case 'gt':
        return (stored as number | string) > (right as number | string)
      case 'gte':
        return (stored as number | string) >= (right as number | string)
      case 'lt':
        return (stored as number | string) < (right as number | string)
      case 'lte':
        return (stored as number | string) <= (right as number | string)
      default:
        throw new Error(`unsupported PostgREST operator ${filter.op}`)
    }
  })
}

function selectedColumns(url: URL): string[] | null {
  const select = url.searchParams.get('select')
  if (!select || select === '*') return null
  return select.split(',').map((column) => column.trim()).filter(Boolean)
}

function project(row: Row, columns: string[] | null): Row {
  if (!columns) return { ...row }
  const projected: Row = {}
  for (const column of columns) projected[column] = row[column] ?? null
  return projected
}

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

function emptyResponse(status: number): Response {
  return new Response(null, { status })
}

function wantsObject(init: RequestInit | undefined): boolean {
  const accept = headerValue(init?.headers, 'accept') ?? ''
  return accept.includes('application/vnd.pgrst.object+json')
}

function wantsRepresentation(init: RequestInit | undefined): boolean {
  const prefer = headerValue(init?.headers, 'prefer') ?? ''
  return prefer.includes('return=representation')
}

function zeroRowObjectError(): Response {
  return jsonResponse(406, {
    code: 'PGRST116',
    details: 'The result contains 0 rows',
    hint: null,
    message: 'JSON object requested, multiple (or no) rows returned',
  })
}

function represent(rows: Row[], init: RequestInit | undefined): Response {
  if (!wantsRepresentation(init)) return emptyResponse(204)
  if (wantsObject(init)) {
    if (rows.length !== 1) return zeroRowObjectError()
    return jsonResponse(200, rows[0])
  }
  return jsonResponse(200, rows)
}

async function readBody(init: RequestInit | undefined): Promise<unknown> {
  if (init?.body == null || init.body === '') return null
  if (typeof init.body === 'string') return JSON.parse(init.body)
  if (init.body instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(init.body))
  throw new Error('unsupported PostgREST request body')
}

function execute(input: RequestInfo | URL, init: RequestInit | undefined): Response {
  const url = requestUrl(input)
  const pathname = url.pathname.replace(/\/$/, '')
  const method = (init?.method ?? 'GET').toUpperCase()

  if (pathname.startsWith('/auth/')) {
    return jsonResponse(200, { data: { session: null }, error: null })
  }

  const relation = pathname.split('/').filter(Boolean).pop()
  if (!relation || relation === 'v1') {
    return jsonResponse(404, { message: `unknown relation ${pathname}` })
  }

  const filters = parseFilters(url)
  const rows = tableRows(relation)

  if (method === 'GET' || method === 'HEAD') {
    const matched = rows.filter((row) => rowMatches(row, filters)).map((row) => project(row, selectedColumns(url)))
    if (method === 'HEAD') return emptyResponse(200)
    if (wantsObject(init)) {
      if (matched.length !== 1) return zeroRowObjectError()
      return jsonResponse(200, matched[0])
    }
    return jsonResponse(200, matched)
  }

  if (method === 'DELETE') {
    const remaining = rows.filter((row) => !rowMatches(row, filters))
    const deleted = rows.filter((row) => rowMatches(row, filters)).map((row) => project(row, selectedColumns(url)))
    rows.splice(0, rows.length, ...remaining)
    return represent(deleted, init)
  }

  return jsonResponse(405, { message: `unsupported method ${method}` })
}

function applyUpdate(rows: Row[], filters: Array<{ column: string; op: string; value: string }>, body: Row, init: RequestInit | undefined, url: URL): Response {
  const updated: Row[] = []
  for (const row of rows) {
    if (!rowMatches(row, filters)) continue
    Object.assign(row, body)
    updated.push(project(row, selectedColumns(url)))
  }
  return represent(updated, init)
}

function applyInsert(rows: Row[], body: unknown, init: RequestInit | undefined, url: URL): Response {
  const incoming = Array.isArray(body) ? body : [body]
  const inserted: Row[] = []
  for (const item of incoming) {
    if (!item || typeof item !== 'object') {
      return jsonResponse(400, { message: 'invalid insert body' })
    }
    const row: Row = { id: crypto.randomUUID(), ...(item as Row) }
    rows.push(row)
    inserted.push(project(row, selectedColumns(url)))
  }
  return represent(inserted, init)
}

async function runStatement(statement: QueuedStatement): Promise<void> {
  const url = requestUrl(statement.input)
  const method = (statement.init?.method ?? 'GET').toUpperCase()
  const pathname = url.pathname.replace(/\/$/, '')
  if (pathname.startsWith('/auth/') || method === 'GET' || method === 'HEAD' || method === 'DELETE') {
    statement.resolve(execute(statement.input, statement.init))
    return
  }
  const body = await readBody(statement.init)
  const relation = pathname.split('/').filter(Boolean).pop()
  if (!relation) {
    statement.resolve(jsonResponse(404, { message: `unknown relation ${pathname}` }))
    return
  }
  const rows = tableRows(relation)
  if (method === 'PATCH') {
    const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Row) : {}
    statement.resolve(applyUpdate(rows, parseFilters(url), record, statement.init, url))
    return
  }
  if (method === 'POST') {
    statement.resolve(applyInsert(rows, body, statement.init, url))
    return
  }
  statement.resolve(execute(statement.input, statement.init))
}

function flushQueue(): void {
  const statements = queue
  queue = []
  flushScheduled = false
  void (async () => {
    for (const statement of statements) {
      try {
        await runStatement(statement)
      } catch (error) {
        statement.reject(error)
      }
    }
  })()
}

export function installInMemoryPostgrest(): void {
  const targetHost = 'in-memory-postgrest.local'
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input)
    if (url.hostname !== targetHost) {
      throw new Error(`unexpected network request to ${url.href}`)
    }
    return new Promise<Response>((resolve, reject) => {
      queue.push({ input, init, resolve, reject })
      if (!flushScheduled) {
        flushScheduled = true
        setImmediate(() => {
          setImmediate(flushQueue)
        })
      }
    })
  }) as typeof fetch
}
