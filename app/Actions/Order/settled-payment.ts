import { settledPaymentStatus } from '../../Queries/Order/settled-payment'

export { settledOrderPayment } from '../../Queries/Order/settled-payment'

/** Whether the order's buyer has paid for it: see `settledOrderPayment`. */
export async function orderPaymentSettled(orderId: number): Promise<boolean> {
  const [row] = await settledPaymentStatus(orderId)
  return Number(row?.settled ?? 0) === 1
}
