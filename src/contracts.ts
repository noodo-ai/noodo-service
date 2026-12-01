import { z } from 'zod'
import { resourceContextSchema } from './ai/resource-contract.js'

const chatMessage = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: z
    .string()
    .min(1)
    .max(24000)
    .refine((text) => text.trim().length > 0),
})

export const chatSchema = z.strictObject({
  resourceContext: resourceContextSchema.optional(),
  messages: z
    .array(chatMessage)
    .min(1)
    .max(13)
    .refine(
      (messages) =>
        messages.length % 2 === 1 &&
        messages.every(
          ({ role }, index) =>
            role === (index % 2 === 0 ? 'user' : 'assistant'),
        ),
    )
    .refine(
      (messages) =>
        messages.reduce(
          (length, message) => length + message.content.length,
          0,
        ) <= 40000,
    ),
})

export type ChatMessage = z.infer<typeof chatMessage>

export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message)
  }

  toJSON() {
    return { code: this.code, message: this.message }
  }
}
