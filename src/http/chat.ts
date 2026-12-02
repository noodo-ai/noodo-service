import type { FastifyInstance } from 'fastify'
import type { Provider } from '../ai/provider.js'
import type { Config } from '../config.js'
import { chatSchema, ServiceError } from '../contracts.js'
import { requireAllowedOrigin, type RequireSession } from './auth.js'
import { RateLimits } from './rate-limits.js'
import {
  validateOperations,
  type OperationBatch,
} from '../ai/resource-contract.js'

export function registerChat(
  app: FastifyInstance,
  config: Config,
  provider: Provider,
  requireSession: RequireSession,
): void {
  const requireOrigin = requireAllowedOrigin(config)
  const limits = new RateLimits()
  const active = new Set<AbortController>()

  app.addHook('preClose', async () => {
    for (const controller of active) controller.abort()
  })

  app.post(
    '/v1/chat',
    {
      onRequest: async (request) => {
        requireOrigin(request)
        const { username } = requireSession(request)
        const expected = request.headers['x-noodo-account']
        if (expected !== undefined && expected !== username) {
          throw new ServiceError(
            'accountChanged',
            'Sign in again to send messages from this account.',
            401,
          )
        }
      },
    },
    async (request, reply) => {
      const { messages, resourceContext } = chatSchema.parse(request.body)
      if (active.size >= 10) {
        throw new ServiceError(
          'chatBusy',
          'The service is busy. Try again later.',
          429,
        )
      }
      limits.take(`ip:${request.ip}`, 6)
      limits.take('global', config.ANTHROPIC_REQUESTS_PER_MINUTE)

      const controller = new AbortController()
      const { signal } = controller
      const response = reply.raw
      const abort = () => controller.abort()
      response.once('close', abort)
      active.add(controller)
      reply.hijack()

      function write(frame: string) {
        if (!response.destroyed && !response.writableEnded)
          response.write(frame)
      }
      function emit(event: string, data: object) {
        write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      }

      const heartbeat = setInterval(() => write(': heartbeat\n\n'), 15000)
      heartbeat.unref()
      try {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          'X-Accel-Buffering': 'no',
        })
        response.flushHeaders()
        if (response.destroyed) controller.abort()
        signal.throwIfAborted()
        let operations: OperationBatch | undefined
        const onText = (text: string) => emit('message.delta', { text })
        if (resourceContext) {
          await provider.generate(messages, signal, onText, {
            context: resourceContext,
            onOperations: (batch) => {
              const validated =
                !operations && validateOperations(batch, resourceContext)
              if (!validated)
                throw new ServiceError(
                  'invalidResourceOperation',
                  'The model proposed an invalid resource operation. Try again or reference the target directly.',
                  502,
                )
              operations = validated
            },
          })
        } else {
          await provider.generate(messages, signal, onText)
        }
        signal.throwIfAborted()
        if (operations) emit('resource.operations', operations)
        emit('message.completed', {})
      } catch (error) {
        if (!signal.aborted) {
          const failure =
            error instanceof ServiceError
              ? error
              : new ServiceError(
                  'modelUnavailable',
                  'The model could not respond. Try again later.',
                  502,
                )
          request.log.warn({ code: failure.code }, 'Chat failed')
          emit('message.failed', failure.toJSON())
        }
      } finally {
        clearInterval(heartbeat)
        response.off('close', abort)
        active.delete(controller)
        if (!response.destroyed) response.end()
      }
    },
  )
}
