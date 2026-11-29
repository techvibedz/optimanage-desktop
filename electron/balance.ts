// Single rule for an order's balance, shared by the online handlers, the
// offline cache and the sync replay (see recalcServerOrderBalance in main.ts
// and recalcLocalOrderBalance in localCache.ts).
//
// paid       = Σ payment rows — always. An order with no payment rows has
//              paid nothing, whatever its stored deposit says (v1.9.0 still
//              trusted the stored deposit for such orders, so orders whose
//              deposit payment was never written showed "Paid" with an empty
//              payment history).
// balanceDue = max(0, totalPrice − paid)
// depositAmount keeps its existing meaning (the web/mobile apps use it as the
// initial deposit) and only moves by depositDelta — except that it is cleared
// once no payment rows are left, so it can't claim money that isn't recorded.
export function computeOrderBalance(args: {
  totalPrice: number | null | undefined
  depositAmount: number | null | undefined
  paidSum: number
  paymentCount: number
  depositDelta?: number
}): { paid: number; balanceDue: number; depositAmount: number } {
  const total = Number(args.totalPrice || 0)
  const storedDeposit = Number(args.depositAmount || 0)
  const paid = args.paymentCount > 0 ? Number(args.paidSum || 0) : 0
  const balanceDue = Math.max(0, total - paid)
  let depositAmount = args.depositDelta ? Math.max(0, storedDeposit + args.depositDelta) : storedDeposit
  if (args.paymentCount === 0) depositAmount = 0
  return { paid, balanceDue, depositAmount }
}
