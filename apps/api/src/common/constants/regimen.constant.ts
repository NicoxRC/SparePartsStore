/**
 * The only values Dataico accepts in `invoice.customer.regimen`, taken from
 * its own validation error ("Tiene que ser uno de estos valores: ...").
 * Mirrored on the client in `lib/regimen.ts`.
 */
export const DATAICO_REGIMENS = [
  'AGENTE_RETENCION_IVA',
  'AUTORRETENEDOR',
  'GRAN_CONTRIBUYENTE',
  'ORDINARIO',
  'SIMPLE',
] as const;

/** What a request may send as régimen: a Dataico value, or '' for none. */
export const ALLOWED_REGIMEN_VALUES = ['', ...DATAICO_REGIMENS];

export const INVALID_REGIMEN_MESSAGE = `El régimen debe ser uno de: ${DATAICO_REGIMENS.join(', ')}, o vacío.`;
