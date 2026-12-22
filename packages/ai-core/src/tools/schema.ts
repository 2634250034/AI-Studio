import { StudioError } from '@studio/shared'
import { z } from 'zod'

const meta = {
  $schema: z.enum(['https://json-schema.org/draft/2020-12/schema', 'http://json-schema.org/draft-07/schema#']).optional(),
  title: z.string().optional(),
  description: z.string().optional()
}
const size = z.int().nonnegative().optional()
const property = z.string().min(1).refine(k => !(k in Object.prototype) && k !== 'prototype')
const contract = z.discriminatedUnion('type', [
  z.strictObject({
    ...meta, type: z.literal('object'),
    properties: z.record(property, z.unknown()).default({}),
    required: z.array(property).default([]),
    additionalProperties: z.boolean().optional()
  }),
  z.strictObject({ ...meta, type: z.literal('array'), items: z.unknown(), minItems: size, maxItems: size }),
  z.strictObject({
    ...meta, type: z.literal('string'), minLength: size, maxLength: size,
    enum: z.array(z.string()).nonempty().optional()
  }),
  z.strictObject({
    ...meta, type: z.enum(['integer', 'number']),
    minimum: z.number().optional(), maximum: z.number().optional()
  }),
  z.strictObject({ ...meta, type: z.enum(['boolean', 'null']) })
])

function invalid(): never {
  throw new StudioError('UNSUPPORTED_TOOL_SCHEMA')
}

// Untrusted schemas may not introduce references, expressions or unevaluated keywords.
export function compileSchema(value: unknown, input = false): z.ZodType {
  let remaining = 512
  function compile(node: unknown, depth: number): z.ZodType {
    if (depth > 16 || --remaining < 0) invalid()
    const result = contract.safeParse(node)
    if (!result.success) invalid()
    const spec = result.data
    if (input && !depth && spec.type !== 'object') invalid()
    let schema: z.ZodType
    switch (spec.type) {
      case 'object': {
        const required = new Set(spec.required)
        if (required.size !== spec.required.length || spec.required.some(k => !Object.hasOwn(spec.properties, k))) invalid()
        const shape = Object.fromEntries(Object.entries(spec.properties).map(([key, child]) => {
          const item = compile(child, depth + 1)
          return [key, required.has(key) ? item : item.optional()]
        }))
        schema = spec.additionalProperties === false ? z.strictObject(shape) : z.looseObject(shape)
        break
      }
      case 'array': {
        const array = z.array(compile(spec.items, depth + 1))
        const min = spec.minItems ?? 0
        if (spec.maxItems !== undefined && min > spec.maxItems) invalid()
        schema = spec.maxItems === undefined ? array.min(min) : array.min(min).max(spec.maxItems)
        break
      }
      case 'string': {
        const { minLength = 0, maxLength } = spec
        if (maxLength !== undefined && minLength > maxLength) invalid()
        if (spec.enum && new Set(spec.enum).size !== spec.enum.length) invalid()
        const string = spec.enum ? z.enum(spec.enum) : z.string()
        // JSON Schema counts code points rather than UTF-16 units.
        schema = string.refine(text => {
          const n = Array.from(text).length
          return n >= minLength && (maxLength === undefined || n <= maxLength)
        }).meta({ minLength, maxLength })
        break
      }
      case 'integer':
      case 'number': {
        let number = spec.type === 'integer' ? z.int() : z.number()
        if (spec.minimum !== undefined) number = number.min(spec.minimum)
        if (spec.maximum !== undefined) {
          if (spec.minimum !== undefined && spec.minimum > spec.maximum) invalid()
          number = number.max(spec.maximum)
        }
        schema = number
        break
      }
      case 'boolean': schema = z.boolean(); break
      case 'null': schema = z.null(); break
    }
    return spec.description ? schema.describe(spec.description) : schema
  }
  return compile(value, 0)
}
