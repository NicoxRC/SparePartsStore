import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DATAICO_REGIMENS } from '../../common/constants/regimen.constant';
import { UpdateCustomerDto } from './update-customer.dto';

async function regimenErrors(regimen: unknown): Promise<string[]> {
  const dto = plainToInstance(UpdateCustomerDto, { regimen });
  const errors = await validate(dto);
  return errors
    .filter((error) => error.property === 'regimen')
    .map((error) => error.property);
}

describe('customer DTO régimen', () => {
  it.each(DATAICO_REGIMENS)('accepts the Dataico value %s', async (regimen) => {
    expect(await regimenErrors(regimen)).toEqual([]);
  });

  it('accepts empty, to clear it', async () => {
    expect(await regimenErrors('')).toEqual([]);
  });

  it('rejects free text', async () => {
    expect(await regimenErrors('wilber vallejo')).toEqual(['regimen']);
  });
});
