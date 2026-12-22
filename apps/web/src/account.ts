import { createContext } from 'react'
import type { User } from '@studio/shared'

export const Account = createContext<{ user: User; logout(): void } | null>(null)
