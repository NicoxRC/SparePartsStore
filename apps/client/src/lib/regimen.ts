/**
 * The only régimen values Dataico accepts, with their labels. Mirrors the
 * API's DATAICO_REGIMENS (common/constants/regimen.constant.ts) — change both
 * together.
 */
export const REGIMEN_OPTIONS = [
  { value: 'SIMPLE', label: 'Régimen simple' },
  { value: 'ORDINARIO', label: 'Ordinario' },
  { value: 'GRAN_CONTRIBUYENTE', label: 'Gran contribuyente' },
  { value: 'AUTORRETENEDOR', label: 'Autorretenedor' },
  { value: 'AGENTE_RETENCION_IVA', label: 'Agente de retención de IVA' },
] as const;

export function isValidRegimen(value: string): boolean {
  return REGIMEN_OPTIONS.some((option) => option.value === value);
}

/**
 * A stored régimen as the API takes it: the value if it's one of
 * REGIMEN_OPTIONS, '' otherwise. Customers and quotations saved back when
 * régimen was free text can hold anything, which the API now rejects.
 */
export function toValidRegimen(value: string | null | undefined): string {
  return value && isValidRegimen(value) ? value : '';
}
