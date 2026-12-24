import { describe, expect, test } from 'bun:test'
import { customerForAccount, customerForVisitor, customerIdsForBuyer, linkVisitorToUser } from '../../app/Actions/Visitor/identity'
import { refreshDatabase } from '../support/database'
import { seedCustomer, seedUser } from '../support/fixtures'

/** Which buyer record new activity lands on. */

const database = refreshDatabase()

describe('the buyer record of an account', () => {
  test('is never one somebody else wrote under its address', async () => {
    const stranger = await seedUser('stranger@example.invalid')
    const account = await seedUser('buyer@example.invalid')
    const planted = await seedCustomer(`account-${account}@demo.tipami.invalid`, stranger)

    const own = await customerForAccount(account)
    expect(own).not.toBeNull()
    expect(own).not.toBe(planted)
    expect(await customerIdsForBuyer(null, account)).toEqual([own!])
    expect(await customerIdsForBuyer(null, stranger)).toEqual([planted])
    // Asked for again it is the same one, not a new one each time.
    expect(await customerForAccount(account)).toBe(own)
  })

  test('is not one without an owner either', async () => {
    const account = await seedUser('buyer@example.invalid')
    const ownerless = await seedCustomer(`account-${account}@demo.tipami.invalid`)
    expect(await customerForAccount(account)).not.toBe(ownerless)
  })

  test('leaves a guest their history until they sign in, and a fresh start after', async () => {
    const token = 'guestbrowsertoken12345'
    const guest = await customerForVisitor(token)
    expect(await customerForVisitor(token)).toBe(guest)

    const account = await seedUser('buyer@example.invalid')
    await linkVisitorToUser(account, token)
    expect(await customerIdsForBuyer(null, account)).toEqual([guest!])
    expect(await customerForVisitor(token)).not.toBe(guest)
    expect(database.connection().query<{ n: number }, []>('SELECT COUNT(*) AS n FROM customers').get()!.n).toBe(2)
  })
})
