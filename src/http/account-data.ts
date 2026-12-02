import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { AccountDataStore } from '../account-data/store.js'
import { accountDataWrite } from '../account-data/schema.js'
import type { Config } from '../config.js'
import { ServiceError } from '../contracts.js'
import { requireAllowedOrigin, type RequireSession } from './auth.js'

const path = '/v1/account/data'
export const ACCOUNT_DATA_LIMIT = 32 * 1024 * 1024

export function registerAccountData(
  app: FastifyInstance,
  config: Config,
  store: AccountDataStore,
  requireSession: RequireSession,
) {
  const requireOrigin = requireAllowedOrigin(config)
  const owner = (request: FastifyRequest) => {
    const user = requireSession(request)
    if (request.headers['x-noodo-account'] !== user.username) {
      throw new ServiceError(
        'accountChanged',
        'Sign in again to sync this account.',
        401,
      )
    }
    return user.id
  }
  app.get(path, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return store.get(owner(request))
  })

  app.put<{ Body: unknown }>(
    path,
    {
      bodyLimit: ACCOUNT_DATA_LIMIT,
      onRequest: async (request, reply) => {
        reply.header('Cache-Control', 'no-store')
        requireOrigin(request)
        owner(request)
      },
      errorHandler: (error, _request, reply) => {
        if (error.statusCode === 413) {
          return reply
            .code(413)
            .send({
              error: {
                code: 'accountDataTooLarge',
                message: 'Account data exceeds the 32 MB storage limit.',
              },
            })
        }
        throw error
      },
    },
    async (request, reply) => {
      const id = owner(request)
      const parsed = accountDataWrite.safeParse(request.body)
      if (!parsed.success) {
        throw new ServiceError(
          'invalidAccountData',
          'The account data could not be saved.',
          400,
        )
      }
      const revision = store.put(id, parsed.data.revision, parsed.data.data)
      if (revision === undefined) {
        throw new ServiceError(
          'accountDataConflict',
          'Account data changed in another tab or device.',
          409,
        )
      }
      return reply.send({ revision })
    },
  )
}
