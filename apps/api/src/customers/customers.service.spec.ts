import { ConflictException, NotFoundException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { QueryFailedError } from 'typeorm';
import { getStoreDayRangeUtc } from '../common/utils/store-date.util';
import type { Invoice } from '../invoicing/invoices/entities/invoice.entity';
import type { Quotation } from '../quotations/entities/quotation.entity';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { Customer } from './entities/customer.entity';
import { LegacyCustomer } from './entities/legacy-customer.entity';
import { CustomersService } from './customers.service';

describe('CustomersService', () => {
  let service: CustomersService;
  let repository: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
    softRemove: jest.Mock;
  };
  let invoicesRepository: { createQueryBuilder: jest.Mock };
  let quotationsRepository: { createQueryBuilder: jest.Mock };
  let legacyCustomersRepository: { findOne: jest.Mock; delete: jest.Mock };
  let invoiceQueryBuilder: {
    where: jest.Mock;
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    getMany: jest.Mock;
  };
  let quotationQueryBuilder: {
    where: jest.Mock;
    andWhere: jest.Mock;
    leftJoinAndSelect: jest.Mock;
    orderBy: jest.Mock;
    getMany: jest.Mock;
  };

  const baseDto: CreateCustomerDto = {
    identificationType: 'NIT',
    identification: '830033494',
    partyType: 'PERSONA_JURIDICA',
    companyName: 'ACME SAS',
    email: 'billing@acme.com',
  };

  const existingCustomer: Customer = {
    id: 'cust-1',
    identificationType: 'NIT',
    identification: '830033494',
    identificationDv: null,
    partyType: 'PERSONA_JURIDICA',
    companyName: 'ACME SAS',
    firstName: null,
    familyName: null,
    taxLevelCode: null,
    regimen: null,
    countryCode: 'CO',
    department: null,
    city: null,
    addressLine: null,
    email: 'billing@acme.com',
    phone: null,
    workshop: null,
    responsableIva: false,
    createdBy: null,
    updatedBy: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null,
  };

  beforeEach(() => {
    repository = {
      create: jest.fn((entity: Partial<Customer>) => entity as Customer),
      save: jest.fn((entity: Partial<Customer>) =>
        Promise.resolve({
          ...entity,
          id: entity.id ?? 'cust-new',
          createdAt: entity.createdAt ?? new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-02T00:00:00.000Z'),
        } as Customer),
      ),
      findOne: jest.fn(),
      createQueryBuilder: jest.fn(),
      softRemove: jest.fn().mockResolvedValue(undefined),
    };

    invoiceQueryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    };
    invoicesRepository = {
      createQueryBuilder: jest.fn(() => invoiceQueryBuilder),
    };

    quotationQueryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    };
    quotationsRepository = {
      createQueryBuilder: jest.fn(() => quotationQueryBuilder),
    };

    legacyCustomersRepository = {
      findOne: jest.fn(),
      delete: jest.fn().mockResolvedValue(undefined),
    };

    service = new CustomersService(
      repository as unknown as Repository<Customer>,
      invoicesRepository as unknown as Repository<Invoice>,
      quotationsRepository as unknown as Repository<Quotation>,
      legacyCustomersRepository as unknown as Repository<LegacyCustomer>,
    );
  });

  describe('create', () => {
    it('creates a customer when the identification is not already in use', async () => {
      repository.findOne.mockResolvedValue(null);

      const result = await service.create(baseDto, 'user-1');

      // Uniqueness is on the number alone, regardless of document type.
      expect(repository.findOne).toHaveBeenCalledWith({
        where: { identification: '830033494' },
      });
      expect(repository.save).toHaveBeenCalled();
      expect(result.identification).toBe('830033494');
      expect(result.companyName).toBe('ACME SAS');
    });

    it("removes the customer from the old system's list once created", async () => {
      repository.findOne.mockResolvedValue(null);

      await service.create(baseDto, 'user-1');

      expect(legacyCustomersRepository.delete).toHaveBeenCalledWith({
        identification: '830033494',
      });
    });

    it('rejects with ConflictException when the app-level pre-check finds a duplicate', async () => {
      repository.findOne.mockResolvedValue(existingCustomer);

      await expect(service.create(baseDto, 'user-1')).rejects.toThrow(
        ConflictException,
      );
      expect(repository.save).not.toHaveBeenCalled();
      expect(legacyCustomersRepository.delete).not.toHaveBeenCalled();
    });

    it('maps a DB-level unique violation to ConflictException as a race-condition safety net', async () => {
      repository.findOne.mockResolvedValue(null);
      repository.save.mockRejectedValue(
        new QueryFailedError('INSERT INTO customers ...', [], {
          code: '23505',
        } as unknown as Error),
      );

      await expect(service.create(baseDto, 'user-1')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('findLegacy', () => {
    it('returns the old-system customer in the DIAN lookup shape', async () => {
      legacyCustomersRepository.findOne.mockResolvedValue({
        id: 'legacy-1',
        identificationType: 'CC',
        identification: '1085000001',
        companyName: null,
        firstName: 'JUAN CARLOS',
        familyName: 'PÉREZ',
        secondLastName: 'GÓMEZ',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      } satisfies LegacyCustomer);

      const result = await service.findLegacy('1085000001');

      expect(legacyCustomersRepository.findOne).toHaveBeenCalledWith({
        where: { identification: '1085000001' },
      });
      expect(result).toEqual({
        identification: '1085000001',
        identificationType: 'CC',
        companyName: undefined,
        firstName: 'JUAN CARLOS',
        familyName: 'PÉREZ',
        secondLastName: 'GÓMEZ',
      });
    });

    it('throws NotFoundException when the number is not in the list', async () => {
      legacyCustomersRepository.findOne.mockResolvedValue(null);

      await expect(service.findLegacy('123')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('findAll', () => {
    it('matches the search word by word, so first name plus surname finds the customer', async () => {
      const qb = {
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      };
      repository.createQueryBuilder.mockReturnValue(qb);

      await service.findAll({
        page: 1,
        limit: 20,
        search: '  javier  cantuca ',
      });

      expect(qb.andWhere).toHaveBeenCalledTimes(2);
      expect(qb.andWhere).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('customer.firstName'),
        { search0: '%javier%' },
      );
      expect(qb.andWhere).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('customer.familyName'),
        { search1: '%cantuca%' },
      );
    });

    it('also matches the search against the taller', async () => {
      const qb = {
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      };
      repository.createQueryBuilder.mockReturnValue(qb);

      await service.findAll({ page: 1, limit: 20, search: 'pepito' });

      expect(qb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('customer.workshop'),
        { search0: '%pepito%' },
      );
    });
  });

  describe('findOne', () => {
    it('throws NotFoundException when the customer does not exist', async () => {
      repository.findOne.mockResolvedValue(null);

      await expect(service.findOne('missing-id')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns the customer entity when found', async () => {
      repository.findOne.mockResolvedValue(existingCustomer);

      const result = await service.findOne('cust-1');

      expect(result).toBe(existingCustomer);
    });
  });

  describe('update', () => {
    it('applies only the provided fields and leaves the rest untouched', async () => {
      repository.findOne.mockResolvedValue({ ...existingCustomer });

      const dto: UpdateCustomerDto = { phone: '3001234567' };
      const result = await service.update('cust-1', dto, 'user-2');

      expect(result.phone).toBe('3001234567');
      expect(result.identification).toBe(existingCustomer.identification);
      expect(result.companyName).toBe(existingCustomer.companyName);
      expect(result.email).toBe(existingCustomer.email);
      // The identification number was untouched, so no duplicate lookup runs.
      expect(repository.findOne).toHaveBeenCalledTimes(1);
    });

    it('sets the taller and clears it back to null when sent empty', async () => {
      repository.findOne.mockResolvedValue({ ...existingCustomer });

      const withWorkshop = await service.update(
        'cust-1',
        { workshop: 'TALLER DE PEPITO PEREZ' },
        'user-2',
      );
      expect(withWorkshop.workshop).toBe('TALLER DE PEPITO PEREZ');

      repository.findOne.mockResolvedValue({
        ...existingCustomer,
        workshop: 'TALLER DE PEPITO PEREZ',
      });
      const cleared = await service.update(
        'cust-1',
        { workshop: '' },
        'user-2',
      );
      expect(cleared.workshop).toBeNull();
    });

    it('clears a régimen back to null when sent empty', async () => {
      repository.findOne.mockResolvedValue({
        ...existingCustomer,
        regimen: 'wilber vallejo',
      });

      const cleared = await service.update('cust-1', { regimen: '' }, 'user-2');

      expect(cleared.regimen).toBeNull();
    });

    it('rejects with ConflictException when changing identification collides with another customer', async () => {
      repository.findOne
        .mockResolvedValueOnce({ ...existingCustomer })
        .mockResolvedValueOnce({ ...existingCustomer, id: 'other-customer' });

      const dto: UpdateCustomerDto = { identification: '900111222' };

      await expect(service.update('cust-1', dto, 'user-2')).rejects.toThrow(
        ConflictException,
      );
      expect(repository.save).not.toHaveBeenCalled();
    });

    it('does not look up duplicates when only the document type changes', async () => {
      repository.findOne.mockResolvedValue({ ...existingCustomer });

      const dto: UpdateCustomerDto = { identificationType: 'CC' };
      const result = await service.update('cust-1', dto, 'user-2');

      expect(result.identificationType).toBe('CC');
      expect(repository.findOne).toHaveBeenCalledTimes(1);
    });
  });

  describe('remove', () => {
    it('throws NotFoundException when the customer does not exist', async () => {
      repository.findOne.mockResolvedValue(null);

      await expect(service.remove('missing-id')).rejects.toThrow(
        NotFoundException,
      );
      expect(repository.softRemove).not.toHaveBeenCalled();
    });

    it('soft-removes the customer when it exists', async () => {
      repository.findOne.mockResolvedValue({ ...existingCustomer });

      await service.remove('cust-1');

      expect(repository.softRemove).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cust-1' }),
      );
    });
  });

  describe('getHistory', () => {
    it('throws NotFoundException when the customer does not exist', async () => {
      repository.findOne.mockResolvedValue(null);

      await expect(service.getHistory('missing-id', {})).rejects.toThrow(
        NotFoundException,
      );
      expect(invoicesRepository.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('matches invoices and quotations by the identification pair', async () => {
      repository.findOne.mockResolvedValue({ ...existingCustomer });

      await service.getHistory('cust-1', {});

      expect(invoiceQueryBuilder.where).toHaveBeenCalledWith(
        'invoice.customerIdentificationType = :type',
        { type: 'NIT' },
      );
      expect(invoiceQueryBuilder.andWhere).toHaveBeenCalledWith(
        'invoice.customerIdentification = :identification',
        { identification: '830033494' },
      );
      expect(quotationQueryBuilder.where).toHaveBeenCalledWith(
        'quotation.customerIdentificationType = :type',
        { type: 'NIT' },
      );
      expect(quotationQueryBuilder.andWhere).toHaveBeenCalledWith(
        'quotation.customerIdentification = :identification',
        { identification: '830033494' },
      );
    });

    it('does not apply date filters when none are given', async () => {
      repository.findOne.mockResolvedValue({ ...existingCustomer });

      await service.getHistory('cust-1', {});

      // Only the two identification-matching calls, no date filters.
      expect(invoiceQueryBuilder.andWhere).toHaveBeenCalledTimes(1);
      expect(quotationQueryBuilder.andWhere).toHaveBeenCalledTimes(1);
    });

    it('applies the from/to range to both invoices (plain dates) and quotations (store-day range)', async () => {
      repository.findOne.mockResolvedValue({ ...existingCustomer });

      await service.getHistory('cust-1', {
        from: '2026-01-01',
        to: '2026-01-31',
      });

      expect(invoiceQueryBuilder.andWhere).toHaveBeenCalledWith(
        'invoice.issueDate >= :from',
        { from: '2026-01-01' },
      );
      expect(invoiceQueryBuilder.andWhere).toHaveBeenCalledWith(
        'invoice.issueDate <= :to',
        { to: '2026-01-31' },
      );
      expect(quotationQueryBuilder.andWhere).toHaveBeenCalledWith(
        'quotation.createdAt >= :from',
        { from: getStoreDayRangeUtc('2026-01-01').start },
      );
      expect(quotationQueryBuilder.andWhere).toHaveBeenCalledWith(
        'quotation.createdAt < :to',
        { to: getStoreDayRangeUtc('2026-01-31').end },
      );
    });

    it('maps the query results into response DTOs', async () => {
      repository.findOne.mockResolvedValue({ ...existingCustomer });
      invoiceQueryBuilder.getMany.mockResolvedValue([
        {
          id: 'inv-1',
          number: 1,
          prefix: 'FE',
          dataicoNumber: null,
          customerIdentification: '830033494',
          customerCompanyName: 'ACME SAS',
          issueDate: '2026-01-15',
          dianStatus: 'ACCEPTED',
          cufe: 'cufe-1',
          xmlUrl: null,
          pdfUrl: null,
          dianMessages: null,
          totalAmount: 100000,
          createdAt: new Date('2026-01-15T10:00:00.000Z'),
        },
      ]);
      quotationQueryBuilder.getMany.mockResolvedValue([
        {
          id: 'q-1',
          number: 1,
          customerIdentificationType: 'NIT',
          customerIdentification: '830033494',
          customerIdentificationDv: null,
          customerPartyType: 'PERSONA_JURIDICA',
          customerTaxLevelCode: 'COMUN',
          customerRegimen: null,
          customerCompanyName: 'ACME SAS',
          customerFirstName: null,
          customerFamilyName: null,
          customerCountryCode: 'CO',
          customerDepartment: '11',
          customerCity: '001',
          customerAddressLine: 'CL 1 # 2-3',
          customerEmail: 'billing@acme.com',
          customerPhone: null,
          notes: null,
          totalAmount: 50000,
          invoicedAt: null,
          invoice: null,
          cancelledAt: null,
          createdAt: new Date('2026-01-10T10:00:00.000Z'),
          updatedAt: new Date('2026-01-12T10:00:00.000Z'),
        },
      ]);

      const result = await service.getHistory('cust-1', {});

      expect(result.invoices).toHaveLength(1);
      expect(result.invoices[0].id).toBe('inv-1');
      expect(result.quotations).toHaveLength(1);
      expect(result.quotations[0].id).toBe('q-1');
      expect(result.quotations[0].status).toBe('open');
    });
  });
});
