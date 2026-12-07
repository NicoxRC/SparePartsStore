import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DianResolutionDocumentType } from '../../common/enums/dian-resolution-document-type.enum';
import { PaginatedResponseDto } from '../../common/dto/paginated-response.dto';
import {
  computeLineAmounts,
  round,
  CUSTOM_LINE_SKU,
  resolveTaxRate,
  STANDARD_TAX_RATE,
} from '../../common/utils/invoice-math.util';
import { assertLineKind } from '../../common/utils/custom-line.util';
import { andWhereEveryWord } from '../../common/utils/search.util';
import { withNumberingLock } from '../../common/utils/numbering-lock.util';
import { getStoreToday } from '../../common/utils/store-date.util';
import { CashRegisterService } from '../../cash-register/cash-register.service';
import { CreateMovementDto } from '../../inventory/dto/create-movement.dto';
import { InventoryService } from '../../inventory/inventory.service';
import { Product } from '../../products/entities/product.entity';
import { ProductsService } from '../../products/products.service';
import { DataicoClientService } from '../dataico/dataico-client.service';
import { DataicoConfig } from '../dataico/dataico.config';
import { toDataicoDate } from '../dataico/dataico-date.util';
import { ResolutionsService } from '../resolutions/resolutions.service';
import {
  isFinalConsumer,
  splitFinalConsumerItems,
} from './final-consumer.util';
import { buildInvoiceTicket } from './invoice-ticket.util';
import { InvoiceTicketDto } from './dto/invoice-ticket.dto';
import { ELECTRONIC_SUBTYPE } from '../resolutions/resolution.constants';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { InvoiceResponseDto } from './dto/invoice-response.dto';
import { QueryInvoicesDto } from './dto/query-invoices.dto';
import { ResendInvoiceDto } from './dto/resend-invoice.dto';
import { Invoice } from './entities/invoice.entity';
import { toDataicoRegimen } from './customer-regimen.util';
import { MIXED_PAYMENT, resolveMixedShare } from './mixed-payment.util';

/** Dataico's confirmed "Envío Factura" success response, minus `xml` (see Invoice entity). */
interface DataicoInvoiceResponse {
  number?: string;
  dian_status?: string;
  customer_status?: string;
  email_status?: string;
  cufe?: string;
  uuid?: string;
  xml_url?: string;
  pdf_url?: string;
  qrcode?: string;
  dian_messages?: string[];
  xml?: string;
  [key: string]: unknown;
}

/**
 * What Dataico expects in an item's `tax_base`. It is NOT the taxable amount
 * in pesos: Dataico validates it between 1 and 100 (sending a real base got
 * "El numero '121849' tiene que estar entre 1 y 100"), and the shared
 * reference example sends 100 on every item while its `tax_amount` is the
 * real 19% of price x quantity. So 100 (the whole line is taxable) always;
 * the actual amounts travel in `price`, `quantity` and `tax_amount`.
 */
const DATAICO_TAX_BASE = 100;

interface ResolvedItem {
  /** null for a one-off line typed on the sale (not a catalog product). */
  product: Product | null;
  sku: string;
  description: string;
  quantity: number;
  taxRate: number;
  /** Already net of any per-line discount — see resolveItems(). */
  unitPrice: number;
  taxBase: number;
  taxAmount: number;
  /** What the customer pays for the line (IVA included, after discount). */
  total: number;
}

/** An invoice the DIAN already accepted is final — never resent. */
const DIAN_ACCEPTED = 'DIAN_ACEPTADO';

/** Drops the `null`/`undefined` entries, so they can't overwrite stored values. */
function withoutEmptyValues<T extends object>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([, value]) => value !== null && value !== undefined,
    ),
  ) as Partial<T>;
}

@Injectable()
export class InvoicesService {
  constructor(
    @InjectRepository(Invoice)
    private readonly invoicesRepository: Repository<Invoice>,
    private readonly dataicoClient: DataicoClientService,
    private readonly dataicoConfig: DataicoConfig,
    private readonly resolutionsService: ResolutionsService,
    private readonly productsService: ProductsService,
    private readonly inventoryService: InventoryService,
    private readonly cashRegisterService: CashRegisterService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Sends the sale to Dataico and returns every invoice it produced — always
   * one, except for a "Consumidor final" sale over
   * FINAL_CONSUMER_INVOICE_CAP, which is split into several invoices of at
   * most that amount (see splitFinalConsumerItems()). Each piece is a full,
   * separate invoice with its own number. If one of them fails after others
   * already went out, those can't be un-sent: the error says which were
   * issued, and the rest of the sale was NOT invoiced (nor its stock moved).
   *
   * `skipInventoryEffects` is internal-only — never set by the public
   * controller. QuotationsService.invoice() sets it when converting an
   * already-decremented quotation into an invoice: the stock for those
   * items left the store when the quotation itself was created/edited,
   * so both the sufficiency check AND the decrement below would be wrong
   * to run a second time here (by now `product.stock` no longer includes
   * those reserved units at all, so a plain sufficiency check would fail
   * a perfectly legitimate sale).
   */
  async create(
    dto: CreateInvoiceDto,
    createdById: string,
    cashRegisterNumber: number,
    options: { skipInventoryEffects?: boolean } = {},
  ): Promise<InvoiceResponseDto[]> {
    const isMixed = dto.paymentMeans === MIXED_PAYMENT;
    if (!isMixed && dto.cashAmount !== undefined) {
      throw new BadRequestException(
        'El monto en efectivo solo aplica al pago mixto.',
      );
    }

    if (!isFinalConsumer(dto.customerIdentification)) {
      if (isMixed) {
        this.assertMixedPayment(
          dto,
          await this.resolveItems(dto, options.skipInventoryEffects),
        );
      }
      return [
        await this.createOneLocked(
          dto,
          createdById,
          cashRegisterNumber,
          options,
          dto.cashAmount,
        ),
      ];
    }

    // Resolving the whole sale first also checks stock for all of it before
    // the first invoice goes out, not group by group.
    const resolved = await this.resolveItems(dto, options.skipInventoryEffects);
    if (isMixed) this.assertMixedPayment(dto, resolved);
    const groups = splitFinalConsumerItems(
      dto.items.map((item, index) => ({ item, total: resolved[index].total })),
    );

    // A mixed sale's cash goes to the first invoices until it runs out;
    // the rest of the sale is transfer.
    let cashLeft = dto.cashAmount;
    const invoices: InvoiceResponseDto[] = [];
    for (const items of groups) {
      try {
        const invoice = await this.createOneLocked(
          { ...dto, items },
          createdById,
          cashRegisterNumber,
          options,
          cashLeft,
        );
        invoices.push(invoice);
        if (cashLeft !== undefined) {
          cashLeft = round(
            cashLeft - Math.min(invoice.totalAmount, Math.max(0, cashLeft)),
          );
        }
      } catch (error) {
        if (invoices.length === 0) throw error;
        throw this.partialSplitError(invoices, groups.length, error);
      }
    }
    return invoices;
  }

  /** A mixed payment needs a cash part that leaves something to transfer. */
  private assertMixedPayment(
    dto: CreateInvoiceDto,
    items: ResolvedItem[],
  ): void {
    if (dto.paymentMeansType !== 'DEBITO') {
      throw new BadRequestException('El pago mixto solo puede ser de contado.');
    }
    const total = round(items.reduce((sum, item) => sum + item.total, 0));
    if (dto.cashAmount === undefined || dto.cashAmount >= total) {
      throw new BadRequestException(
        'En el pago mixto indica cuánto se pagó en efectivo: debe ser mayor que cero y menor que el total de la venta.',
      );
    }
  }

  /** createOne() under the invoice numbering lock — see withNumberingLock(). */
  private createOneLocked(
    dto: CreateInvoiceDto,
    createdById: string,
    cashRegisterNumber: number,
    options: { skipInventoryEffects?: boolean },
    cashAvailable?: number,
  ): Promise<InvoiceResponseDto> {
    return withNumberingLock(this.invoicesRepository.manager, 'invoices', () =>
      this.createOne(
        dto,
        createdById,
        cashRegisterNumber,
        options,
        cashAvailable,
      ),
    );
  }

  /**
   * One invoice to Dataico. `create()` calls it once per invoice — just once
   * unless a "Consumidor final" sale has to be split. `cashAvailable` is
   * the mixed payment's cash not yet used by an earlier invoice of the sale.
   */
  private async createOne(
    dto: CreateInvoiceDto,
    createdById: string,
    cashRegisterNumber: number,
    options: { skipInventoryEffects?: boolean },
    cashAvailable?: number,
  ): Promise<InvoiceResponseDto> {
    const cashRegister =
      await this.cashRegisterService.assertOpenToday(cashRegisterNumber);

    // The subtype filter is explicit, not incidental: findActiveForDocumentType()
    // picks whichever matching row was created most recently, so without it a
    // row with another subtype (the column is a free string, not an enum)
    // could silently become "the" active one for standard invoicing.
    const resolution = await this.resolutionsService.findActiveForDocumentType(
      DianResolutionDocumentType.INVOICE,
      ELECTRONIC_SUBTYPE,
    );
    if (!resolution) {
      throw new BadRequestException(
        'No hay una resolución DIAN de factura electrónica asociada. Asocia una en Resoluciones DIAN antes de facturar.',
      );
    }

    const items = await this.resolveItems(dto, options.skipInventoryEffects);

    // "Todos son para el mismo día" — issueDate is never client-supplied,
    // it's always the store's current local (Bogotá) day, the same day
    // gated by the open cash register (see assertOpenToday() above).
    const issueDate = getStoreToday();
    // Only relevant when paying on credit — otherwise it's the same day.
    const paymentDate = dto.paymentDate ?? issueDate;
    const number = await this.resolveNextNumber(resolution.prefix);
    const totalAmount = round(
      items.reduce((sum, item) => sum + item.taxBase + item.taxAmount, 0),
    );
    // Dataico takes one payment_means: a mixed payment sends the larger part.
    const mixedShare =
      dto.paymentMeans === MIXED_PAYMENT
        ? resolveMixedShare(
            totalAmount,
            Math.min(totalAmount, Math.max(0, cashAvailable ?? 0)),
          )
        : null;

    const requestPayload = {
      actions: {
        send_dian: this.dataicoConfig.sendDian,
        send_email: this.dataicoConfig.sendEmail,
      },
      invoice: {
        env: 'PRODUCCION',
        dataico_account_id: this.dataicoConfig.accountId,
        operation: 'ESTANDAR',
        invoice_type_code: 'FACTURA_VENTA',
        issue_date: toDataicoDate(issueDate),
        order_reference: '',
        number,
        payment_means: mixedShare?.paymentMeans ?? dto.paymentMeans,
        payment_means_type: dto.paymentMeansType,
        payment_date: toDataicoDate(paymentDate),
        numbering: {
          resolution_number: resolution.resolutionNumber,
          prefix: resolution.prefix,
          flexible: true,
        },
        customer: {
          tax_level_code: dto.customerTaxLevelCode,
          regimen: toDataicoRegimen(dto.customerRegimen),
          party_type: dto.customerPartyType,
          party_identification_type: dto.customerIdentificationType,
          party_identification: dto.customerIdentification,
          country_code: dto.customerCountryCode,
          department: dto.customerDepartment,
          city: dto.customerCity,
          address_line: dto.customerAddressLine,
          email: dto.customerEmail,
          first_name: dto.customerFirstName ?? '',
          family_name: dto.customerFamilyName ?? '',
          company_name: dto.customerCompanyName ?? '',
        },
        items: items.map((item) => ({
          sku: item.sku,
          measuring_unit: '94',
          quantity: item.quantity,
          description: item.description,
          price: item.unitPrice,
          taxes: [
            {
              tax_category: 'IVA',
              tax_rate: item.taxRate,
              tax_base: DATAICO_TAX_BASE,
              tax_amount: item.taxAmount,
            },
          ],
          retentions: [],
        })),
        notes: dto.notes ?? [],
      },
    };

    const response = await this.dataicoClient.post<DataicoInvoiceResponse>(
      '/invoices',
      requestPayload,
    );

    // Only decrement stock once Dataico has actually accepted the invoice —
    // see the module-level note on known limitations if this step or the
    // save below fails after Dataico already succeeded. Skipped entirely
    // when converting a quotation — see create()'s docstring.
    if (!options.skipInventoryEffects) {
      for (const item of items) {
        // A one-off line has no product, so there is no stock to move.
        if (!item.product) continue;
        const movementDto: CreateMovementDto = {
          productId: item.product.id,
          quantity: -item.quantity,
          notes: `Venta - Factura ${resolution.prefix}${number}`,
        };
        await this.inventoryService.createMovement(movementDto, createdById);
      }
    }

    const invoice = this.invoicesRepository.create({
      number,
      prefix: resolution.prefix,
      resolutionNumber: resolution.resolutionNumber,
      customerIdentificationType: dto.customerIdentificationType,
      customerIdentification: dto.customerIdentification,
      customerCompanyName: dto.customerCompanyName ?? null,
      customerFirstName: dto.customerFirstName ?? null,
      customerFamilyName: dto.customerFamilyName ?? null,
      customerEmail: dto.customerEmail,
      issueDate,
      paymentDate,
      totalAmount,
      cashAmount: mixedShare?.cashAmount ?? null,
      requestPayload,
      cashRegister: { id: cashRegister.id } as Invoice['cashRegister'],
      createdBy: { id: createdById } as Invoice['createdBy'],
      ...this.mapDataicoResponse(response),
    });

    const saved = await this.invoicesRepository.save(invoice);
    return InvoiceResponseDto.fromEntity(saved);
  }

  async findAll(
    query: QueryInvoicesDto,
  ): Promise<PaginatedResponseDto<InvoiceResponseDto>> {
    const { page, limit } = query;

    const qb = this.invoicesRepository
      .createQueryBuilder('invoice')
      .orderBy('invoice.createdAt', 'DESC');

    // Same rule as quotations: an invoice number (digits, optionally with
    // its prefix, "FE12" / "FE-12" / "#12") is matched by its start, so "12"
    // lists 12, 120, 121… with 12 first. Anything else is the customer's
    // name, word by word. The identification is deliberately not searched:
    // a number typed there matched cédulas/NITs and buried the invoice.
    const numberSearch = /^#?([a-z]*)[-\s]?(\d+)$/i.exec(
      query.search?.trim() ?? '',
    );
    if (numberSearch) {
      const [, prefix, digits] = numberSearch;
      qb.andWhere('CAST(invoice.number AS TEXT) LIKE :numberPrefix', {
        numberPrefix: `${digits}%`,
      });
      if (prefix) {
        qb.andWhere('UPPER(invoice.prefix) = :prefix', {
          prefix: prefix.toUpperCase(),
        });
      }
      qb.orderBy('invoice.number', 'ASC');
    } else {
      andWhereEveryWord(
        qb,
        [
          'invoice.customerCompanyName',
          'invoice.customerFirstName',
          'invoice.customerFamilyName',
        ],
        query.search,
      );
    }

    const [invoices, total] = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return {
      data: invoices.map((invoice) => InvoiceResponseDto.fromEntity(invoice)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Everything the counter receipt (tirilla) of this invoice prints. */
  async getTicket(id: string): Promise<InvoiceTicketDto> {
    const invoice = await this.findOne(id);
    const resolution = await this.resolutionsService.findByNumber(
      invoice.prefix,
      invoice.resolutionNumber,
    );
    return buildInvoiceTicket(invoice, resolution);
  }

  async findOne(id: string): Promise<Invoice> {
    const invoice = await this.invoicesRepository.findOne({ where: { id } });
    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }
    return invoice;
  }

  /**
   * "Reenviar factura" — re-triggers an action (DIAN submission and/or
   * customer email) on an invoice that already exists in Dataico. This
   * does NOT create a new fiscal document; it's for recovering from a
   * failed DIAN submission or a failed email delivery on the SAME
   * invoice, identified by Dataico's own uuid (not our local id, not the
   * business number). Confirmed: `PUT /invoices/{dataico_uuid}` with just
   * `{ actions }` — see docs/phases/PHASE_10_INVOICING_STANDARD.md.
   */
  async resend(id: string, dto: ResendInvoiceDto): Promise<InvoiceResponseDto> {
    const invoice = await this.findOne(id);
    if (!invoice.dataicoUuid) {
      throw new BadRequestException(
        'Esta factura no tiene un uuid de Dataico registrado — no se puede reenviar.',
      );
    }
    if (invoice.dianStatus === DIAN_ACCEPTED) {
      throw new BadRequestException(
        'Esta factura ya fue aceptada por la DIAN — no se puede reenviar.',
      );
    }

    // The DATAICO_SEND_* switches are a ceiling: with one off, an explicit
    // `true` in the request still isn't sent on.
    const response = await this.dataicoClient.put<DataicoInvoiceResponse>(
      `/invoices/${invoice.dataicoUuid}`,
      {
        actions: {
          send_dian: this.dataicoConfig.sendDian && (dto.sendDian ?? true),
          send_email: this.dataicoConfig.sendEmail && (dto.sendEmail ?? false),
        },
      },
    );

    this.mergeDataicoResponse(invoice, response);
    const saved = await this.invoicesRepository.save(invoice);
    return InvoiceResponseDto.fromEntity(saved);
  }

  /**
   * "Consulta Factura" — re-queries Dataico for this invoice's current
   * state by its business number and refreshes the local row. Useful
   * when a resend/create's local save might have raced with a status
   * change on Dataico's side. Confirmed: `GET /invoices?number=`.
   *
   * Does NOT recover an invoice that Dataico accepted but was never
   * saved locally at all (e.g. a crash between the Dataico call and our
   * save) — that edge case is a known limitation, see the phase doc.
   */
  async refreshStatus(id: string): Promise<InvoiceResponseDto> {
    const invoice = await this.findOne(id);
    if (!invoice.dataicoNumber) {
      throw new BadRequestException(
        'Esta factura no tiene un número de Dataico registrado — no se puede consultar.',
      );
    }

    const response = await this.dataicoClient.get<DataicoInvoiceResponse>(
      `/invoices?number=${encodeURIComponent(invoice.dataicoNumber)}`,
    );

    this.mergeDataicoResponse(invoice, response);
    const saved = await this.invoicesRepository.save(invoice);
    return InvoiceResponseDto.fromEntity(saved);
  }

  private partialSplitError(
    issued: InvoiceResponseDto[],
    expected: number,
    cause: unknown,
  ): HttpException {
    const numbers = issued
      .map(
        (invoice) =>
          invoice.dataicoNumber ?? `${invoice.prefix}${invoice.number}`,
      )
      .join(', ');
    const status =
      cause instanceof HttpException
        ? cause.getStatus()
        : HttpStatus.BAD_GATEWAY;
    return new HttpException(
      `La venta se dividió en ${expected} facturas y solo se emitieron ${issued.length} (${numbers}); la siguiente falló. Los productos restantes NO se facturaron — revisa Facturas antes de volver a intentar para no facturarlos dos veces.`,
      status,
      { cause },
    );
  }

  /**
   * Maps the fields this app tracks out of any Dataico invoice response
   * (shared by create/resend/refresh — all three hit the same resource,
   * per the confirmed reference). Strips `xml` before storing it as
   * `responsePayload` — see the Invoice entity's own note on why.
   */
  private mapDataicoResponse(
    response: DataicoInvoiceResponse,
  ): Partial<Invoice> {
    const responsePayload: Record<string, unknown> = { ...response };
    delete responsePayload.xml;

    return {
      dataicoNumber: response.number ?? null,
      dianStatus: response.dian_status ?? null,
      customerStatus: response.customer_status ?? null,
      emailStatus: response.email_status ?? null,
      cufe: response.cufe ?? null,
      dataicoUuid: response.uuid ?? null,
      xmlUrl: response.xml_url ?? null,
      pdfUrl: response.pdf_url ?? null,
      qrCode: response.qrcode ?? null,
      dianMessages: response.dian_messages ?? null,
      responsePayload,
    };
  }

  /**
   * Resend/refresh update an invoice that already exists, so a field missing
   * from Dataico's answer keeps the value already stored instead of being
   * wiped — a resend's answer, for one, can leave out `dian_status`, which
   * used to erase "Aceptado DIAN" from an accepted invoice. The stored
   * payload is merged the same way, since the printed ticket reads from it.
   *
   * Unlike create, these answers come wrapped as `{ invoice: { ... } }`
   * (confirmed on a production query: same field names, one level down),
   * so the wrapper is unwrapped first.
   */
  private mergeDataicoResponse(
    invoice: Invoice,
    response: DataicoInvoiceResponse,
  ): void {
    const wrapped = response.invoice;
    const data =
      typeof wrapped === 'object' && wrapped !== null
        ? (wrapped as DataicoInvoiceResponse)
        : response;
    const { responsePayload, ...fields } = this.mapDataicoResponse(data);
    Object.assign(invoice, withoutEmptyValues(fields));
    invoice.responsePayload = {
      ...(invoice.responsePayload as Record<string, unknown> | null),
      ...withoutEmptyValues(responsePayload as Record<string, unknown>),
    };
  }

  /**
   * Loads each item's product, validates sufficient stock for ALL items
   * up front (before calling Dataico) — a legally-sent invoice can't be
   * un-sent, so it's better to fail here than after DIAN has accepted a
   * sale this store can't actually fulfill.
   *
   * `product.salePrice` already INCLUDES IVA (confirmed directly): what the
   * customer pays is just the sum of the prices, and the IVA is only broken
   * out of it. Dataico takes `price` as the pre-tax unit price (with
   * `tax_amount` broken out separately) and computes the IVA itself from the
   * rate. An exempt product (`taxRate: 0`) has no IVA to unwrap.
   *
   * A fixed per-line discount (a flat COP amount, not a percentage) is
   * subtracted from that final, IVA-included amount first; the IVA is then
   * unwrapped from what's left. The result is folded back into a per-unit
   * `unitPrice` (rather than kept as a separate figure) so
   * `price × quantity` on the actual invoice always equals the discounted
   * pre-tax base — Dataico never sees a "discount" field, only the
   * already-final numbers, per direct instruction.
   *
   * `itemDto.unitPriceOverride`, when present, replaces `product.salePrice`
   * as the starting price (IVA included) — sent by the Venta/Cotización
   * forms when staff edits a line's price for this sale only (never writes
   * back to `products.sale_price`), and internally by
   * QuotationsService.invoice() to honor a quotation's locked-in price
   * instead of the product's current one. `skipStockCheck` is set by that
   * same internal caller for the same reason — see create()'s docstring.
   */
  private async resolveItems(
    dto: CreateInvoiceDto,
    skipStockCheck = false,
  ): Promise<ResolvedItem[]> {
    return Promise.all(
      dto.items.map(async (itemDto) => {
        assertLineKind(itemDto);

        // A one-off line has no product: no stock to check, no catalog
        // price, and it always carries the standard IVA.
        const product = itemDto.productId
          ? await this.productsService.findOne(itemDto.productId)
          : null;
        if (product && !skipStockCheck && product.stock < itemDto.quantity) {
          throw new BadRequestException(
            `Stock insuficiente para ${product.reference}. Stock actual: ${product.stock}, solicitado: ${itemDto.quantity}.`,
          );
        }

        const basePrice = product
          ? (itemDto.unitPriceOverride ?? Number(product.salePrice))
          : (itemDto.customUnitPrice as number);
        const taxRate = product ? resolveTaxRate(product) : STANDARD_TAX_RATE;
        const { unitPrice, taxBase, taxAmount, total } = computeLineAmounts(
          basePrice,
          itemDto.quantity,
          taxRate,
          itemDto.discount ?? 0,
        );

        return {
          product,
          sku: product ? product.reference : CUSTOM_LINE_SKU,
          description: product
            ? product.description
            : (itemDto.description as string),
          quantity: itemDto.quantity,
          taxRate,
          unitPrice,
          taxBase,
          taxAmount,
          total,
        };
      }),
    );
  }

  /**
   * Auto-increments the invoice number, scoped to the resolution's prefix
   * (a DIAN resolution's numbering range is per-prefix). Not client-supplied
   * anymore — continues from the highest number already recorded locally
   * for this prefix, or from `INVOICE_NUMBER_START` if that's higher (the
   * store already has invoices issued outside this app's local history —
   * and during testing the shared Dataico account keeps advancing the
   * sequence — so raising the env var lets the local count jump ahead).
   * No dedicated counter table — this app is the only writer of
   * `invoices.number`, and callers hold withNumberingLock() from this read
   * until the invoice is saved, so two sales can't get the same number.
   */
  private async resolveNextNumber(prefix: string): Promise<number> {
    const result = await this.invoicesRepository
      .createQueryBuilder('invoice')
      .select('MAX(invoice.number)', 'max')
      .where('invoice.prefix = :prefix', { prefix })
      .getRawOne<{ max: string | null }>();

    const start = Number(
      this.configService.get<string>('INVOICE_NUMBER_START', '1'),
    );
    const nextLocal = result?.max ? Number(result.max) + 1 : 0;

    return Math.max(nextLocal, start);
  }
}
