import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { AccountDataStore } from '../src/account-data/store.js'
import { createServer } from '../src/server.js'
import { loadConfig } from '../src/config.js'
import { ServiceError } from '../src/contracts.js'
import type { Provider } from '../src/ai/provider.js'

const origin = 'http://localhost:5173'
const config = loadConfig({
  NODE_ENV: 'test',
  ALLOWED_ORIGINS: origin,
  ANTHROPIC_API_KEY: 'test-only',
})

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

function setup(provider?: Provider, overrides = {}) {
  const server = createServer(
    { ...config, ...overrides },
    { provider, logger: false },
  )
  servers.push(server)
  return server
}

const credentials = { username: 'Test_User', password: 'x' }

async function signedInHeaders(server: ReturnType<typeof createServer>) {
  const response = await server.inject({
    method: 'POST',
    url: '/v1/auth/register',
    headers: { origin },
    payload: credentials,
  })
  expect(response.statusCode).toBe(201)
  return {
    origin,
    cookie: response.cookies
      .map(({ name, value }) => `${name}=${value}`)
      .join('; '),
  }
}

const payload = {
  messages: [
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello' },
    { role: 'user', content: 'Follow-up' },
  ],
}

it('serves health and a single stateless chat endpoint', async () => {
  const server = setup()
  expect((await server.inject('/health')).json()).toEqual({ status: 'ok' })
  expect((await server.inject('/v1/conversations')).statusCode).toBe(404)
})

it('rejects disallowed origins and malformed, oversized, or non-alternating input before generation', async () => {
  const generate = vi.fn()
  const server = setup({ generate })
  const request = { method: 'POST' as const, url: '/v1/chat', payload }
  expect((await server.inject(request)).statusCode).toBe(403)
  const headers = await signedInHeaders(server)
  for (const invalid of [
    { messages: [] },
    { messages: [{ role: 'assistant', content: 'First' }] },
    { messages: [{ role: 'user', content: 'a'.repeat(24001) }] },
    { messages: [{ role: 'user', content: '   ' }] },
    { messages: payload.messages, model: 'custom' },
  ]) {
    const response = await server.inject({
      ...request,
      headers,
      payload: invalid,
    })
    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('invalidChat')
  }
  expect(generate).not.toHaveBeenCalled()
})

it('streams plain-text deltas and an explicit completion to signed-in callers, then enforces the global rate', async () => {
  const generate = vi.fn<Provider['generate']>(
    async (_messages, _signal, onText) => {
      onText('Hi ')
      onText('there')
    },
  )
  const server = setup({ generate }, { ANTHROPIC_REQUESTS_PER_MINUTE: 1 })
  const request = {
    method: 'POST' as const,
    url: '/v1/chat',
    headers: await signedInHeaders(server),
    payload,
  }
  const response = await server.inject(request)
  expect(response.statusCode).toBe(200)
  expect(response.headers['content-type']).toContain('text/event-stream')
  expect(response.body).toBe(
    'event: message.delta\ndata: {"text":"Hi "}\n\nevent: message.delta\ndata: {"text":"there"}\n\nevent: message.completed\ndata: {}\n\n',
  )
  expect(generate.mock.calls[0]![0]).toEqual(payload.messages)
  const limited = await server.inject({
    ...request,
    remoteAddress: '192.0.2.10',
  })
  expect(limited.statusCode).toBe(429)
  expect(limited.headers['retry-after']).toBe('60')
  expect(generate).toHaveBeenCalledOnce()
})

it('streams a terminal failure after partial text', async () => {
  const server = setup({
    async generate(_messages, _signal, onText) {
      onText('Partial')
      throw new ServiceError('outputLimit', 'Length limit.', 502)
    },
  })
  const response = await server.inject({
    method: 'POST',
    url: '/v1/chat',
    headers: await signedInHeaders(server),
    payload,
  })
  expect(response.body).toContain(
    'event: message.delta\ndata: {"text":"Partial"}\n\n',
  )
  expect(response.body).toContain(
    'event: message.failed\ndata: {"code":"outputLimit","message":"Length limit."}\n\n',
  )
  expect(response.body).not.toContain('message.completed')
})

it('cancels upstream generation when the client disconnects', async () => {
  let confirmAbort!: () => void
  const aborted = new Promise<void>((resolve) => {
    confirmAbort = resolve
  })
  const server = setup({
    async generate(_messages, signal, onText) {
      onText('Started')
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            confirmAbort()
            reject(signal.reason)
          },
          { once: true },
        )
      })
    },
  })
  const address = await server.listen({ host: '127.0.0.1', port: 0 })
  const controller = new AbortController()
  try {
    const response = await fetch(`${address}/v1/chat`, {
      method: 'POST',
      headers: {
        ...(await signedInHeaders(server)),
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const reader = response.body!.getReader()
    const result = await reader.read()
    reader.releaseLock()
    expect(new TextDecoder().decode(result.value)).toContain('Started')
  } finally {
    controller.abort()
  }
  await aborted
})

it('emits an operation-only frame before completion and validates resource references for opted-in callers', async () => {
  const id = 'e04a53bf-12bd-4bc6-b6ab-65335c296615'
  const operations = [
    {
      op: 'create_chart' as const,
      key: 'chart',
      name: 'Total',
      source: id,
      query: {
        type: 'metric' as const,
        metric: { name: 'Rows', aggregate: 'count_rows' as const },
      },
    },
  ]
  const server = setup({
    async generate(_messages, _signal, _onText, resource) {
      resource?.onOperations({ operations })
    },
  })
  const request = {
    method: 'POST' as const,
    url: '/v1/chat',
    headers: await signedInHeaders(server),
  }
  const resourceContext = {
    version: 1,
    references: [id],
    items: [{ id, name: 'Source', kind: 'csv' }],
  }
  const valid = await server.inject({
    ...request,
    payload: { ...payload, resourceContext },
  })
  expect(valid.body).toBe(
    `event: resource.operations\ndata: ${JSON.stringify({ operations })}\n\nevent: message.completed\ndata: {}\n\n`,
  )
  const invalid = await server.inject({
    ...request,
    payload: {
      ...payload,
      resourceContext: { version: 1, references: [], items: [] },
    },
  })
  expect(invalid.body).toContain('invalidResourceOperation')
  expect(invalid.body).not.toContain('event: resource.operations')
  expect(invalid.body).not.toContain('event: message.completed')
  const dangling = await server.inject({
    ...request,
    payload: { ...payload, resourceContext: { ...resourceContext, items: [] } },
  })
  expect(dangling.statusCode).toBe(400)
})

it('does not send an operation proposed during a provider failure', async () => {
  const server = setup({
    async generate(_messages, _signal, onText, resource) {
      onText('Preparing a table')
      resource?.onOperations({
        operations: [
          {
            op: 'create_table',
            key: 't',
            name: 'Table',
            columns: [{ name: 'Name', type: 'text' }],
          },
        ],
      })
      throw new ServiceError('modelIncomplete', 'Incomplete.', 502)
    },
  })
  const response = await server.inject({
    method: 'POST',
    url: '/v1/chat',
    headers: await signedInHeaders(server),
    payload: {
      ...payload,
      resourceContext: { version: 1, references: [], items: [] },
    },
  })
  expect(response.body).toContain('message.failed')
  expect(response.body).not.toContain('resource.operations')
})

it('requires a session for chat, restores the username, and revokes the session on logout', async () => {
  const generate = vi.fn()
  const server = setup({ generate })
  const request = { method: 'POST' as const, url: '/v1/chat', payload }
  expect(
    (await server.inject({ ...request, headers: { origin } })).statusCode,
  ).toBe(401)

  const headers = await signedInHeaders(server)
  const session = () => server.inject({ url: '/v1/auth/session', headers })
  expect((await session()).json()).toEqual({ user: { username: 'Test_User' } })
  const staleLogout = await server.inject({
    method: 'POST',
    url: '/v1/auth/logout',
    headers: { ...headers, 'x-noodo-account': 'OtherUser' },
  })
  expect(staleLogout.statusCode).toBe(409)
  expect(staleLogout.json().error.code).toBe('accountChanged')
  expect(staleLogout.headers['set-cookie']).toBeUndefined()
  expect((await session()).json()).toEqual({ user: { username: 'Test_User' } })

  const logout = await server.inject({
    method: 'POST',
    url: '/v1/auth/logout',
    headers: { ...headers, 'x-noodo-account': credentials.username },
  })
  expect(logout.statusCode).toBe(204)
  expect(logout.headers['set-cookie']).toContain('Max-Age=0')
  expect((await session()).json()).toEqual({ user: null })
  expect((await server.inject({ ...request, headers })).statusCode).toBe(401)
  expect(generate).not.toHaveBeenCalled()
})

it('rejects cross-origin auth and wrong passwords, and issues an HttpOnly cookie on login', async () => {
  const server = setup()
  const request = {
    method: 'POST' as const,
    url: '/v1/auth/login',
    headers: { origin },
    payload: credentials,
  }
  expect(
    (
      await server.inject({
        ...request,
        headers: { origin: 'https://elsewhere.test' },
      })
    ).statusCode,
  ).toBe(403)
  await signedInHeaders(server)
  expect(
    (
      await server.inject({
        ...request,
        payload: { ...credentials, password: 'wrong password' },
      })
    ).statusCode,
  ).toBe(401)
  const login = await server.inject({
    ...request,
    payload: { ...credentials, username: 'test_user' },
  })
  expect(login.statusCode).toBe(200)
  expect(login.json()).toEqual({ user: { username: 'Test_User' } })
  expect(login.headers['set-cookie']).toMatch(/HttpOnly; SameSite=Lax/)
})

it('isolates sent chat data and resources and rejects draft fields and stale writes', async () => {
  const server = setup()
  const dataPath = '/v1/account/data'
  const headers = {
    ...(await signedInHeaders(server)),
    'x-noodo-account': credentials.username,
  }
  const other = await server.inject({
    method: 'POST',
    url: '/v1/auth/register',
    headers: { origin },
    payload: { ...credentials, username: 'OtherUser' },
  })
  expect(other.statusCode).toBe(201)
  const otherHeaders = {
    origin,
    cookie: other.cookies
      .map(({ name, value }) => `${name}=${value}`)
      .join('; '),
    'x-noodo-account': 'OtherUser',
  }
  const resourceId = 'e04a53bf-12bd-4bc6-b6ab-65335c296615'
  const turnId = '33b47a5c-27a9-44a5-93d8-95a718138874'
  const chatId = '8caadf3c-9499-4f42-8c53-d5632d7f7bd2'
  const items = {
    [resourceId]: {
      id: resourceId,
      name: 'Costs',
      updatedAt: 10,
      kind: 'table',
      mode: 'manual',
      columns: [{ name: 'Cost', type: 'number' }],
      rows: [[1]],
      calculations: [],
    },
  }
  const board = { items, inputs: [resourceId], history: {} }
  const data = {
    version: 1,
    chats: [
      {
        id: chatId,
        title: 'First chat',
        board,
        turns: [
          {
            id: turnId,
            prompt: 'First chat',
            answer: 'Reply',
            status: 'complete',
            startedAt: 1,
            completedAt: 2,
            proposal: {
              current: true,
              result: {
                board,
                impacts: ['Costs: Replace 1 rows with 0 rows.'],
                created: [],
                changes: [{ id: resourceId, description: 'Updated Costs.' }],
              },
            },
          },
        ],
      },
    ],
    saved: [{ root: resourceId, items, savedAt: 10 }],
  }
  const write = (revision: number, value = data, requestHeaders = headers) =>
    server.inject({
      method: 'PUT',
      url: dataPath,
      headers: requestHeaders,
      payload: { revision, data: value },
    })
  expect((await server.inject(dataPath)).statusCode).toBe(401)
  expect((await server.inject({ url: dataPath, headers })).json()).toEqual({
    revision: 0,
    data: null,
  })
  expect(
    (await write(0, data, { ...headers, origin: 'https://example.com' }))
      .statusCode,
  ).toBe(403)
  expect(
    (
      await write(0, data, {
        ...otherHeaders,
        'x-noodo-account': credentials.username,
      })
    ).statusCode,
  ).toBe(401)
  const oldDraft = {
    input: 'Unsent',
    board,
    references: [resourceId],
    pendingFiles: [],
  }
  const legacy = { ...data, draft: oldDraft }
  expect((await write(0, legacy)).statusCode).toBe(400)
  expect(
    (await write(0, { ...data, chats: [{ ...data.chats[0], ...oldDraft }] }))
      .statusCode,
  ).toBe(400)
  expect((await write(0)).json()).toEqual({ revision: 1 })
  expect((await write(0)).json()).toEqual({ revision: 1 })
  expect((await write(0, { ...data, chats: [] })).statusCode).toBe(409)
  expect((await server.inject({ url: dataPath, headers })).json()).toEqual({
    revision: 1,
    data,
  })
  expect(
    (await server.inject({ url: dataPath, headers: otherHeaders })).json(),
  ).toEqual({ revision: 0, data: null })
  expect((await write(1, { ...data, chats: [] })).json()).toEqual({
    revision: 2,
  })
  expect(
    (await server.inject({ url: dataPath, headers })).json().data.chats,
  ).toEqual([])
})

it('returns existing legacy drafts until a current account document replaces them', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(
      'CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1);',
    )
    const store = new AccountDataStore(db)
    const data = { version: 1 as const, chats: [], saved: [] }
    const legacy = {
      ...data,
      draft: {
        input: 'Unsent',
        board: { items: {}, inputs: [], history: {} },
        references: [],
        pendingFiles: [],
      },
    }
    db.prepare('INSERT INTO account_data VALUES (?, ?, ?)').run(
      1,
      3,
      JSON.stringify(legacy),
    )
    expect(store.get(1)).toEqual({ revision: 3, data: legacy })
    expect(store.put(1, 3, data)).toBe(4)
    expect(store.get(1)).toEqual({ revision: 4, data })
  } finally {
    db.close()
  }
})
