import Fastify, { LogController } from 'fastify'
import { ZodError } from 'zod'
import { ClaudeProvider, type Provider } from './ai/provider.js'
import type { Config } from './config.js'
import { ServiceError } from './contracts.js'
import { registerChat } from './http/chat.js'

export function createServer(
  config: Config,
  {
    provider,
    logger = true,
  }: {
    provider?: Provider
    logger?: boolean
  } = {},
) {
  const app = Fastify({
    logger,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 260000,
    trustProxy: false,
  })

  app.setErrorHandler((error, request, reply) => {
    const status =
      error instanceof Error && 'statusCode' in error
        ? error.statusCode
        : undefined
    const failure =
      error instanceof ServiceError
        ? error
        : error instanceof ZodError
          ? new ServiceError(
              'invalidChat',
              'Send alternating user and assistant messages ending with a user message, within the chat limits.',
              400,
            )
          : status === 413
            ? new ServiceError(
                'payloadTooLarge',
                'The chat request is too large.',
                413,
              )
            : status === 415
              ? new ServiceError(
                  'unsupportedMediaType',
                  'Send the chat request as JSON.',
                  415,
                )
              : status === 400
                ? new ServiceError(
                    'invalidRequest',
                    'The chat request could not be read.',
                    400,
                  )
                : new ServiceError(
                    'internalError',
                    'The service could not process the request.',
                    500,
                  )
    if (failure.status === 429) reply.header('Retry-After', '60')
    request.log.warn({ code: failure.code }, 'Request rejected')
    reply.code(failure.status).send({ error: failure.toJSON() })
  })

  app.get('/health', async () => ({ status: 'ok' }))
  registerChat(
    app,
    config,
    provider ?? new ClaudeProvider(config.ANTHROPIC_API_KEY),
  )
  return app
}
