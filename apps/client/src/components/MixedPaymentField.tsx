import { money } from '../lib/portfolio';
import { CurrencyField } from './CurrencyField';

interface MixedPaymentFieldProps {
  /** What the customer pays for the whole sale. */
  total: number;
  cashAmount: number;
  onChange: (value: number) => void;
  onBlur?: () => void;
  error?: string;
}

/**
 * Pago mixto: how much came in cash; the rest of the total is the transfer.
 * The API sends Dataico only the larger of the two and keeps the split for
 * the cash register.
 */
export function MixedPaymentField({
  total,
  cashAmount,
  onChange,
  onBlur,
  error,
}: MixedPaymentFieldProps) {
  const transfer = total - cashAmount;
  const tooMuch = cashAmount > 0 && transfer <= 0;

  return (
    <div className="flex flex-col gap-1.5">
      <CurrencyField
        label="Pagado en efectivo"
        name="cashAmount"
        value={cashAmount}
        onChange={onChange}
        onBlur={onBlur}
        error={
          error ?? (tooMuch ? `Debe ser menor que el total (${money(total)}).` : undefined)
        }
      />
      {cashAmount > 0 && !tooMuch && (
        <p className="text-sm text-steel">
          Transferencia: <span className="font-mono text-ink">{money(transfer)}</span>
        </p>
      )}
    </div>
  );
}
