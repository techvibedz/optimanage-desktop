// Single rule for an order's balance, shared by the online handlers, the
// offline cache and the sync replay (see recalcServerOrderBalance in main.ts
// and recalcLocalOrderBalance in localCache.ts).
//
// paid       = Σ payment rows. When an order has no payment rows:
//               • fromPayments=true  (a payment was just added/removed) → 0
//               • fromPayments=false (only the total changed) → the stored
//                 depositAmount (legacy orders that never had payment rows)
// balanceDue = max(0, totalPrice − paid)
// depositAmount keeps its existing meaning and only moves by depositDelta.
export function computeOrderBalance(args: {
  totalPrice: number | null | undefined
  depositAmount: number | null | undefined
  paidSum: number
  paymentCount: number
  fromPayments: boolean
  depositDelta?: number
}): { paid: number; balanceDue: number; depositAmount: number } {
  const total = Number(args.totalPrice || 0)
  const storedDeposit = Number(args.depositAmount || 0)
  const paid = args.paymentCount > 0 || args.fromPayments ? Number(args.paidSum || 0) : storedDeposit
  const balanceDue = Math.max(0, total - paid)
  const depositAmount = args.depositDelta ? Math.max(0, storedDeposit + args.depositDelta) : storedDeposit
  return { paid, balanceDue, depositAmount }
}
