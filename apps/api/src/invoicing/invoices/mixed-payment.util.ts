import { round } from '../../common/utils/invoice-math.util';

/**
 * Pago mixto: part of the sale paid in cash, the rest by bank transfer.
 * Dataico's standard invoice only takes one `payment_means`, so this value
 * is never sent: each invoice goes out with whichever of the two parts is
 * larger (cash on a tie), and the split itself is kept only locally, in
 * `invoices.cash_amount`, for the cash-register totals and the receipt.
 */
export const MIXED_PAYMENT = 'MIXED';

/** What one invoice of a mixed sale sends and stores. */
export interface MixedPaymentShare {
  /** The `payment_means` actually sent to Dataico. */
  paymentMeans: 'CASH' | 'BANK_TRANSFER';
  /** The part paid in cash, or null when this invoice was paid all one way. */
  cashAmount: number | null;
}

/** One invoice of `total` of which `cash` was paid in cash. */
export function resolveMixedShare(
  total: number,
  cash: number,
): MixedPaymentShare {
  if (cash <= 0) return { paymentMeans: 'BANK_TRANSFER', cashAmount: null };
  if (cash >= total) return { paymentMeans: 'CASH', cashAmount: null };
  const cashAmount = round(cash);
  return {
    paymentMeans: cashAmount >= total - cashAmount ? 'CASH' : 'BANK_TRANSFER',
    cashAmount,
  };
}
