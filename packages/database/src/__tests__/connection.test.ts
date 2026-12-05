import { describe, expect, it } from 'vitest'
import { connectionConfig, pgErrorCode } from '../connection'

describe('pgErrorCode（drizzle が包んだエラーから SQLSTATE を取る。prd/09 §5.1）', () => {
  it('cause を辿って SQLSTATE を返す', () => {
    const driverError = Object.assign(new Error('deadlock detected'), { code: '40P01' })
    const wrapped = new Error('Failed query: ...', { cause: driverError })
    expect(pgErrorCode(wrapped)).toBe('40P01')
  })

  it('SQLSTATE でない code（node のネットワークのエラー）は拾わない', () => {
    const netError = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    expect(pgErrorCode(new Error('x', { cause: netError }))).toBeUndefined()
    expect(pgErrorCode('not an error')).toBeUndefined()
  })
})

describe('connectionConfig（prd/09 §2.2）', () => {
  const env = {
    PG_HOST: 'db',
    PG_DATABASE: 'hsf',
    PG_USER: 'server',
    PG_PASSWORD: 's',
    PG_ADMIN_USER: 'admin',
    PG_ADMIN_PASSWORD: 'a',
  }

  it('ロールごとに資格情報の変数を読み分ける', () => {
    expect(connectionConfig('server', env)).toMatchObject({ user: 'server', port: 5432 })
    expect(connectionConfig('admin', env)).toMatchObject({ user: 'admin' })
  })

  it('必須の変数が無ければ既定値で埋めずに throw する', () => {
    expect(() => connectionConfig('admin', { ...env, PG_ADMIN_PASSWORD: '' })).toThrow(
      /PG_ADMIN_PASSWORD/,
    )
    expect(() => connectionConfig('server', { ...env, PG_HOST: undefined })).toThrow(/PG_HOST/)
  })
})
