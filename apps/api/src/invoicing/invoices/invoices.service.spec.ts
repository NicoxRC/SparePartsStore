import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { CashRegisterService } from '../../cash-register/cash-register.service';
import { InventoryService } from '../../inventory/inventory.service';
import { Product } from '../../products/entities/product.entity';
import { ProductsService } from '../../products/products.service';
import { DataicoClientService } from '../dataico/dataico-client.service';
import { DataicoConfig } from '../dataico/dataico.config';
import { ResolutionsService } from '../resolutions/resolutions.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { Invoice } from './entities/invoice.entity';
import { InvoicesService } from './invoices.service';

describe('InvoicesService', () => {
  const lockQuery = jest.fn().mockResolvedValue([]);
  let service: InvoicesService;
  let invoicesRepository: {
    create: jest.Mock<Partial<Invoice>, [Partial<Invoice>]>;
    save: jest.Mock<Promise<Invoice>, [Partial<Invoice>]>;
    findAndCount: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let numberQueryBuilder: {
    select: jest.Mock;
    where: jest.Mock;
    getRawOne: jest.Mock;
  };
  let dataicoClient: {
    post: jest.Mock<Promise<unknown>, [string, unknown]>;
    put: jest.Mock<Promise<unknown>, [string, unknown]>;
    get: jest.Mock<Promise<unknown>, [string]>;
  };
  let dataicoConfig: {
    accountId: string;
    sendDian: boolean;
    sendEmail: boolean;
  };
  let resolutionsService: {
    findActiveForDocumentType: jest.Mock;
    findByNumber: jest.Mock;
  };
  let productsService: { findOne: jest.Mock };
  let inventoryService: { createMovement: jest.Mock };
  let cashRegisterService: { assertOpenToday: jest.Mock };
  let configService: { get: jest.Mock };

  const product = {
    id: 'prod-1',
    reference: 'REP-001',
    description: 'Filtro de aceite',
    salePrice: 50000,
    stock: 10,
    taxExempt: false,
  } as unknown as Product;

  const baseDto: CreateInvoiceDto = {
    paymentDate: '2026-09-07',
    paymentMeans: 'BANK_TRANSFER',
    paymentMeansType: 'DEBITO',
    customerIdentificationType: 'NIT',
    customerIdentification: '830033494',
    customerPartyType: 'PERSONA_JURIDICA',
    customerTaxLevelCode: 'COMUN',
    customerCompanyName: 'ACME S.A.S',
    customerCountryCode: 'CO',
    customerDepartment: '11',
    customerCity: '001',
    customerAddressLine: 'CL 1 # 2-3',
    customerEmail: 'cliente@acme.com',
    items: [{ productId: 'prod-1', quantity: 2 }],
  };

  beforeEach(() => {
    // 10am Bogotá (UTC-5) on 2026-09-07 — getStoreToday() resolves to
    // '2026-09-07', matching every hardcoded '07/09/2026' expectation below.
    jest.useFakeTimers().setSystemTime(new Date('2026-09-07T15:00:00.000Z'));

    numberQueryBuilder = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      // No prior local invoice for this prefix — falls back to
      // INVOICE_NUMBER_START, mocked below to '1225' to match every
      // existing 'FVE1225'-style expectation in this file.
      getRawOne: jest.fn().mockResolvedValue({ max: null }),
    };
    invoicesRepository = {
      create: jest.fn<Partial<Invoice>, [Partial<Invoice>]>((entity) => entity),
      save: jest.fn<Promise<Invoice>, [Partial<Invoice>]>((entity) =>
        Promise.resolve({
          ...entity,
          id: 'inv-1',
          createdAt: new Date(),
        } as Invoice),
      ),
      findAndCount: jest.fn(),
      findOne: jest.fn(),
      createQueryBuilder: jest.fn(() => numberQueryBuilder),
      manager: {
        transaction: jest.fn((run: (m: unknown) => Promise<unknown>) =>
          run({ query: lockQuery }),
        ),
      },
    };
    dataicoClient = {
      post: jest.fn<Promise<unknown>, [string, unknown]>(),
      put: jest.fn<Promise<unknown>, [string, unknown]>(),
      get: jest.fn<Promise<unknown>, [string]>(),
    };
    // The switches default to off in real config; most tests exercise the
    // "submitting" path, and the switch-off behavior has its own tests.
    dataicoConfig = {
      accountId: 'account-123',
      sendDian: true,
      sendEmail: false,
    };
    resolutionsService = {
      findActiveForDocumentType: jest.fn(),
      findByNumber: jest.fn(),
    };
    productsService = { findOne: jest.fn().mockResolvedValue(product) };
    inventoryService = {
      createMovement: jest.fn().mockResolvedValue(undefined),
    };
    cashRegisterService = {
      assertOpenToday: jest.fn().mockResolvedValue({ id: 'reg-1' }),
    };
    configService = {
      get: jest.fn((key: string, defaultValue?: string) =>
        key === 'INVOICE_NUMBER_START' ? '1225' : defaultValue,
      ),
    };

    service = new InvoicesService(
      invoicesRepository as unknown as Repository<Invoice>,
      dataicoClient as unknown as DataicoClientService,
      dataicoConfig as unknown as DataicoConfig,
      resolutionsService as unknown as ResolutionsService,
      productsService as unknown as ProductsService,
      inventoryService as unknown as InventoryService,
      cashRegisterService as unknown as CashRegisterService,
      configService as unknown as ConfigService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects when there is no open cash register for today, without calling Dataico', async () => {
    cashRegisterService.assertOpenToday.mockRejectedValue(
      new BadRequestException('No hay una caja abierta para hoy.'),
    );

    await expect(service.create(baseDto, 'user-1', 1)).rejects.toThrow(
      BadRequestException,
    );
    expect(dataicoClient.post).not.toHaveBeenCalled();
  });

  it('rejects when no active INVOICE resolution exists, without calling Dataico', async () => {
    resolutionsService.findActiveForDocumentType.mockResolvedValue(null);

    await expect(service.create(baseDto, 'user-1', 1)).rejects.toThrow(
      BadRequestException,
    );
    expect(dataicoClient.post).not.toHaveBeenCalled();
  });

  it('scopes the active resolution lookup to the ELECTRONICO subtype, never just the document type', async () => {
    resolutionsService.findActiveForDocumentType.mockResolvedValue({
      resolutionNumber: '18764105397963',
      prefix: 'FVE',
    });
    dataicoClient.post.mockResolvedValue({
      number: 'FVE1225',
      dian_status: 'DIAN_ACEPTADO',
      cufe: 'abc123',
      uuid: 'dataico-uuid-1',
      xml_url: 'https://app.dataico.com/xml',
      pdf_url: 'https://app.dataico.com/pdf',
      xml: 'huge-base64-blob-not-to-be-persisted',
    });

    await service.create(baseDto, 'user-1', 1);

    expect(resolutionsService.findActiveForDocumentType).toHaveBeenCalledWith(
      'invoice',
      'ELECTRONICO',
    );
  });

  it('rejects on insufficient stock, without calling Dataico', async () => {
    resolutionsService.findActiveForDocumentType.mockResolvedValue({
      resolutionNumber: 'RES-1',
      prefix: 'FVE',
    });
    productsService.findOne.mockResolvedValue({ ...product, stock: 1 });

    await expect(service.create(baseDto, 'user-1', 1)).rejects.toThrow(
      BadRequestException,
    );
    expect(dataicoClient.post).not.toHaveBeenCalled();
  });

  describe('happy path', () => {
    beforeEach(() => {
      resolutionsService.findActiveForDocumentType.mockResolvedValue({
        resolutionNumber: '18764105397963',
        prefix: 'FVE',
      });
      dataicoClient.post.mockResolvedValue({
        number: 'FVE1225',
        dian_status: 'DIAN_ACEPTADO',
        cufe: 'abc123',
        uuid: 'dataico-uuid-1',
        xml_url: 'https://app.dataico.com/xml',
        pdf_url: 'https://app.dataico.com/pdf',
        xml: 'huge-base64-blob-not-to-be-persisted',
      });
    });

    it("ties the invoice to the open register of the seller's till", async () => {
      cashRegisterService.assertOpenToday.mockResolvedValue({
        id: 'reg-caja-2',
      });

      await service.create(baseDto, 'user-1', 2);

      expect(cashRegisterService.assertOpenToday).toHaveBeenCalledWith(2);
      expect(invoicesRepository.create.mock.calls[0][0].cashRegister).toEqual({
        id: 'reg-caja-2',
      });
    });

    it('reads the next number and sends to Dataico while holding the invoices numbering lock', async () => {
      lockQuery.mockClear();
      dataicoClient.post.mockImplementationOnce(() => {
        expect(lockQuery).toHaveBeenCalledWith(
          'SELECT pg_advisory_xact_lock(hashtext($1))',
          ['invoices'],
        );
        return Promise.resolve({ number: 'FVE1225', uuid: 'dataico-uuid-1' });
      });

      await service.create(baseDto, 'user-1', 1);

      expect(invoicesRepository.manager.transaction).toHaveBeenCalledTimes(1);
      expect(invoicesRepository.save).toHaveBeenCalledTimes(1);
    });

    it('sends the create request with send_dian/send_email off when the switches are off (the default)', async () => {
      dataicoConfig.sendDian = false;
      dataicoConfig.sendEmail = false;

      await service.create(baseDto, 'user-1', 1);

      const body = dataicoClient.post.mock.calls[0][1] as {
        actions: unknown;
        invoice: { env: string };
      };
      expect(body.actions).toEqual({ send_dian: false, send_email: false });
      expect(body.invoice.env).toBe('PRODUCCION');
    });

    it("sends tax_base as Dataico's 1-100 value (100), never the amount in pesos, while tax_amount stays the real IVA", async () => {
      await service.create(
        { ...baseDto, items: [{ productId: 'prod-1', quantity: 10 }] },
        'user-1',
        1,
      );

      const body = dataicoClient.post.mock.calls[0][1] as {
        invoice: {
          items: Array<{
            taxes: Array<{ tax_base: number; tax_amount: number }>;
          }>;
        };
      };
      const [tax] = body.invoice.items[0].taxes;
      expect(tax.tax_base).toBe(100);
      // 10 x 50000 = 500,000 with IVA -> 420,168.07 pre-tax -> the IVA is
      // the rest, 79,831.93: a real amount, not 100.
      expect(tax.tax_amount).toBe(79831.93);
    });

    it('sends a free-text régimen left from the old customer form as empty, so Dataico does not reject it', async () => {
      await service.create(
        { ...baseDto, customerRegimen: 'wilber vallejo' },
        'user-1',
        1,
      );

      const body = dataicoClient.post.mock.calls[0][1] as {
        invoice: { customer: { regimen: string } };
      };
      expect(body.invoice.customer.regimen).toBe('');
    });

    it('sends a valid régimen as is', async () => {
      await service.create(
        { ...baseDto, customerRegimen: 'SIMPLE' },
        'user-1',
        1,
      );

      const body = dataicoClient.post.mock.calls[0][1] as {
        invoice: { customer: { regimen: string } };
      };
      expect(body.invoice.customer.regimen).toBe('SIMPLE');
    });

    it('sends the invoice to Dataico with the confirmed field names and computed tax', async () => {
      await service.create(baseDto, 'user-1', 1);

      // jest's expect.objectContaining() types as `any`, which is unavoidable
      // when nesting it inside another object literal like this.
      /* eslint-disable @typescript-eslint/no-unsafe-assignment */
      expect(dataicoClient.post).toHaveBeenCalledWith(
        '/invoices',
        expect.objectContaining({
          actions: { send_dian: true, send_email: false },
          invoice: expect.objectContaining({
            dataico_account_id: 'account-123',
            operation: 'ESTANDAR',
            invoice_type_code: 'FACTURA_VENTA',
            issue_date: '07/09/2026',
            number: 1225,
            numbering: {
              resolution_number: '18764105397963',
              prefix: 'FVE',
              flexible: true,
            },
            items: [
              expect.objectContaining({
                sku: 'REP-001',
                description: 'Filtro de aceite',
                // salePrice (50000) already includes IVA: Dataico gets the
                // pre-tax price (50000 / 1.19 = 42016.8067) and the IVA
                // contained in 2 × 50000 (84033.61 base + 15966.39 IVA).
                price: 42016.8067,
                quantity: 2,
                taxes: [
                  {
                    tax_category: 'IVA',
                    tax_rate: 19,
                    tax_base: 100,
                    tax_amount: 15966.39,
                  },
                ],
                retentions: [],
              }),
            ],
          }),
        }),
      );
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    });

    it('takes a fixed per-line discount off the IVA-included amount, then unwraps the IVA', async () => {
      await service.create(
        {
          ...baseDto,
          items: [{ productId: 'prod-1', quantity: 2, discount: 20000 }],
        },
        'user-1',
        1,
      );

      /* eslint-disable @typescript-eslint/no-unsafe-assignment */
      expect(dataicoClient.post).toHaveBeenCalledWith(
        '/invoices',
        expect.objectContaining({
          invoice: expect.objectContaining({
            items: [
              expect.objectContaining({
                // 2 × 50000 = 100000 with IVA, minus the 20000 discount =
                // 80000 with IVA -> 67226.89 pre-tax, / 2 = 33613.4454 per
                // unit — price itself reflects the discount, so price ×
                // quantity on the actual invoice already equals the
                // discounted base; Dataico never sees a separate "discount"
                // field.
                price: 33613.4454,
                taxes: [
                  {
                    tax_category: 'IVA',
                    tax_rate: 19,
                    tax_base: 100,
                    tax_amount: 12773.11,
                  },
                ],
              }),
            ],
          }),
        }),
      );
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    });

    it("charges a catalog line at unitPriceOverride instead of the product's salePrice, without touching the product", async () => {
      await service.create(
        {
          ...baseDto,
          items: [
            { productId: 'prod-1', quantity: 1, unitPriceOverride: 45000 },
          ],
        },
        'user-1',
        1,
      );

      /* eslint-disable @typescript-eslint/no-unsafe-assignment */
      expect(dataicoClient.post).toHaveBeenCalledWith(
        '/invoices',
        expect.objectContaining({
          invoice: expect.objectContaining({
            items: [
              expect.objectContaining({
                // 45000 (override, IVA included), not the product's 50000
                // salePrice -> pre-tax 45000 / 1.19 = 37815.1261.
                price: 37815.1261,
                taxes: [
                  {
                    tax_category: 'IVA',
                    tax_rate: 19,
                    tax_base: 100,
                    tax_amount: 7184.87,
                  },
                ],
              }),
            ],
          }),
        }),
      );
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
      expect(product.salePrice).toBe(50000);
    });

    it('leaves price untouched for a tax-exempt product — it only flags the "excluida" label, not a calculation', async () => {
      productsService.findOne.mockResolvedValue({
        ...product,
        taxExempt: true,
      });

      await service.create(
        {
          ...baseDto,
          items: [{ productId: 'prod-1', quantity: 2 }],
        },
        'user-1',
        1,
      );

      /* eslint-disable @typescript-eslint/no-unsafe-assignment */
      expect(dataicoClient.post).toHaveBeenCalledWith(
        '/invoices',
        expect.objectContaining({
          invoice: expect.objectContaining({
            items: [
              expect.objectContaining({
                price: 50000,
                taxes: [
                  {
                    tax_category: 'IVA',
                    tax_rate: 0,
                    tax_base: 100,
                    tax_amount: 0,
                  },
                ],
              }),
            ],
          }),
        }),
      );
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    });

    it('decrements stock for each item only after Dataico accepts the invoice', async () => {
      await service.create(baseDto, 'user-1', 1);

      expect(inventoryService.createMovement).toHaveBeenCalledWith(
        expect.objectContaining({ productId: 'prod-1', quantity: -2 }),
        'user-1',
      );
    });

    describe('one-off lines (not a catalog product)', () => {
      const customLine = {
        description: 'Instalación de llantas',
        customUnitPrice: 30000,
        quantity: 2,
      };

      it('bills a typed line at its price with standard IVA, sku VARIOS, and never touches the catalog or stock', async () => {
        await service.create({ ...baseDto, items: [customLine] }, 'user-1', 1);

        /* eslint-disable @typescript-eslint/no-unsafe-assignment */
        expect(dataicoClient.post).toHaveBeenCalledWith(
          '/invoices',
          expect.objectContaining({
            invoice: expect.objectContaining({
              items: [
                expect.objectContaining({
                  sku: 'VARIOS',
                  description: 'Instalación de llantas',
                  // 30000 typed is the sale price, IVA included:
                  // 2 × 30000 = 60000 -> 50420.17 pre-tax (25210.084 per
                  // unit) + 9579.83 IVA.
                  price: 25210.084,
                  quantity: 2,
                  taxes: [
                    expect.objectContaining({
                      tax_rate: 19,
                      tax_amount: 9579.83,
                    }),
                  ],
                }),
              ],
            }),
          }),
        );
        /* eslint-enable @typescript-eslint/no-unsafe-assignment */
        expect(productsService.findOne).not.toHaveBeenCalled();
        expect(inventoryService.createMovement).not.toHaveBeenCalled();
      });

      it('applies the sale discount to a one-off line and unwraps the IVA of what is left, like any product', async () => {
        await service.create(
          { ...baseDto, items: [{ ...customLine, discount: 10000 }] },
          'user-1',
          1,
        );

        /* eslint-disable @typescript-eslint/no-unsafe-assignment */
        expect(dataicoClient.post).toHaveBeenCalledWith(
          '/invoices',
          expect.objectContaining({
            invoice: expect.objectContaining({
              items: [
                expect.objectContaining({
                  // 2 × 30000 = 60000, minus 10000 = 50000 with IVA →
                  // 42016.81 pre-tax → 21008.4034 per unit; IVA 7983.19.
                  price: 21008.4034,
                  taxes: [
                    expect.objectContaining({
                      tax_rate: 19,
                      tax_amount: 7983.19,
                    }),
                  ],
                }),
              ],
            }),
          }),
        );
        /* eslint-enable @typescript-eslint/no-unsafe-assignment */
      });

      it('rejects a line that is a product and a one-off at once, without calling Dataico', async () => {
        await expect(
          service.create(
            { ...baseDto, items: [{ ...customLine, productId: 'prod-1' }] },
            'user-1',
            1,
          ),
        ).rejects.toThrow(BadRequestException);
        expect(dataicoClient.post).not.toHaveBeenCalled();
      });

      it('rejects a line with neither a product nor a description and price', async () => {
        await expect(
          service.create({ ...baseDto, items: [{ quantity: 1 }] }, 'user-1', 1),
        ).rejects.toThrow(BadRequestException);
        expect(dataicoClient.post).not.toHaveBeenCalled();
      });
    });

    it('persists the invoice with Dataico response fields mapped, excluding the xml blob', async () => {
      await service.create(baseDto, 'user-1', 1);

      const created = invoicesRepository.create.mock.calls[0][0];
      expect(created.dianStatus).toBe('DIAN_ACEPTADO');
      expect(created.cufe).toBe('abc123');
      expect(created.dataicoUuid).toBe('dataico-uuid-1');
      // salePrice (50000) already includes IVA, so nothing is added:
      // 2 × 50000 = 100000 (84033.61 base + 15966.39 IVA).
      expect(created.totalAmount).toBe(100000);
      expect(created.responsePayload).not.toHaveProperty('xml');
    });

    it('auto-increments the number from the highest local one for this prefix when it is past INVOICE_NUMBER_START', async () => {
      numberQueryBuilder.getRawOne.mockResolvedValue({ max: '1300' });

      await service.create(baseDto, 'user-1', 1);

      expect(numberQueryBuilder.where).toHaveBeenCalledWith(
        'invoice.prefix = :prefix',
        { prefix: 'FVE' },
      );
      const created = invoicesRepository.create.mock.calls[0][0];
      expect(created.number).toBe(1301);
    });

    it('jumps to INVOICE_NUMBER_START when it is higher than the next local number', async () => {
      numberQueryBuilder.getRawOne.mockResolvedValue({ max: '1100' });

      await service.create(baseDto, 'user-1', 1);

      const created = invoicesRepository.create.mock.calls[0][0];
      expect(created.number).toBe(1225);
    });

    it('falls back to INVOICE_NUMBER_START when nothing is recorded locally yet for this prefix', async () => {
      numberQueryBuilder.getRawOne.mockResolvedValue({ max: null });

      await service.create(baseDto, 'user-1', 1);

      const created = invoicesRepository.create.mock.calls[0][0];
      expect(created.number).toBe(1225);
    });

    it("defaults issueDate to the store's current day, never client-supplied", async () => {
      await service.create(baseDto, 'user-1', 1);

      const created = invoicesRepository.create.mock.calls[0][0];
      expect(created.issueDate).toBe('2026-09-07');
    });

    it('defaults paymentDate to issueDate when not given (only meaningful for CREDITO)', async () => {
      const { paymentDate: _paymentDate, ...dtoWithoutPaymentDate } = baseDto;
      void _paymentDate;

      await service.create(dtoWithoutPaymentDate, 'user-1', 1);

      const created = invoicesRepository.create.mock.calls[0][0];
      expect(created.paymentDate).toBe('2026-09-07');
    });

    it('returns a single invoice for a normal customer, however big the sale', async () => {
      const invoices = await service.create(
        { ...baseDto, items: [{ productId: 'prod-1', quantity: 10 }] },
        'user-1',
        1,
      );

      expect(invoices).toHaveLength(1);
      expect(dataicoClient.post).toHaveBeenCalledTimes(1);
    });

    describe('pago mixto', () => {
      // baseDto: 2 × 50.000 = 100.000.
      const mixedDto: CreateInvoiceDto = {
        ...baseDto,
        paymentMeans: 'MIXED',
        cashAmount: 70000,
      };
      const sentMeans = () =>
        dataicoClient.post.mock.calls.map(
          ([, body]) =>
            (body as { invoice: { payment_means: string } }).invoice
              .payment_means,
        );

      it('sends Dataico the larger part and keeps the cash part locally', async () => {
        await service.create(mixedDto, 'user-1', 1);

        expect(sentMeans()).toEqual(['CASH']);
        expect(invoicesRepository.create.mock.calls[0][0].cashAmount).toBe(
          70000,
        );
      });

      it('sends transfer when the transfer is the larger part', async () => {
        await service.create({ ...mixedDto, cashAmount: 30000 }, 'user-1', 1);

        expect(sentMeans()).toEqual(['BANK_TRANSFER']);
        expect(invoicesRepository.create.mock.calls[0][0].cashAmount).toBe(
          30000,
        );
      });

      it('stores no split for a payment that is not mixed', async () => {
        await service.create(baseDto, 'user-1', 1);

        expect(
          invoicesRepository.create.mock.calls[0][0].cashAmount,
        ).toBeNull();
      });

      it.each([
        ['missing', undefined],
        ['the whole total', 100000],
        ['more than the total', 150000],
      ])(
        'rejects a cash part that is %s, without calling Dataico',
        async (_label, cashAmount) => {
          await expect(
            service.create({ ...mixedDto, cashAmount }, 'user-1', 1),
          ).rejects.toThrow(BadRequestException);
          expect(dataicoClient.post).not.toHaveBeenCalled();
        },
      );

      it('rejects a mixed payment on credit', async () => {
        await expect(
          service.create(
            { ...mixedDto, paymentMeansType: 'CREDITO' },
            'user-1',
            1,
          ),
        ).rejects.toThrow(BadRequestException);
        expect(dataicoClient.post).not.toHaveBeenCalled();
      });

      it('rejects a cash amount on a payment that is not mixed', async () => {
        await expect(
          service.create({ ...baseDto, cashAmount: 1000 }, 'user-1', 1),
        ).rejects.toThrow(BadRequestException);
        expect(dataicoClient.post).not.toHaveBeenCalled();
      });
    });

    describe('Consumidor final', () => {
      const finalConsumerDto: CreateInvoiceDto = {
        ...baseDto,
        customerIdentificationType: 'CC',
        customerIdentification: '222222222222',
        customerPartyType: 'PERSONA_NATURAL',
        customerCompanyName: undefined,
        customerFirstName: 'CONSUMIDOR',
        customerFamilyName: 'FINAL',
      };

      const sentQuantities = () =>
        dataicoClient.post.mock.calls.map(
          ([, body]) =>
            (body as { invoice: { items: Array<{ quantity: number }> } })
              .invoice.items[0].quantity,
        );

      it('sends one invoice when the sale is within $235.000', async () => {
        const invoices = await service.create(finalConsumerDto, 'user-1', 1);

        expect(invoices).toHaveLength(1);
        expect(sentQuantities()).toEqual([2]);
      });

      it('splits a bigger sale into several invoices of at most $235.000, each numbered and stocked on its own', async () => {
        let lastNumber = 1224;
        numberQueryBuilder.getRawOne.mockImplementation(() =>
          Promise.resolve({ max: String(lastNumber++) }),
        );

        // 10 × 50.000 = 500.000 → 4 + 4 + 2 units.
        const invoices = await service.create(
          {
            ...finalConsumerDto,
            items: [{ productId: 'prod-1', quantity: 10 }],
          },
          'user-1',
          1,
        );

        expect(invoices).toHaveLength(3);
        expect(sentQuantities()).toEqual([4, 4, 2]);
        const totals = invoicesRepository.create.mock.calls.map(
          ([entity]) => entity.totalAmount,
        );
        expect(totals).toEqual([200000, 200000, 100000]);
        expect(invoices.map((invoice) => invoice.number)).toEqual([
          1225, 1226, 1227,
        ]);
        expect(inventoryService.createMovement).toHaveBeenCalledTimes(3);
      });

      it('spreads a mixed payment over the split invoices, cash first', async () => {
        let lastNumber = 1224;
        numberQueryBuilder.getRawOne.mockImplementation(() =>
          Promise.resolve({ max: String(lastNumber++) }),
        );

        // 200.000 + 200.000 + 100.000, 250.000 of it in cash.
        await service.create(
          {
            ...finalConsumerDto,
            paymentMeans: 'MIXED',
            cashAmount: 250000,
            items: [{ productId: 'prod-1', quantity: 10 }],
          },
          'user-1',
          1,
        );

        const sentMeans = dataicoClient.post.mock.calls.map(
          ([, body]) =>
            (body as { invoice: { payment_means: string } }).invoice
              .payment_means,
        );
        expect(sentMeans).toEqual(['CASH', 'BANK_TRANSFER', 'BANK_TRANSFER']);
        expect(
          invoicesRepository.create.mock.calls.map(
            ([entity]) => entity.cashAmount,
          ),
        ).toEqual([null, 50000, null]);
      });

      it('checks stock for the whole sale before sending the first invoice', async () => {
        productsService.findOne.mockResolvedValue({ ...product, stock: 5 });

        await expect(
          service.create(
            {
              ...finalConsumerDto,
              items: [{ productId: 'prod-1', quantity: 10 }],
            },
            'user-1',
            1,
          ),
        ).rejects.toThrow(BadRequestException);
        expect(dataicoClient.post).not.toHaveBeenCalled();
      });

      it('says which invoices were already issued when a later one fails', async () => {
        dataicoClient.post
          .mockResolvedValueOnce({ number: 'FVE1225' })
          .mockRejectedValueOnce(new BadRequestException('Dataico rejected'));

        const promise = service.create(
          {
            ...finalConsumerDto,
            items: [{ productId: 'prod-1', quantity: 10 }],
          },
          'user-1',
          1,
        );

        await expect(promise).rejects.toThrow(
          /se dividió en 3 facturas y solo se emitieron 1 \(FVE1225\)/,
        );
        expect(dataicoClient.post).toHaveBeenCalledTimes(2);
        // Only the first invoice's stock left the store.
        expect(inventoryService.createMovement).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('findAll', () => {
    let listQueryBuilder: {
      orderBy: jest.Mock;
      andWhere: jest.Mock;
      skip: jest.Mock;
      take: jest.Mock;
      getManyAndCount: jest.Mock;
    };

    beforeEach(() => {
      listQueryBuilder = {
        orderBy: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      };
      invoicesRepository.createQueryBuilder.mockReturnValue(listQueryBuilder);
    });

    it('returns the requested page, newest first, with meta built from the total count', async () => {
      listQueryBuilder.getManyAndCount.mockResolvedValue([
        [
          {
            id: 'inv-1',
            prefix: 'FVE',
            number: 1225,
            createdAt: new Date(),
            requestPayload: null,
          } as Invoice,
        ],
        41,
      ]);

      const result = await service.findAll({ page: 3, limit: 20 });

      expect(result.data).toHaveLength(1);
      expect(result.meta).toEqual({
        total: 41,
        page: 3,
        limit: 20,
        totalPages: 3,
      });
      expect(listQueryBuilder.orderBy).toHaveBeenCalledWith(
        'invoice.createdAt',
        'DESC',
      );
      expect(listQueryBuilder.skip).toHaveBeenCalledWith(40);
      expect(listQueryBuilder.take).toHaveBeenCalledWith(20);
      expect(listQueryBuilder.andWhere).not.toHaveBeenCalled();
    });

    it('searches the customer name word by word, never the identification', async () => {
      await service.findAll({ page: 1, limit: 20, search: 'acme sas' });

      const [where, params] = listQueryBuilder.andWhere.mock.calls[0] as [
        string,
        Record<string, string>,
      ];
      expect(where).toContain('invoice.customerCompanyName');
      expect(where).toContain('invoice.customerFirstName');
      expect(where).not.toContain('invoice.customerIdentification');
      expect(params).toEqual({ search0: '%acme%' });
      expect(listQueryBuilder.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('ILIKE :search1'),
        { search1: '%sas%' },
      );
    });

    it('treats digits as an invoice number prefix, lowest number first', async () => {
      await service.findAll({ page: 1, limit: 20, search: ' 12 ' });

      expect(listQueryBuilder.andWhere).toHaveBeenCalledTimes(1);
      expect(listQueryBuilder.andWhere).toHaveBeenCalledWith(
        'CAST(invoice.number AS TEXT) LIKE :numberPrefix',
        { numberPrefix: '12%' },
      );
      expect(listQueryBuilder.orderBy).toHaveBeenLastCalledWith(
        'invoice.number',
        'ASC',
      );
    });

    it('also narrows by prefix when the number is typed with it', async () => {
      await service.findAll({ page: 1, limit: 20, search: 'fe-12' });

      expect(listQueryBuilder.andWhere).toHaveBeenCalledWith(
        'CAST(invoice.number AS TEXT) LIKE :numberPrefix',
        { numberPrefix: '12%' },
      );
      expect(listQueryBuilder.andWhere).toHaveBeenCalledWith(
        'UPPER(invoice.prefix) = :prefix',
        { prefix: 'FE' },
      );
    });

    it('escapes LIKE wildcards in the search term', async () => {
      await service.findAll({ page: 1, limit: 20, search: '50%_off' });

      expect(listQueryBuilder.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('ILIKE :search0'),
        { search0: '%50\\%\\_off%' },
      );
    });
  });

  describe('getTicket', () => {
    it('builds the ticket from the invoice and the resolution it was numbered under', async () => {
      resolutionsService.findByNumber.mockResolvedValue({
        startDate: '2019-01-19',
        endDate: '2030-01-19',
        rangeStart: 1,
        rangeEnd: 1900000000,
      });
      invoicesRepository.findOne.mockResolvedValue({
        id: 'inv-1',
        number: 1789500028,
        prefix: 'FEE',
        dataicoNumber: 'FEE1789500028',
        resolutionNumber: '18760000001',
        customerIdentificationType: 'CC',
        customerIdentification: '79456123',
        customerEmail: 'c@example.com',
        issueDate: '2026-09-21',
        paymentDate: '2026-09-21',
        totalAmount: 172550,
        dianStatus: null,
        cufe: null,
        qrCode: null,
        requestPayload: null,
        responsePayload: null,
        createdAt: new Date('2026-09-21T18:03:48.000Z'),
      });

      const ticket = await service.getTicket('inv-1');

      expect(resolutionsService.findByNumber).toHaveBeenCalledWith(
        'FEE',
        '18760000001',
      );
      expect(ticket.authorization?.rangeEnd).toBe(1900000000);
    });

    it('404s when the invoice does not exist', async () => {
      invoicesRepository.findOne.mockResolvedValue(null);

      await expect(service.getTicket('nope')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('findOne', () => {
    it('throws NotFoundException when the invoice does not exist', async () => {
      invoicesRepository.findOne.mockResolvedValue(null);
      await expect(service.findOne('missing')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('resend', () => {
    const existingInvoice = {
      id: 'inv-1',
      dataicoUuid: 'dataico-uuid-1',
      dataicoNumber: 'FVE1225',
      createdAt: new Date(),
    } as unknown as Invoice;

    it('rejects when the invoice has no Dataico uuid on file', async () => {
      invoicesRepository.findOne.mockResolvedValue({
        ...existingInvoice,
        dataicoUuid: null,
      });

      await expect(service.resend('inv-1', {})).rejects.toThrow(
        BadRequestException,
      );
      expect(dataicoClient.put).not.toHaveBeenCalled();
    });

    it('rejects an invoice the DIAN already accepted', async () => {
      invoicesRepository.findOne.mockResolvedValue({
        ...existingInvoice,
        dianStatus: 'DIAN_ACEPTADO',
      });

      await expect(service.resend('inv-1', {})).rejects.toThrow(
        BadRequestException,
      );
      expect(dataicoClient.put).not.toHaveBeenCalled();
    });

    it('PUTs to /invoices/{dataicoUuid} with the confirmed actions-only body', async () => {
      invoicesRepository.findOne.mockResolvedValue({ ...existingInvoice });
      invoicesRepository.save.mockImplementation((entity: Partial<Invoice>) =>
        Promise.resolve(entity as Invoice),
      );
      dataicoClient.put.mockResolvedValue({
        dian_status: 'DIAN_ACEPTADO',
        cufe: 'new-cufe',
      });

      dataicoConfig.sendEmail = true;

      await service.resend('inv-1', { sendDian: true, sendEmail: true });

      expect(dataicoClient.put).toHaveBeenCalledWith(
        '/invoices/dataico-uuid-1',
        { actions: { send_dian: true, send_email: true } },
      );
    });

    it('keeps the stored status, PDF and payload when Dataico leaves them out of its answer', async () => {
      invoicesRepository.findOne.mockResolvedValue({
        ...existingInvoice,
        dianStatus: 'DIAN_RECHAZADO',
        pdfUrl: 'https://pdf',
        responsePayload: { dian_status: 'DIAN_RECHAZADO', customer: { a: 1 } },
      });
      invoicesRepository.save.mockImplementation((entity: Partial<Invoice>) =>
        Promise.resolve(entity as Invoice),
      );
      dataicoClient.put.mockResolvedValue({
        dian_status: null,
        email_status: 'ENVIADO',
      });

      await service.resend('inv-1', {});

      const saved = invoicesRepository.save.mock.calls[0][0] as Invoice;
      expect(saved.dianStatus).toBe('DIAN_RECHAZADO');
      expect(saved.pdfUrl).toBe('https://pdf');
      expect(saved.dataicoNumber).toBe('FVE1225');
      expect(saved.dataicoUuid).toBe('dataico-uuid-1');
      expect(saved.emailStatus).toBe('ENVIADO');
      expect(saved.responsePayload).toEqual({
        dian_status: 'DIAN_RECHAZADO',
        customer: { a: 1 },
        email_status: 'ENVIADO',
      });
    });

    it('reads the answer from inside its `invoice` wrapper', async () => {
      invoicesRepository.findOne.mockResolvedValue({
        ...existingInvoice,
        dianStatus: null,
        responsePayload: null,
      });
      invoicesRepository.save.mockImplementation((entity: Partial<Invoice>) =>
        Promise.resolve(entity as Invoice),
      );
      dataicoClient.put.mockResolvedValue({
        invoice: {
          number: 'FVE1225',
          dian_status: 'DIAN_ACEPTADO',
          pdf_url: 'https://pdf',
          xml: '<xml/>',
        },
      });

      await service.resend('inv-1', {});

      const saved = invoicesRepository.save.mock.calls[0][0] as Invoice;
      expect(saved.dianStatus).toBe('DIAN_ACEPTADO');
      expect(saved.pdfUrl).toBe('https://pdf');
      expect(saved.responsePayload).toEqual({
        number: 'FVE1225',
        dian_status: 'DIAN_ACEPTADO',
        pdf_url: 'https://pdf',
      });
    });

    describe('DATAICO_SEND_* switches act as a ceiling', () => {
      beforeEach(() => {
        invoicesRepository.findOne.mockResolvedValue({ ...existingInvoice });
        invoicesRepository.save.mockImplementation((entity: Partial<Invoice>) =>
          Promise.resolve(entity as Invoice),
        );
        dataicoClient.put.mockResolvedValue({ dian_status: 'X' });
      });

      it('never submits to the DIAN or emails while both switches are off, even if the request asks to', async () => {
        dataicoConfig.sendDian = false;
        dataicoConfig.sendEmail = false;

        await service.resend('inv-1', { sendDian: true, sendEmail: true });

        expect(dataicoClient.put).toHaveBeenCalledWith(
          '/invoices/dataico-uuid-1',
          { actions: { send_dian: false, send_email: false } },
        );
      });

      it('with the DIAN switch on, a resend defaults to submitting (the usual reason to resend)', async () => {
        dataicoConfig.sendDian = true;

        await service.resend('inv-1', {});

        expect(dataicoClient.put).toHaveBeenCalledWith(
          '/invoices/dataico-uuid-1',
          { actions: { send_dian: true, send_email: false } },
        );
      });

      it('a switch that is on still lets the request opt out', async () => {
        dataicoConfig.sendDian = true;

        await service.resend('inv-1', { sendDian: false });

        expect(dataicoClient.put).toHaveBeenCalledWith(
          '/invoices/dataico-uuid-1',
          { actions: { send_dian: false, send_email: false } },
        );
      });
    });

    it('updates the existing row in place rather than creating a new one', async () => {
      invoicesRepository.findOne.mockResolvedValue({ ...existingInvoice });
      invoicesRepository.save.mockImplementation((entity: Partial<Invoice>) =>
        Promise.resolve(entity as Invoice),
      );
      dataicoClient.put.mockResolvedValue({ dian_status: 'DIAN_ACEPTADO' });

      await service.resend('inv-1', {});

      expect(invoicesRepository.create).not.toHaveBeenCalled();
      const saved = invoicesRepository.save.mock.calls[0][0] as Invoice;
      expect(saved.id).toBe('inv-1');
      expect(saved.dianStatus).toBe('DIAN_ACEPTADO');
    });
  });

  describe('refreshStatus', () => {
    it('rejects when the invoice has no Dataico number on file', async () => {
      invoicesRepository.findOne.mockResolvedValue({
        id: 'inv-1',
        dataicoNumber: null,
      });

      await expect(service.refreshStatus('inv-1')).rejects.toThrow(
        BadRequestException,
      );
      expect(dataicoClient.get).not.toHaveBeenCalled();
    });

    it('queries /invoices?number= using the stored dataicoNumber', async () => {
      invoicesRepository.findOne.mockResolvedValue({
        id: 'inv-1',
        dataicoNumber: 'FVE1225',
        createdAt: new Date(),
      });
      invoicesRepository.save.mockImplementation((entity: Partial<Invoice>) =>
        Promise.resolve(entity as Invoice),
      );
      dataicoClient.get.mockResolvedValue({ dian_status: 'DIAN_ACEPTADO' });

      await service.refreshStatus('inv-1');

      expect(dataicoClient.get).toHaveBeenCalledWith(
        '/invoices?number=FVE1225',
      );
    });

    it('reads the query answer from inside its `invoice` wrapper', async () => {
      invoicesRepository.findOne.mockResolvedValue({
        id: 'inv-1',
        dataicoNumber: 'FVE1225',
        dianStatus: null,
        dataicoUuid: null,
        responsePayload: null,
        createdAt: new Date(),
      });
      invoicesRepository.save.mockImplementation((entity: Partial<Invoice>) =>
        Promise.resolve(entity as Invoice),
      );
      dataicoClient.get.mockResolvedValue({
        invoice: {
          number: 'FVE1225',
          dian_status: 'DIAN_ACEPTADO',
          uuid: 'dataico-uuid-1',
        },
      });

      await service.refreshStatus('inv-1');

      const saved = invoicesRepository.save.mock.calls[0][0] as Invoice;
      expect(saved.dianStatus).toBe('DIAN_ACEPTADO');
      expect(saved.dataicoUuid).toBe('dataico-uuid-1');
    });

    it('updates the status Dataico reports without wiping the rest', async () => {
      invoicesRepository.findOne.mockResolvedValue({
        id: 'inv-1',
        dataicoNumber: 'FVE1225',
        dianStatus: 'DIAN_PENDIENTE',
        cufe: 'stored-cufe',
        responsePayload: null,
        createdAt: new Date(),
      });
      invoicesRepository.save.mockImplementation((entity: Partial<Invoice>) =>
        Promise.resolve(entity as Invoice),
      );
      dataicoClient.get.mockResolvedValue({ dian_status: 'DIAN_ACEPTADO' });

      await service.refreshStatus('inv-1');

      const saved = invoicesRepository.save.mock.calls[0][0] as Invoice;
      expect(saved.dianStatus).toBe('DIAN_ACEPTADO');
      expect(saved.cufe).toBe('stored-cufe');
      expect(saved.dataicoNumber).toBe('FVE1225');
    });
  });
});
