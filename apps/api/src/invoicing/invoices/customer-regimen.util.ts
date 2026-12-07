/**
 * The only values Dataico accepts in `invoice.customer.regimen`, taken from
 * its own validation error ("Tiene que ser uno de estos valores: ...").
 */
export const DATAICO_REGIMENS = [
  'AGENTE_RETENCION_IVA',
  'AUTORRETENEDOR',
  'GRAN_CONTRIBUYENTE',
  'ORDINARIO',
  'SIMPLE',
] as const;

/**
 * The customer's régimen as Dataico takes it: one of DATAICO_REGIMENS, or ''
 * when there's none. Customers saved back when régimen was a free-text field
 * can hold anything (a taller's name, say); that would make Dataico reject
 * the whole invoice, so anything outside the list is sent as empty.
 */
export function toDataicoRegimen(value: string | null | undefined): string {
  const regimen = value?.trim().toUpperCase() ?? '';
  return (DATAICO_REGIMENS as readonly string[]).includes(regimen)
    ? regimen
    : '';
}
