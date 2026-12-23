import { countTokens, createIncrementalCounter } from 'gpt-tokenizer/encoding/o200k_base'

// Special-token syntax in pasted code is ordinary user text.
const options = { disallowedSpecial: new Set<string>() }
export const textTokens = (text: string) => countTokens(text, options)
export const textCounter = () => createIncrementalCounter(options)
