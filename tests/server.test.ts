import { afterEach, expect, it, vi } from 'vitest'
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
  const headers = { origin }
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

it('streams plain-text deltas and an explicit completion to anonymous callers, then enforces the global rate', async () => {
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
    headers: { origin },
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
    headers: { origin },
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
      headers: { origin, 'content-type': 'application/json' },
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
    headers: { origin },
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
    headers: { origin },
    payload: {
      ...payload,
      resourceContext: { version: 1, references: [], items: [] },
    },
  })
  expect(response.body).toContain('message.failed')
  expect(response.body).not.toContain('resource.operations')
})
