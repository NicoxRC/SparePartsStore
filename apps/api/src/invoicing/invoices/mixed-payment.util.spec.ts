import { resolveMixedShare } from './mixed-payment.util';

describe('resolveMixedShare', () => {
  it('sends cash to Dataico when cash is the larger part', () => {
    expect(resolveMixedShare(100000, 70000)).toEqual({
      paymentMeans: 'CASH',
      cashAmount: 70000,
    });
  });

  it('sends transfer to Dataico when transfer is the larger part', () => {
    expect(resolveMixedShare(100000, 30000)).toEqual({
      paymentMeans: 'BANK_TRANSFER',
      cashAmount: 30000,
    });
  });

  it('sends cash on a tie', () => {
    expect(resolveMixedShare(100000, 50000).paymentMeans).toBe('CASH');
  });

  it('is plain cash, with no split stored, when the cash covers the invoice', () => {
    expect(resolveMixedShare(100000, 100000)).toEqual({
      paymentMeans: 'CASH',
      cashAmount: null,
    });
  });

  it('is plain transfer, with no split stored, when no cash is left for it', () => {
    expect(resolveMixedShare(100000, 0)).toEqual({
      paymentMeans: 'BANK_TRANSFER',
      cashAmount: null,
    });
  });
});
