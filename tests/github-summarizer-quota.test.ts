import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readRows, resetTables, seedRow } from './in-memory-postgrest'

const observed = vi.hoisted(() => {
  const modelReads: string[] = []
  const repoReads: string[] = []
  return {
    modelReads,
    repoReads,
    reset() {
      modelReads.length = 0
      repoReads.length = 0
    },
  }
})

vi.mock('../src/app/api/github-summarizer/chain', () => ({
  summarizeReadme: async (readmeContent: string) => {
    observed.modelReads.push(readmeContent)
    return { summary: 'summary', cool_facts: ['one', 'two'] }
  },
}))

vi.mock('../src/app/lib/githubUtils', () => ({
  getRepoInfo: async (githubUrl: string) => {
    observed.repoReads.push(githubUrl)
    return {
      readmeContent: `readme:${githubUrl}`,
      stars: 1,
      latestVersion: 'v0',
      websiteUrl: null,
      licenseType: null,
    }
  },
}))

vi.mock('@/app/lib/auth', () => ({
  getSessionUser: async () => ({ id: 'user-1' }),
}))

interface SummarizerPost {
  (req: Request): Promise<Response>
}

interface ApiKeyPost {
  (req: Request): Promise<Response>
}

let summarize: SummarizerPost
let createApiKey: ApiKeyPost

const REPO_URL = 'https://github.com/example/public-repo'

beforeAll(async () => {
  const summarizerRoute = await import('../src/app/api/github-summarizer/route.js')
  const apiKeyRoute = await import('../src/app/api/api-keys/route')
  summarize = summarizerRoute.POST
  createApiKey = apiKeyRoute.POST
})

beforeEach(() => {
  resetTables()
  observed.reset()
})

function summarizerRequest(apiKey: string | null, githubUrl = REPO_URL): Request {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (apiKey !== null) headers.set('x-api-key', apiKey)
  return new Request('http://localhost/api/github-summarizer', {
    method: 'POST',
    headers,
    body: JSON.stringify({ githubUrl }),
  })
}

function seedKey(overrides: Record<string, unknown> = {}): void {
  seedRow('api_keys', {
    id: 'key-1',
    value: 'quota-key',
    usage: 0,
    limit: 2,
    user_id: 'user-1',
    name: 'primary',
    ...overrides,
  })
}

async function statusesOf(responses: Response[]): Promise<number[]> {
  return responses.map((response) => response.status)
}

describe('GitHub summarizer API key quota', () => {
  it('counts sequential summaries up to the stored limit and then refuses before the model runs', async () => {
    seedKey({ limit: 2, usage: 0 })

    const first = await summarize(summarizerRequest('quota-key'))
    const second = await summarize(summarizerRequest('quota-key'))
    const third = await summarize(summarizerRequest('quota-key'))

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(third.status).toBe(429)
    expect(observed.modelReads).toEqual([`readme:${REPO_URL}`, `readme:${REPO_URL}`])
    expect(observed.repoReads).toEqual([REPO_URL, REPO_URL])
    expect(readRows('api_keys')[0]?.usage).toBe(2)
  })

  it('does not run the model when the key is missing, unknown, or already at its limit', async () => {
    seedKey({ limit: 2, usage: 2 })

    const missing = await summarize(summarizerRequest(null))
    const unknown = await summarize(summarizerRequest('unknown-key'))
    const exhausted = await summarize(summarizerRequest('quota-key'))

    expect(missing.status).toBe(400)
    expect(unknown.status).toBe(401)
    expect(exhausted.status).toBe(429)
    expect(await exhausted.json()).toEqual({ message: 'Rate limit exceeded' })
    expect(observed.modelReads).toEqual([])
    expect(observed.repoReads).toEqual([])
    expect(readRows('api_keys')[0]?.usage).toBe(2)
  })

  it('does not run the model when the stored limit is null', async () => {
    seedKey({ limit: null, usage: 0 })

    const response = await summarize(summarizerRequest('quota-key'))

    expect(response.status).toBe(429)
    expect(observed.modelReads).toEqual([])
    expect(observed.repoReads).toEqual([])
    expect(readRows('api_keys')[0]?.usage).toBe(0)
  })

  it('keeps overlapping summaries within the remaining quota and advances usage by each summary', async () => {
    seedKey({ id: 'key-1', value: 'quota-key', limit: 2, usage: 0 })
    seedRow('api_keys', {
      id: 'key-2',
      value: 'other-key',
      usage: 0,
      limit: 5,
      user_id: 'user-2',
      name: 'other',
    })

    const firstBurst = await Promise.all(
      Array.from({ length: 8 }, () => summarize(summarizerRequest('quota-key'))),
    )
    const firstStatuses = await statusesOf(firstBurst)
    const firstSuccesses = firstStatuses.filter((status) => status === 200).length

    expect(firstSuccesses).toBeLessThanOrEqual(2)
    expect(firstStatuses.filter((status) => status !== 200).every((status) => status === 429)).toBe(true)
    expect(observed.modelReads).toHaveLength(firstSuccesses)
    expect(observed.repoReads).toHaveLength(firstSuccesses)
    expect(observed.modelReads.every((readme) => readme === `readme:${REPO_URL}`)).toBe(true)
    expect(readRows('api_keys').find((row) => row.id === 'key-1')?.usage).toBe(firstSuccesses)
    expect(readRows('api_keys').find((row) => row.id === 'key-2')?.usage).toBe(0)

    const secondBurst = await Promise.all(
      Array.from({ length: 8 }, () => summarize(summarizerRequest('quota-key'))),
    )
    const secondStatuses = await statusesOf(secondBurst)

    expect(secondStatuses.every((status) => status === 429)).toBe(true)
    expect(observed.modelReads).toHaveLength(firstSuccesses)
    expect(observed.repoReads).toHaveLength(firstSuccesses)
    expect(readRows('api_keys').find((row) => row.id === 'key-1')?.usage).toBe(firstSuccesses)
    expect(readRows('api_keys').find((row) => row.id === 'key-2')?.usage).toBe(0)

    const other = await summarize(summarizerRequest('other-key', 'https://github.com/example/other-repo'))
    expect(other.status).toBe(200)
    expect(observed.modelReads.at(-1)).toBe('readme:https://github.com/example/other-repo')
    expect(readRows('api_keys').find((row) => row.id === 'key-2')?.usage).toBe(1)
    expect(readRows('api_keys').find((row) => row.id === 'key-1')?.usage).toBe(firstSuccesses)
  })

  it('stores the limit submitted when a signed-in user creates a key', async () => {
    const response = await createApiKey(new Request('http://localhost/api/api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'dashboard-key', limit: 4 }),
    }))

    expect(response.status).toBe(200)
    const created = await response.json()
    expect(created.limit).toBe(4)
    expect(created.usage).toBe(0)
    expect(created.user_id).toBe('user-1')
    expect(readRows('api_keys')).toEqual([
      expect.objectContaining({
        name: 'dashboard-key',
        limit: 4,
        usage: 0,
        user_id: 'user-1',
        value: created.value,
      }),
    ])
  })
})
