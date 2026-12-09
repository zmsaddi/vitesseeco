/**
 * The owner's alert for a held order (money authorized, not captured).
 *
 * The message is read back from the database, so the DB read is faked: the
 * first select resolves the order row, the second the item rows. The address
 * seeded below carries a name, phone, email and street precisely so the test
 * can prove none of them reach the message.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({
  order: null as Record<string, unknown> | null,
  items: [] as Array<Record<string, unknown>>,
}))

vi.mock('../../server/db/client', () => {
  // One chain serves both reads: `.limit()` ends the order read, awaiting the
  // chain after `.where()` ends the items read.
  let call = 0
  const chain = () => {
    const index = call++
    const result = () => (index % 2 === 0 ? (fake.order ? [fake.order] : []) : fake.items)
    const node: Record<string, unknown> = {}
    node.from = () => node
    node.where = () => Object.assign(Promise.resolve(result()), { limit: async () => result() })
    return node
  }
  return { db: () => ({ select: () => chain() }) }
})

const { orderMessage, ltr } = await import('../../server/services/notify')
const { cents, format } = await import('../../shared/money')

const baseOrder = {
  id: 'o-1',
  orderNumber: 'VE-1001',
  totalCents: 125_000,
  paymentMethod: 'stripe',
  shippingMethodCode: 'parcel',
  // PII that must never surface; only postalCode/city/country may.
  shippingAddress: {
    firstName: 'Jeanne',
    lastName: 'Dupontel',
    email: 'jeanne.dupontel@example.com',
    phone: '+33612345678',
    line1: '12 rue des Lilas',
    postalCode: '86000',
    city: 'Poitiers',
    country: 'FR',
  },
  adminNotes: null,
  createdAt: new Date('2026-12-09T10:00:00Z'),
}

beforeEach(() => {
  fake.order = { ...baseOrder }
  fake.items = [{ name: 'Vélo V8', color: 'Noir', quantity: 1 }]
})

describe('orderMessage — held', () => {
  it('says the order is held and to confirm within the card window (7 days)', async () => {
    const message = await orderMessage('VE-1001', 'held')
    expect(message).not.toBeNull()
    expect(message!.ping).toContain('🔒')
    expect(message!.ping).toContain('محجوز')
    expect(message!.ping).toContain('7')
    expect(message!.title).toContain('🔒 طلب محجوز VE-1001')
    expect(message!.lines.at(-1)).toContain('أكّد الطلب خلال')
    expect(message!.lines.at(-1)).toContain('7')
    expect(message!.lines.at(-1)).toContain('لتحرير الحجز')
  })

  it('uses the PayPal window (3 days) for a PayPal order', async () => {
    fake.order = { ...baseOrder, paymentMethod: 'paypal' }
    const message = await orderMessage('VE-1001', 'held')
    expect(message!.ping).toContain('3')
    expect(message!.ping).not.toContain('7')
    expect(message!.lines.at(-1)).toContain('3')
  })

  it('falls back to the card window (7 days) for a method that is neither stripe nor paypal', async () => {
    fake.order = { ...baseOrder, paymentMethod: 'cod' }
    const message = await orderMessage('VE-1001', 'held')
    expect(message!.lines.at(-1)).toContain('7')
    expect(message!.lines.at(-1)).not.toContain('3')
  })

  it('points at the order and carries the approved pointer fields', async () => {
    const message = await orderMessage('VE-1001', 'held')
    expect(message!.link).toBe('https://vitesse-eco.fr/admin/commandes/VE-1001')
    expect(message!.pingLink).toBe('https://vitesse-eco.fr/admin/commandes')
    const lines = message!.lines.join('\n')
    expect(lines).toContain('1 × Vélo V8 (Noir)')
    expect(lines).toContain('86000 Poitiers FR')
    expect(message!.title).toContain(ltr(format(cents(125_000), 'fr-FR')))
  })

  it('carries no customer name, email, phone or street', async () => {
    const message = await orderMessage('VE-1001', 'held')
    const everything = JSON.stringify(message)
    for (const secret of ['Jeanne', 'Dupontel', 'jeanne.dupontel', 'example.com', '+33612345678', '612345678', 'rue des Lilas']) {
      expect(everything).not.toContain(secret)
    }
  })

  it('leaves the placed and paid wording as it was', async () => {
    const placed = await orderMessage('VE-1001', 'placed')
    const paid = await orderMessage('VE-1001', 'paid')
    expect(placed!.ping).toContain('🛒 طلب جديد')
    expect(placed!.ping).toContain('(لم يُدفع بعد)')
    expect(paid!.ping).toContain('💶 طلب مدفوع جديد')
  })
})
