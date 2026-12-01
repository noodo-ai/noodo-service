import { z } from 'zod'

const columnName = z.string().trim().min(1).max(120)
const name = z.string().trim().min(1).max(140)
const id = z.uuid()
const key = z.string().regex(/^[a-zA-Z][\w-]{0,39}$/u)
const ref = z.union([id, z.string().regex(/^\$[a-zA-Z][\w-]{0,39}$/u)])
const cell = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])
const columnType = z.enum(['text', 'number', 'date', 'boolean'])
const column = z.strictObject({ name: columnName, type: columnType })
const filter = z.strictObject({
  column: columnName,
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
const operand = z.union([
  z.strictObject({ column: columnName }),
  z.strictObject({ number: z.number() }),
])
const calculation = z.strictObject({
  name: columnName,
  operator: z.enum(['add', 'subtract', 'multiply', 'divide']),
  left: operand,
  right: operand,
})
const dimension = z.strictObject({
  column: columnName,
  bucket: z.enum(['day', 'week', 'month']).optional(),
})
const metric = z.strictObject({
  name: columnName,
  aggregate: z.enum([
    'count_rows',
    'count',
    'count_distinct',
    'sum',
    'average',
    'min',
    'max',
  ]),
  column: columnName.optional(),
})
const tableQuery = z.strictObject({
  select: z.array(columnName).max(100).optional(),
  filters: z.array(filter).max(20).optional(),
  calculations: z.array(calculation).max(20).optional(),
  groupBy: z.array(dimension).max(10).optional(),
  metrics: z.array(metric).max(20).optional(),
  sort: z
    .array(
      z.strictObject({
        column: columnName,
        direction: z.enum(['asc', 'desc']),
      }),
    )
    .max(10)
    .optional(),
})
const chartQuery = z.strictObject({
  type: z.enum(['bar', 'line', 'metric']),
  dimension: dimension.nullable().optional(),
  metric,
  filters: z.array(filter).max(20).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/u)
    .optional(),
  format: z.enum(['number', 'usd', 'cny', 'percent']).optional(),
})
const rows = z.array(z.array(cell).min(1).max(100)).max(100)

export const operationBatch = z.strictObject({
  operations: z
    .array(
      z.discriminatedUnion('op', [
        z.strictObject({
          op: z.literal('create_table'),
          key,
          name,
          columns: z.array(column).min(1).max(100),
        }),
        z.strictObject({
          op: z.literal('derive_table'),
          key,
          name,
          source: ref,
          query: tableQuery,
        }),
        z.strictObject({
          op: z.literal('create_chart'),
          key,
          name,
          source: ref,
          query: chartQuery,
        }),
        z.strictObject({
          op: z.literal('update_table'),
          target: ref,
          name: name.optional(),
          query: tableQuery.optional(),
        }),
        z.strictObject({
          op: z.literal('update_chart'),
          target: ref,
          name: name.optional(),
          source: ref.optional(),
          query: chartQuery.partial().optional(),
        }),
        z.strictObject({
          op: z.literal('edit_table'),
          target: ref,
          name: name.optional(),
          addColumns: z.array(column).max(100).optional(),
          dropColumns: z.array(columnName).max(100).optional(),
          columns: z
            .array(
              z.strictObject({
                column: columnName,
                name: columnName.optional(),
                type: columnType.optional(),
              }),
            )
            .max(100)
            .optional(),
          calculations: z.array(calculation).max(20).optional(),
          append: rows.optional(),
          replaceRows: rows.optional(),
          setCells: z
            .array(
              z.strictObject({
                row: z.number().int().min(1).max(100000),
                column: columnName,
                value: cell,
              }),
            )
            .max(100)
            .optional(),
        }),
        z.strictObject({
          op: z.literal('replay'),
          target: ref,
          source: ref,
          mapping: z
            .array(z.strictObject({ column: columnName, from: columnName }))
            .max(100)
            .optional(),
        }),
      ]),
    )
    .min(1)
    .max(8),
})

export const resourceContextSchema = z
  .strictObject({
    version: z.literal(1),
    references: z.array(id).max(12),
    items: z
      .array(
        z.strictObject({
          id,
          name,
          kind: z.enum(['csv', 'table', 'chart']),
          mode: z.enum(['manual', 'derived']).optional(),
          rowCount: z.number().int().min(0).max(100000).optional(),
          columnCount: z.number().int().min(1).max(100).optional(),
          columns: z.array(column).max(100).optional(),
          stats: z
            .array(
              z.strictObject({
                column: columnName,
                nonEmpty: z.number().int().min(0).max(100000),
                distinct: z.number().int().min(0).max(100000),
                min: z.union([z.number(), z.string().max(120)]).optional(),
                max: z.union([z.number(), z.string().max(120)]).optional(),
              }),
            )
            .max(16)
            .optional(),
          sample: z.array(z.array(cell).max(16)).max(3).optional(),
          source: z.strictObject({ id, name }).optional(),
          definition: z.string().max(1800).optional(),
        }),
      )
      .max(12),
  })
  .refine(({ items, references }) => {
    const ids = new Set(items.map((item) => item.id))
    return (
      ids.size === items.length &&
      new Set(references).size === references.length &&
      references.every((reference) => ids.has(reference))
    )
  })
  .refine((value) => JSON.stringify(value).length <= 24000)

export type ResourceContext = z.infer<typeof resourceContextSchema>
export type OperationBatch = z.infer<typeof operationBatch>

export function validateOperations(
  input: unknown,
  context: ResourceContext,
): OperationBatch | undefined {
  const parsed = operationBatch.safeParse(input)
  if (!parsed.success) return
  const ids = new Set<string>(context.items.map((item) => item.id))
  for (const op of parsed.data.operations) {
    if ('target' in op && !ids.has(op.target)) return
    if ('source' in op && op.source && !ids.has(op.source)) return
    if ('key' in op) {
      const alias = '$' + op.key
      if (ids.has(alias)) return
      ids.add(alias)
    }
  }
  return parsed.data
}
