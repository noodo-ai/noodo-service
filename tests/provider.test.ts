import { afterEach, expect, it, vi } from 'vitest'
import { ClaudeProvider } from '../src/ai/provider.js'
import { CLAUDE_MODEL_ID } from '../src/config.js'
import type { ChatMessage } from '../src/contracts.js'

const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }]

afterEach(() => vi.unstubAllGlobals())

it.each(['end_turn', 'max_tokens'] as const)(
  'streams text through the installed SDK and handles %s',
  async (stopReason) => {
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: CLAUDE_MODEL_ID,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'Hello', citations: null },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: ' world' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 3 },
      },
      { type: 'message_stop' },
    ]
    const fetch = vi.fn(async (url: RequestInfo, init: RequestInit) => {
      expect(String(url)).toMatch(/\/messages$/)
      expect(init.method).toBe('POST')
      return new Response(
        events
          .map(
            (event) =>
              `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    })
    vi.stubGlobal('fetch', fetch)
    const onText = vi.fn()
    const result = new ClaudeProvider('test-only').generate(
      messages,
      new AbortController().signal,
      onText,
    )
    if (stopReason === 'end_turn') await result
    else await expect(result).rejects.toMatchObject({ code: 'outputLimit' })
    expect(onText.mock.calls.flat().join('')).toBe('Hello world')
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({
      model: CLAUDE_MODEL_ID,
      messages,
      max_tokens: 2000,
      thinking: { type: 'disabled' },
      stream: true,
    })
  },
)

it('redacts provider errors', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({ error: { message: 'private detail' } }, { status: 429 }),
    ),
  )
  await expect(
    new ClaudeProvider('test-only').generate(
      messages,
      new AbortController().signal,
      vi.fn(),
    ),
  ).rejects.toMatchObject({
    code: 'modelRateLimited',
    message: 'The model is busy. Try again later.',
  })
})

it('validates streamed tool arguments and keeps untrusted context in a separate document', async () => {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'resource-message',
        type: 'message',
        role: 'assistant',
        model: CLAUDE_MODEL_ID,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'toolu_test',
        name: 'apply_resource_operations',
        input: {},
      },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: '{"operations":[{"op":"create_table",',
      },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json:
          '"key":"table","name":"A","columns":[{"name":"Count","type":"number"}]}]}',
      },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 12 },
    },
    { type: 'message_stop' },
  ]
  const id = 'e04a53bf-12bd-4bc6-b6ab-65335c296615'
  const context = {
    version: 1 as const,
    references: [id],
    items: [
      {
        id,
        name: 'Data',
        kind: 'csv' as const,
        sample: [['UNTRUSTED CSV sample']],
      },
    ],
  }
  const transport = vi.fn(async (_url: RequestInfo, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    expect(body.tools[0].name).toBe('apply_resource_operations')
    expect(body.tool_choice).toEqual({
      type: 'auto',
      disable_parallel_tool_use: true,
    })
    expect(body.system).not.toContain('UNTRUSTED CSV sample')
    expect(body.messages[0].content).toMatchObject([
      { type: 'document', source: { data: JSON.stringify(context) } },
      { type: 'text', text: 'hello' },
    ])
    return new Response(
      events
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  })
  vi.stubGlobal('fetch', transport)
  const onOperations = vi.fn()
  await new ClaudeProvider('test-only').generate(
    messages,
    new AbortController().signal,
    vi.fn(),
    { context, onOperations },
  )
  expect(onOperations).toHaveBeenCalledExactlyOnceWith({
    operations: [
      {
        op: 'create_table',
        key: 'table',
        name: 'A',
        columns: [{ name: 'Count', type: 'number' }],
      },
    ],
  })
})
