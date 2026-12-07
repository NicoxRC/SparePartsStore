import { DATAICO_REGIMENS } from '../../common/constants/regimen.constant';
import { toDataicoRegimen } from './customer-regimen.util';

describe('toDataicoRegimen', () => {
  it.each(DATAICO_REGIMENS)('keeps the valid value %s', (regimen) => {
    expect(toDataicoRegimen(regimen)).toBe(regimen);
  });

  it('normalizes case and spaces of a valid value', () => {
    expect(toDataicoRegimen(' simple ')).toBe('SIMPLE');
  });

  it('sends free text from the old régimen field as empty', () => {
    expect(toDataicoRegimen('wilber vallejo')).toBe('');
  });

  it('sends a missing régimen as empty', () => {
    expect(toDataicoRegimen(undefined)).toBe('');
    expect(toDataicoRegimen(null)).toBe('');
    expect(toDataicoRegimen('')).toBe('');
  });
});
