import { executeSql, sql } from '@stacksjs/database/runtime'

type WalletSupportAttempt = {
  uuid: string
  order_id: number
  order_issue_id: number
  source_cents: number
  merchant_cents: number
  wallet_cents: number
  stripe_refund_id: string | null
}

export function walletReversalAttempts(planId: number) {
  return executeSql<WalletSupportAttempt>(sql`
    SELECT issue.uuid, issue.order_id, reversal.order_issue_id, reversal.source_cents, reversal.merchant_cents,
      reversal.wallet_cents, reversal.stripe_refund_id
    FROM order_wallet_transfer_reversals AS reversal
    JOIN order_issues AS issue ON issue.id = reversal.order_issue_id
    WHERE reversal.order_connect_payment_id = ${planId}
  `)
}
