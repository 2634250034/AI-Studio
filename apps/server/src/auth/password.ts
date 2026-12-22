import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 ** 2 }, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12 || password.length > 256) throw new Error('PASSWORD_LENGTH')
  const salt = randomBytes(16)
  const key = await derive(password, salt)
  return ['scrypt', salt.toString('hex'), key.toString('hex')].join('$')
}

export async function verifyPassword(password: string, hash: string) {
  if (!/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(hash)) return false
  const [, salt, key] = hash.split('$')
  const derived = await derive(password, Buffer.from(salt, 'hex'))
  return timingSafeEqual(derived, Buffer.from(key, 'hex'))
}
