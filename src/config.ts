import { z } from 'zod'

export const CLAUDE_MODEL_ID = 'claude-sonnet-4-6'
const required = z.string().trim().min(1)
const envSchema = z.object({
  ANTHROPIC_API_KEY: required,
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  ALLOWED_ORIGINS: required,
  ACCOUNTS_DB_PATH: required.optional(),
  ANTHROPIC_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(30),
})

export type Config = z.infer<typeof envSchema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    throw new Error(
      `Invalid configuration: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
    )
  }
  for (const value of parsed.data.ALLOWED_ORIGINS.split(',')) {
    const origin = value.trim()
    const url = URL.parse(origin)
    if (
      !url ||
      url.origin !== origin ||
      !['http:', 'https:'].includes(url.protocol)
    ) {
      throw new Error('ALLOWED_ORIGINS must contain exact HTTP(S) origins')
    }
    if (parsed.data.NODE_ENV === 'production' && url.protocol !== 'https:') {
      throw new Error('Production origins must use HTTPS')
    }
  }
  return parsed.data
}
