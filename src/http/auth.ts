import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Accounts } from '../auth/accounts.js'
import type { Config } from '../config.js'
import { ServiceError } from '../contracts.js'
import { RateLimits } from './rate-limits.js'

const credentials = z.strictObject({
  username: z
    .string()
    .trim()
    .regex(/^[a-z0-9_-]{3,32}$/i),
  password: z.string().min(1).max(128),
})

export function requireAllowedOrigin(config: Config) {
  const origins = new Set(
    config.ALLOWED_ORIGINS.split(',').map((origin) => origin.trim()),
  )
  return (request: FastifyRequest) => {
    if (!origins.has(request.headers.origin ?? '')) {
      throw new ServiceError(
        'originForbidden',
        'A permitted Origin header is required.',
        403,
      )
    }
  }
}

export type RequireSession = (request: FastifyRequest) => {
  id: number
  username: string
}

export function registerAuth(
  app: FastifyInstance,
  config: Config,
  accounts: Accounts,
): RequireSession {
  const secure = config.NODE_ENV === 'production'
  const cookieName = secure ? '__Host-noodo_session' : 'noodo_session'
  const cookie = (token: string, maxAge: number) =>
    `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
  const readToken = (request: FastifyRequest) =>
    request.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))
      ?.match(/=([A-Za-z0-9_-]{43})$/)?.[1]
  const requireOrigin = requireAllowedOrigin(config)
  const limits = new RateLimits()
  const mutations = {
    onRequest: async (request: FastifyRequest) => requireOrigin(request),
    bodyLimit: 4096,
  }

  app.get('/v1/auth/session', async (request, reply) => {
    const user = accounts.current(readToken(request))
    return reply
      .header('Cache-Control', 'no-store')
      .send({ user: user ? { username: user.username } : null })
  })

  for (const mode of ['register', 'login'] as const) {
    app.post(`/v1/auth/${mode}`, mutations, async (request, reply) => {
      limits.take(`ip:${request.ip}`, 8)
      limits.take('global', 40)
      const parsed = credentials.safeParse(request.body)
      if (!parsed.success) {
        throw new ServiceError(
          'invalidCredentials',
          'Use 3–32 letters, numbers, underscores, or hyphens for the username. Enter a password of up to 128 characters.',
          400,
        )
      }
      const { username, password } = parsed.data
      const session = await accounts[mode](
        username,
        password,
        readToken(request),
      )
      if (!session) {
        if (mode === 'register')
          throw new ServiceError(
            'usernameTaken',
            'That username is already taken.',
            409,
          )
        throw new ServiceError(
          'incorrectCredentials',
          'The username or password is incorrect.',
          401,
        )
      }
      return reply
        .code(mode === 'register' ? 201 : 200)
        .header('Cache-Control', 'no-store')
        .header('Set-Cookie', cookie(session.token, session.maxAge))
        .send({ user: session.user })
    })
  }

  app.post('/v1/auth/logout', mutations, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const token = readToken(request)
    const user = accounts.current(token)
    if (user) {
      if (request.headers['x-noodo-account'] !== user.username) {
        throw new ServiceError(
          'accountChanged',
          'The browser session changed. Sign in again to access this account.',
          409,
        )
      }
      accounts.revoke(token)
      reply.header('Set-Cookie', cookie('', 0))
    }
    return reply.code(204).send()
  })

  return (request: FastifyRequest) => {
    const user = accounts.current(readToken(request))
    if (!user) {
      throw new ServiceError('signInRequired', 'Sign in to continue.', 401)
    }
    return user
  }
}
