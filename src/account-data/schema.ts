import { z } from 'zod'

const id = z.uuid()
const time = z.number().int().nonnegative().max(8.64e15)
const keys = z.array(id)
const cell = z.union([z.string(), z.number(), z.boolean(), z.null()])
const column = z.object({
  name: z.string(),
  type: z.enum(['text', 'number', 'date', 'boolean']),
})
const operand = z.union([
  z.object({ column: z.string() }),
  z.object({ number: z.number() }),
])
const calculation = z.object({
  name: z.string(),
  operator: z.enum(['add', 'subtract', 'multiply', 'divide']),
  left: operand,
  right: operand,
})
const source = z.object({
  id,
  fields: z.array(z.object({ column, from: z.string() })).optional(),
})
const filter = z.object({
  column: z.string(),
  operator: z.enum([
    'eq',
    'neq',
    'gt',
    'gte',
    'lt',
    'lte',
    'contains',
    'is_empty',
    'is_not_empty',
  ]),
  value: cell.optional(),
})
const dimension = z.object({
  column: z.string(),
  bucket: z.enum(['day', 'week', 'month']).optional(),
})
const metric = z.object({
  name: z.string(),
  aggregate: z.enum([
    'count_rows',
    'count',
    'count_distinct',
    'sum',
    'average',
    'min',
    'max',
  ]),
  column: z.string().optional(),
})
const identity = { id, name: z.string(), updatedAt: time }
const resource = z.discriminatedUnion('kind', [
  z.object({
    ...identity,
    kind: z.literal('csv'),
    columns: z.array(column),
    raw: z.array(z.array(z.string())),
  }),
  z.discriminatedUnion('mode', [
    z.object({
      ...identity,
      kind: z.literal('table'),
      mode: z.literal('manual'),
      columns: z.array(column),
      rows: z.array(z.array(cell)),
      calculations: z.array(calculation),
    }),
    z.object({
      ...identity,
      kind: z.literal('table'),
      mode: z.literal('derived'),
      source,
      query: z.object({
        select: z.array(z.string()).optional(),
        filters: z.array(filter).optional(),
        calculations: z.array(calculation).optional(),
        groupBy: z.array(dimension).optional(),
        metrics: z.array(metric).optional(),
        sort: z
          .array(
            z.object({
              column: z.string(),
              direction: z.enum(['asc', 'desc']),
            }),
          )
          .optional(),
      }),
    }),
  ]),
  z.object({
    ...identity,
    kind: z.literal('chart'),
    source,
    query: z.object({
      type: z.enum(['bar', 'line', 'metric']),
      dimension: dimension.nullable().optional(),
      metric,
      filters: z.array(filter).optional(),
      color: z
        .string()
        .regex(/^#[0-9a-f]{6}$/i)
        .optional(),
      format: z.enum(['number', 'usd', 'cny', 'percent']).optional(),
    }),
  }),
])
const items = z.record(id, resource)
const board = z.object({
  items,
  inputs: keys,
  history: z.record(id, z.array(resource)),
})
const results = z.object({
  created: keys,
  changes: z.array(z.object({ id, description: z.string() })),
})
const turn = z.object({
  id,
  prompt: z.string().max(24000),
  answer: z.string(),
  startedAt: time,
  completedAt: time.optional(),
  status: z.enum(['responding', 'complete', 'stopped', 'failed']),
  error: z.string().optional(),
  referenceIds: keys.optional(),
  resources: results.optional(),
  proposal: z
    .object({
      current: z.boolean(),
      result: results.extend({ board, impacts: z.array(z.string()) }),
    })
    .optional(),
  resourceStatus: z.string().optional(),
  resourceFailure: z.boolean().optional(),
  signInRequired: z.boolean().optional(),
})
const draft = z.object({
  input: z.string().max(24000),
  board,
  references: keys,
  pendingFiles: keys,
})
const saved = z
  .object({ root: id, items, savedAt: time })
  .refine((entry) => Object.hasOwn(entry.items, entry.root))
const data = z.strictObject({
  version: z.literal(1),
  chats: z.array(draft.extend({ id, title: z.string(), turns: z.array(turn) })),
  draft,
  saved: z.array(saved),
})
export const accountDataWrite = z.strictObject({
  revision: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),
  data,
})
export type AccountData = z.infer<typeof data>
