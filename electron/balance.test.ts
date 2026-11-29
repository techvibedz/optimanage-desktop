import { describe, it, expect } from 'vitest'
import { computeOrderBalance } from './balance'

describe('computeOrderBalance', () => {
  it('balance = total − Σ payments', () => {
    const r = computeOrderBalance({ totalPrice: 3500, depositAmount: 3500, paidSum: 2000, paymentCount: 1, fromPayments: true })
    expect(r.balanceDue).toBe(1500)
    expect(r.paid).toBe(2000)
  })

  it('deleting the last payment restores the full balance (the old bug left it at 0)', () => {
    const r = computeOrderBalance({ totalPrice: 2800, depositAmount: 1000, paidSum: 0, paymentCount: 0, fromPayments: true, depositDelta: -1000 })
    expect(r.balanceDue).toBe(2800)
    expect(r.depositAmount).toBe(0)
  })

  it('total change on a legacy order without payment rows keeps the stored deposit as paid', () => {
    const r = computeOrderBalance({ totalPrice: 5000, depositAmount: 2000, paidSum: 0, paymentCount: 0, fromPayments: false })
    expect(r.paid).toBe(2000)
    expect(r.balanceDue).toBe(3000)
  })

  it('overpayment never yields a negative balance', () => {
    const r = computeOrderBalance({ totalPrice: 1800, depositAmount: 1700, paidSum: 3400, paymentCount: 2, fromPayments: true })
    expect(r.balanceDue).toBe(0)
  })

  it('depositAmount only moves by the delta and never goes negative', () => {
    expect(computeOrderBalance({ totalPrice: 1000, depositAmount: 0, paidSum: 500, paymentCount: 1, fromPayments: true, depositDelta: 500 }).depositAmount).toBe(500)
    expect(computeOrderBalance({ totalPrice: 1000, depositAmount: 200, paidSum: 0, paymentCount: 0, fromPayments: true, depositDelta: -500 }).depositAmount).toBe(0)
    expect(computeOrderBalance({ totalPrice: 1000, depositAmount: 300, paidSum: 300, paymentCount: 1, fromPayments: false }).depositAmount).toBe(300)
  })
})
