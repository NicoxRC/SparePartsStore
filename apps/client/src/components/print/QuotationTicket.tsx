import { BUSINESS_PROFILE } from '../../config/business';
import { amountInWords } from '../../lib/amountInWords';
import { computeLineBreakdown } from '../../lib/invoiceMath';
import { ticketDateTime, ticketInt, ticketTime } from '../../lib/ticketFormat';
import type { QuotationResponse } from '../../services/quotations';

function customerLabel(quotation: QuotationResponse): string {
  return (
    quotation.customerCompanyName ||
    [quotation.customerFirstName, quotation.customerFamilyName].filter(Boolean).join(' ') ||
    quotation.customerIdentification
  );
}

/** One row of the customer block: a label and its value, both left-aligned. */
function CustomerRow({ label, value }: { label: string; value: string }) {
  return (
    <p className="text-[12px]">
      <span className="text-[11px]">{label} </span>
      <span className="font-semibold uppercase">{value || '—'}</span>
    </p>
  );
}

function TotalRow({ label, value, bold = false }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className={`flex justify-between text-[12px] ${bold ? 'font-bold' : ''}`}>
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}

/**
 * "ANULADA" stamped diagonally down the whole slip, so a voided quotation
 * can't pass for a valid one once printed. The ticket's height depends on
 * its lines, so the word is repeated and whatever runs past the end is
 * clipped. Gray text, not a background: browsers drop backgrounds when
 * printing, and a thermal printer renders the gray as a light dither.
 */
function VoidWatermark() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 flex flex-col items-center gap-24 overflow-hidden pt-16"
    >
      {Array.from({ length: 12 }, (_, index) => (
        <span
          key={index}
          className="shrink-0 -rotate-[35deg] text-[52px] font-black tracking-[0.15em] text-black/25"
        >
          ANULADA
        </span>
      ))}
    </div>
  );
}

/**
 * Printable cotización, laid out like the store's existing quotation slip:
 * header, customer block, the lines (description and total on one row, and
 * under it the code, quantity × price, IVA and any discount — kept to two
 * short rows per product so it doesn't get crowded on 80 mm), Exentos /
 * Gravados / Subtotal / IVA / Descuento / Valor total, seller, the amount
 * in words and a box for the signature. Still a paper guarantee — the
 * customer signs it when merchandise leaves before payment. Every figure is
 * computed from the lines (the IVA broken out of each price), never printed
 * from a cached total. See PrintTicket for how this gets shown.
 */
export function QuotationTicket({ quotation }: { quotation: QuotationResponse }) {
  const header = BUSINESS_PROFILE.quotationHeader;
  const lines = (quotation.items ?? []).map((item) => {
    const discount = item.discount ?? 0;
    const breakdown = computeLineBreakdown({
      price: item.unitPrice,
      quantity: item.quantity,
      taxRate: item.taxRate,
      discount,
    });
    const gross = item.unitPrice * item.quantity;
    return {
      item,
      breakdown,
      discount,
      discountPercent: gross > 0 ? Math.round((discount / gross) * 100) : 0,
    };
  });

  const exempt = lines.filter((l) => l.item.taxRate <= 0).reduce((sum, l) => sum + l.breakdown.subtotal, 0);
  const taxable = lines.filter((l) => l.item.taxRate > 0).reduce((sum, l) => sum + l.breakdown.subtotal, 0);
  const tax = lines.reduce((sum, l) => sum + l.breakdown.tax, 0);
  const discount = lines.reduce((sum, l) => sum + l.discount, 0);
  const total = lines.reduce((sum, l) => sum + l.breakdown.total, 0);
  const idNumber = `${quotation.customerIdentification}${
    quotation.customerIdentificationDv ? `-${quotation.customerIdentificationDv}` : ''
  }`;

  return (
    <div className="relative mx-auto w-[290px] p-2 text-black">
      {quotation.status === 'cancelled' && <VoidWatermark />}
      <p className="text-right text-[11px]">{ticketTime()}</p>

      <p className="border-2 border-black py-1 text-center text-[14px] font-bold">{header.title}</p>
      <div className="mt-1 text-center text-[11px] leading-snug">
        <p>{header.taxId}</p>
        <p>{header.regime}</p>
        <p>{header.address}</p>
      </div>

      <p className="mt-2 border-2 border-black py-1 text-center text-[14px] font-bold">
        COTIZACION No. COT-{String(quotation.number).padStart(4, '0')}
      </p>

      <div className="mt-3 border-2 border-black px-2 py-1">
        <CustomerRow label="Fecha:" value={ticketDateTime(quotation.createdAt)} />
        <CustomerRow label="Cliente:" value={customerLabel(quotation)} />
        <CustomerRow label="Cédula/Nit:" value={idNumber} />
        <CustomerRow label="Teléfono:" value={quotation.customerPhone ?? ''} />
        <CustomerRow label="Dirección:" value={quotation.customerAddressLine} />
        {quotation.customerWorkshop && (
          <CustomerRow label="Taller:" value={quotation.customerWorkshop} />
        )}
      </div>

      <div className="mt-3 border-2 border-black">
        <div className="flex justify-between border-b-2 border-black px-2 py-1 text-[11px] font-semibold">
          <span>Descripción</span>
          <span>Vr Total</span>
        </div>

        <div className="px-2">
          {lines.map(({ item, breakdown, discountPercent }) => (
            <div key={item.id} className="border-b border-dotted border-black py-2 last:border-b-0">
              <div className="flex items-start justify-between gap-2">
                <span className="break-words text-[12px] font-semibold uppercase leading-tight">
                  {item.productDescription}
                </span>
                <span className="shrink-0 text-[12px] font-bold">{ticketInt(breakdown.total)}</span>
              </div>
              <p className="mt-1 text-[10px] leading-tight">
                {item.productReference ? `Cód. ${item.productReference} · ` : ''}{item.quantity} × {ticketInt(item.unitPrice)}
                {item.taxRate > 0 ? ` · IVA ${item.taxRate}%` : ' · Exento'}
                {discountPercent > 0 ? ` · Dcto ${discountPercent}%` : ''}
              </p>
            </div>
          ))}
        </div>
      </div>

      <div className="mt-2 border-2 border-black px-1 py-1">
        <TotalRow label="Exentos:" value={ticketInt(exempt)} />
        <TotalRow label="Gravados:" value={ticketInt(taxable)} />
        <TotalRow label="Subtotal:" value={ticketInt(exempt + taxable)} />
        <TotalRow label="IVA:" value={ticketInt(tax)} />
        <TotalRow label="Impoconsumo" value="0" />
        <TotalRow label="Descuento:" value={ticketInt(discount)} />
        <TotalRow label="Valor total:" value={`$${ticketInt(total)}`} bold />
        {quotation.paidAmount > 0 && (
          <>
            <TotalRow label="Abonos:" value={`-$${ticketInt(quotation.paidAmount)}`} />
            <TotalRow label="Saldo:" value={`$${ticketInt(total - quotation.paidAmount)}`} bold />
          </>
        )}
      </div>

      <div className="mt-2 grid grid-cols-[30%_1fr] gap-1 text-[11px] leading-tight">
        <span>Vendedor:</span>
        <span className="font-semibold uppercase">{quotation.createdByName ?? '—'}</span>
        <span>Vr letras:</span>
        <span className="font-semibold">{amountInWords(total)}</span>
      </div>

      <div className="mt-3 flex h-24 flex-col justify-end border-2 border-black px-2 pb-1">
        <p className="text-center text-[10px]">Firma recibido a satisfacción</p>
      </div>
    </div>
  );
}
