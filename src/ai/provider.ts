import Anthropic from '@anthropic-ai/sdk'
import { CLAUDE_MODEL_ID } from '../config.js'
import { ServiceError, type ChatMessage } from '../contracts.js'
import {
  validateOperations,
  type OperationBatch,
  type ResourceContext,
} from './resource-contract.js'
import { resourceInstructions, resourceTool } from './resource-tool.js'

interface ResourceTools {
  context: ResourceContext
  onOperations: (batch: OperationBatch) => void
}

export interface Provider {
  generate(
    messages: ChatMessage[],
    signal: AbortSignal,
    onText: (text: string) => void,
    resources?: ResourceTools,
  ): Promise<void>
}

// The stream lifetime follows the caller. The HTTP route handles disconnects
// and shutdown, and bounds cost through request and output limits.
class CancellableAnthropic extends Anthropic {
  override fetchWithTimeout(
    url: RequestInfo,
    init: RequestInit | undefined,
    _ms: number,
    controller: AbortController,
  ): Promise<Response> {
    const signal = init?.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal
    return fetch(url, { ...init, method: init?.method?.toUpperCase(), signal })
  }
}

export class ClaudeProvider implements Provider {
  private sdk: Anthropic

  constructor(apiKey: string) {
    this.sdk = new CancellableAnthropic({ apiKey, maxRetries: 0 })
  }

  async generate(
    messages: ChatMessage[],
    signal: AbortSignal,
    onText: (text: string) => void,
    resources?: ResourceTools,
  ) {
    signal.throwIfAborted()
    const current = messages.at(-1)
    const providerMessages: Anthropic.MessageParam[] =
      resources && current
        ? [
            ...messages.slice(0, -1),
            {
              role: 'user',
              content: [
                {
                  type: 'document',
                  title: 'Resource catalog',
                  source: {
                    type: 'text',
                    media_type: 'text/plain',
                    data: JSON.stringify(resources.context),
                  },
                },
                { type: 'text', text: current.content },
              ],
            },
          ]
        : messages
    const stream = this.sdk.messages.stream(
      {
        model: CLAUDE_MODEL_ID,
        messages: providerMessages,
        max_tokens: resources ? 4000 : 2000,
        ...(resources
          ? {
              system: resourceInstructions,
              tools: [resourceTool],
              tool_choice: { type: 'auto', disable_parallel_tool_use: true },
            }
          : {}),
        thinking: { type: 'disabled' },
      },
      { signal },
    )

    try {
      let receivedText = false
      for await (const event of stream) {
        signal.throwIfAborted()
        const text =
          event.type === 'content_block_start' &&
          event.content_block.type === 'text'
            ? event.content_block.text
            : event.type === 'content_block_delta' &&
                event.delta.type === 'text_delta'
              ? event.delta.text
              : ''
        if (text) {
          receivedText ||= text.trim().length > 0
          onText(text)
        }
      }
      const { stop_reason, content } = await stream.finalMessage()
      if (stop_reason === 'max_tokens') {
        throw new ServiceError(
          'outputLimit',
          'The response reached its length limit.',
          502,
        )
      }
      if (stop_reason === 'tool_use' && resources) {
        const calls = content.filter((block) => block.type === 'tool_use')
        const [call] = calls
        const batch =
          calls.length === 1 && call?.name === resourceTool.name
            ? validateOperations(call.input, resources.context)
            : undefined
        if (!batch)
          throw new ServiceError(
            'invalidResourceOperation',
            'The model proposed an invalid resource operation. Try again or reference the target directly.',
            502,
          )
        resources.onOperations(batch)
        return
      }
      if (stop_reason !== 'end_turn' || !receivedText) {
        throw new ServiceError(
          'modelIncomplete',
          'The model did not return a complete response.',
          502,
        )
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ServiceError) throw error
      if (error instanceof Anthropic.APIError && error.status === 429) {
        throw new ServiceError(
          'modelRateLimited',
          'The model is busy. Try again later.',
          502,
        )
      }
      throw new ServiceError(
        'modelUnavailable',
        'The model could not respond. Try again later.',
        502,
      )
    } finally {
      if (!stream.ended) stream.abort()
    }
  }
}
