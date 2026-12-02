import Fastify, { LogController } from 'fastify'
import { ZodError } from 'zod'
import { ClaudeProvider, type Provider } from './ai/provider.js'
import type { Config } from './config.js'
import { ServiceError } from './contracts.js'
import { AccountDataStore } from './account-data/store.js'
import { openDatabase } from './storage/database.js'
import { Accounts } from './auth/accounts.js'
import { registerAccountData } from './http/account-data.js'
import { registerAuth } from './http/auth.js'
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
  const db = openDatabase(
    config.ACCOUNTS_DB_PATH ??
      (config.NODE_ENV === 'test' ? ':memory:' : 'data/accounts.sqlite'),
  )
  app.addHook('onClose', async () => db.close())
  const requireSession = registerAuth(app, config, new Accounts(db))
  registerAccountData(app, config, new AccountDataStore(db), requireSession)
  registerChat(
    app,
    config,
    provider ?? new ClaudeProvider(config.ANTHROPIC_API_KEY),
    requireSession,
  )
  return app
}
