import type { User } from './index'

export interface AuthSessionRecord {
  user: User
  revision: string
  expiresAt: number
}
export interface AuthSessionRepository {
  save(token: string, user: User, revision: string, expiresAt: number): void
  get(token: string): AuthSessionRecord | null
  delete(token: string): void
  sweep(now: number): void
}
