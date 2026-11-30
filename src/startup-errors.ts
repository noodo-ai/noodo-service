export type StartupStage = 'configuration' | 'initialization' | 'listen'
export interface StartupContext {
  stage: StartupStage
  host?: string
  port?: number
}

export function startupErrorMessage(
  error: unknown,
  context: StartupContext,
): string {
  const message = error instanceof Error ? error.message : ''
  if (context.stage === 'configuration') {
    const safePrefixes = [
      'Invalid configuration:',
      'ALLOWED_ORIGINS must',
      'Production origins must',
    ]
    if (safePrefixes.some((prefix) => message.startsWith(prefix)))
      return message
    return 'Invalid service configuration. Check .env, including ALLOWED_ORIGINS.'
  }
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'EADDRINUSE'
  ) {
    return `Service startup failed: ${context.host}:${context.port} is already in use. Stop the previous process or change PORT.`
  }
  return `Service startup failed during ${context.stage}. Check installed dependencies and the configured HOST and PORT.`
}
