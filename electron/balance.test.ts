import { describe, it, expect } from 'vitest'
import { computeOrderBalance } from './balance'

describe('computeOrderBalance', () => {
  it('balance = total − Σ payments', () => {
    const r = computeOrderBalance({ totalPrice: 3500, depositAmount: 3500, paidSum: 2000, paymentCount: 1 })
    expect(r.balanceDue).toBe(1500)
    expect(r.paid).toBe(2000)
  })

  it('deleting the last payment restores the full balance (the old bug left it at 0)', () => {
    const r = computeOrderBalance({ totalPrice: 2800, depositAmount: 1000, paidSum: 0, paymentCount: 0, depositDelta: -1000 })
    expect(r.balanceDue).toBe(2800)
    expect(r.depositAmount).toBe(0)
  })

  it('an order with no payment rows is unpaid, even if its stored deposit says otherwise', () => {
    const r = computeOrderBalance({ totalPrice: 5000, depositAmount: 5000, paidSum: 0, paymentCount: 0 })
    expect(r.paid).toBe(0)
    expect(r.balanceDue).toBe(5000)
    expect(r.depositAmount).toBe(0)
  })

  it('overpayment never yields a negative balance', () => {
    const r = computeOrderBalance({ totalPrice: 1800, depositAmount: 1700, paidSum: 3400, paymentCount: 2 })
    expect(r.balanceDue).toBe(0)
  })

  it('depositAmount only moves by the delta while payments exist', () => {
    expect(computeOrderBalance({ totalPrice: 1000, depositAmount: 0, paidSum: 500, paymentCount: 1, depositDelta: 500 }).depositAmount).toBe(500)
    expect(computeOrderBalance({ totalPrice: 1000, depositAmount: 300, paidSum: 300, paymentCount: 1 }).depositAmount).toBe(300)
    expect(computeOrderBalance({ totalPrice: 1000, depositAmount: 900, paidSum: 400, paymentCount: 1, depositDelta: -500 }).depositAmount).toBe(400)
  })
})
