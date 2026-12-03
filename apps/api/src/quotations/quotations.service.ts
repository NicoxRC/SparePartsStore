import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { CashRegisterService } from '../cash-register/cash-register.service';
import { PaginatedResponseDto } from '../common/dto/paginated-response.dto';
import { Customer } from '../customers/entities/customer.entity';
import { withNumberingLock } from '../common/utils/numbering-lock.util';
import { andWhereEveryWord } from '../common/utils/search.util';
import { assertLineKind } from '../common/utils/custom-line.util';
import {
  computeLineAmounts,
  resolveTaxRate,
  STANDARD_TAX_RATE,
} from '../common/utils/invoice-math.util';
import { InventoryService } from '../inventory/inventory.service';
import { CreateInvoiceDto } from '../invoicing/invoices/dto/create-invoice.dto';
import { InvoiceResponseDto } from '../invoicing/invoices/dto/invoice-response.dto';
import { InvoicesService } from '../invoicing/invoices/invoices.service';
import { Product } from '../products/entities/product.entity';
import { ProductsService } from '../products/products.service';
import { CreateQuotationItemDto } from './dto/create-quotation-item.dto';
import { CreateQuotationNoteDto } from './dto/create-quotation-note.dto';
import { CreateQuotationDto } from './dto/create-quotation.dto';
import { InvoiceQuotationDto } from './dto/invoice-quotation.dto';
import { MergeQuotationsDto } from './dto/merge-quotations.dto';
import { QueryQuotationsDto } from './dto/query-quotations.dto';
import { OpenQuotationsSummaryDto } from './dto/open-quotations-summary.dto';
import {
  QuotationNoteResponseDto,
  QuotationPaymentResponseDto,
} from './dto/quotation-activity.dto';
import { QuotationResponseDto } from './dto/quotation-response.dto';
import { UpdateQuotationCustomerDto } from './dto/update-quotation-customer.dto';
import { UpdateQuotationItemsDto } from './dto/update-quotation-items.dto';
import { QuotationItem } from './entities/quotation-item.entity';
import { QuotationNote } from './entities/quotation-note.entity';
import { QuotationPayment } from './entities/quotation-payment.entity';
import { Quotation } from './entities/quotation.entity';
import { withQuotationLock } from './quotation-lock.util';
import {
  formatCop,
  loadNotesByQuotation,
  loadPaymentsByQuotation,
  openQuotationCondition,
  sumPaidByQuotation,
  toCents,
} from './quotation-payments.util';

interface ResolvedLine {
  /** null for a one-off line typed on the quotation (not a catalog product). */
  product: Product | null;
  /** The one-off line's name; null for a product line. */
  description: string | null;
  quantity: number;
  taxRate: number;
  discount?: number;
  /** Snapshot of product.salePrice at this exact moment — the locked price. */
  unitPrice: number;
}

@Injectable()
export class QuotationsService {
  constructor(
    @InjectRepository(Quotation)
    private readonly quotationsRepository: Repository<Quotation>,
    @InjectRepository(QuotationItem)
    private readonly quotationItemsRepository: Repository<QuotationItem>,
    @InjectRepository(QuotationPayment)
    private readonly paymentsRepository: Repository<QuotationPayment>,
    @InjectRepository(QuotationNote)
    private readonly notesRepository: Repository<QuotationNote>,
    @InjectRepository(Customer)
    private readonly customersRepository: Repository<Customer>,
    private readonly productsService: ProductsService,
    private readonly inventoryService: InventoryService,
    private readonly cashRegisterService: CashRegisterService,
    private readonly invoicesService: InvoicesService,
  ) {}

  async create(
    dto: CreateQuotationDto,
    userId: string,
    cashRegisterNumber: number,
  ): Promise<QuotationResponseDto> {
    // Stock is leaving the store today, same as a real sale.
    const cashRegister =
      await this.cashRegisterService.assertOpenToday(cashRegisterNumber);

    const resolved = await this.resolveNewLines(dto.items);

    // Same as invoices: the number is read as MAX + 1, so two quotations
    // created at once (two tills, or a double tap on a slow connection)
    // would both get it. The lock makes the second one wait for the first
    // to be saved and then take the next number.
    const savedId = await withNumberingLock(
      this.quotationsRepository.manager,
      'quotations',
      () => this.createLocked(dto, resolved, userId, cashRegister.id),
    );

    return this.findOne(savedId);
  }

  private async createLocked(
    dto: CreateQuotationDto,
    resolved: ResolvedLine[],
    userId: string,
    cashRegisterId: string,
  ): Promise<string> {
    const number = await this.resolveNextNumber();

    // Decrement stock first — if this fails partway, no quotation row gets
    // created at all (same accepted trade-off as InvoicesService.create():
    // better an orphaned partial stock change to investigate than a
    // quotation record that overstates what actually left the store).
    for (const item of resolved) {
      // A one-off line has no product, so no stock leaves.
      if (!item.product) continue;
      await this.inventoryService.createMovement(
        {
          productId: item.product.id,
          quantity: -item.quantity,
          notes: this.movementNote(number, 'creación'),
        },
        userId,
      );
    }

    const totalAmount = this.sumTotal(resolved);
    const quotation = this.quotationsRepository.create({
      number,
      ...this.customerColumns(dto),
      notes: dto.notes ?? null,
      totalAmount,
      cashRegister: { id: cashRegisterId } as Quotation['cashRegister'],
      createdBy: { id: userId } as Quotation['createdBy'],
      updatedBy: { id: userId } as Quotation['updatedBy'],
    });
    const saved = await this.quotationsRepository.save(quotation);

    const items = resolved.map((item) =>
      this.quotationItemsRepository.create({
        quotation: { id: saved.id } as Quotation,
        product: item.product ? { id: item.product.id } : null,
        description: item.product ? null : item.description,
        quantity: item.quantity,
        taxRate: item.taxRate,
        discount: item.discount ?? null,
        unitPrice: item.unitPrice,
      }),
    );
    await this.quotationItemsRepository.save(items);

    return saved.id;
  }

  async findAll(
    query: QueryQuotationsDto,
  ): Promise<PaginatedResponseDto<QuotationResponseDto>> {
    const qb = this.quotationsRepository
      .createQueryBuilder('quotation')
      .leftJoinAndSelect('quotation.invoice', 'invoice')
      .leftJoinAndSelect('quotation.mergedInto', 'mergedInto')
      .orderBy('quotation.createdAt', 'DESC');

    if (query.status === 'open') {
      qb.andWhere(openQuotationCondition('quotation'));
    } else if (query.status === 'invoiced') {
      qb.andWhere('quotation.invoicedAt IS NOT NULL');
    } else if (query.status === 'completed') {
      qb.andWhere('quotation.completedAt IS NOT NULL');
    } else if (query.status === 'cancelled') {
      qb.andWhere('quotation.cancelledAt IS NOT NULL');
    } else if (query.status === 'merged') {
      qb.andWhere('quotation.mergedAt IS NOT NULL');
    }

    if (query.customerIdentification) {
      qb.andWhere('quotation.customerIdentification = :identification', {
        identification: query.customerIdentification.trim(),
      });
    }

    // No column of its own: a quotation to a NIT is an empresa's, one to a
    // cédula an empleado's (confirmed by the store).
    if (query.customerType === 'empresa') {
      qb.andWhere("quotation.customerIdentificationType = 'NIT'");
    } else if (query.customerType === 'empleado') {
      qb.andWhere("quotation.customerIdentificationType <> 'NIT'");
    }

    // Digits alone (optionally "#12") are a quotation number, matched by its
    // start so "12" lists 12, 120, 121… with 12 first. Anything else is the
    // customer's name, word by word. The identification is deliberately not
    // searched: a number typed there matched cédulas/NITs and buried the
    // quotation being looked for.
    const numberSearch = /^#?(\d+)$/.exec(query.search?.trim() ?? '');
    if (numberSearch) {
      qb.andWhere('CAST(quotation.number AS TEXT) LIKE :numberPrefix', {
        numberPrefix: `${numberSearch[1]}%`,
      });
      qb.orderBy('quotation.number', 'ASC');
    } else {
      andWhereEveryWord(
        qb,
        [
          'quotation.customerCompanyName',
          'quotation.customerFirstName',
          'quotation.customerFamilyName',
        ],
        query.search,
      );
    }

    const [quotations, total] = await qb
      .skip((query.page - 1) * query.limit)
      .take(query.limit)
      .getManyAndCount();

    const paid = await sumPaidByQuotation(
      this.paymentsRepository,
      quotations.map((q) => q.id),
    );
    return {
      data: quotations.map((q) =>
        QuotationResponseDto.fromEntity(q, false, paid.get(q.id) ?? 0),
      ),
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  /**
   * Every open quotation (not invoiced, completed, cancelled or merged), any
   * day — what's still owed on credit, net of the abonos already paid
   * toward them.
   */
  async getOpenSummary(): Promise<OpenQuotationsSummaryDto> {
    const result = await this.quotationsRepository
      .createQueryBuilder('quotation')
      .select('COALESCE(SUM(quotation.totalAmount), 0)', 'sum')
      .addSelect('COUNT(*)', 'count')
      .where(openQuotationCondition('quotation'))
      .getRawOne<{ sum: string; count: string }>();
    const paidResult = await this.paymentsRepository
      .createQueryBuilder('payment')
      .innerJoin('payment.quotation', 'quotation')
      .select('COALESCE(SUM(payment.amount), 0)', 'paid')
      .where('payment.voidedAt IS NULL')
      .andWhere(openQuotationCondition('quotation'))
      .getRawOne<{ paid: string }>();
    return {
      total: Number(result?.sum ?? 0) - Number(paidResult?.paid ?? 0),
      count: Number(result?.count ?? 0),
    };
  }

  async findOne(id: string): Promise<QuotationResponseDto> {
    const quotation = await this.loadWithItems(id);
    const [paymentsByQuotation, notesByQuotation, customer] = await Promise.all(
      [
        loadPaymentsByQuotation(this.paymentsRepository, [quotation.id]),
        loadNotesByQuotation(this.notesRepository, [quotation.id]),
        // The taller is read live from the saved customer (not snapshotted on
        // the quotation), so filling it in later also shows on quotations
        // already open. Only the detail needs it — it's for the printout.
        this.customersRepository.findOne({
          where: { identification: quotation.customerIdentification },
          select: { id: true, workshop: true },
        }),
      ],
    );
    const payments = paymentsByQuotation.get(quotation.id) ?? [];
    const paidAmount = payments
      .filter((payment) => !payment.voidedAt)
      .reduce((sum, payment) => sum + payment.amount, 0);
    const dto = QuotationResponseDto.fromEntity(quotation, true, paidAmount);
    dto.customerWorkshop = customer?.workshop ?? null;
    // The cashier sees what was already paid before charging the customer.
    dto.payments = payments.map((payment) =>
      QuotationPaymentResponseDto.fromEntity(payment),
    );
    dto.quotationNotes = (notesByQuotation.get(quotation.id) ?? []).map(
      (note) => QuotationNoteResponseDto.fromEntity(note),
    );
    return dto;
  }

  /**
   * Adds a note to the quotation's history — on any status but merged (a
   * merged one's notes moved to the survivor). Never changes the
   * quotation's `updatedAt`: "último cambio" is about its items. Under the
   * quotation's lock so it can't land on a quotation a merge is emptying.
   */
  async addNote(
    quotationId: string,
    dto: CreateQuotationNoteDto,
    userId: string,
  ): Promise<QuotationNoteResponseDto> {
    const noteId = await withQuotationLock(
      this.quotationsRepository.manager,
      [quotationId],
      async (manager) => {
        const quotation = await manager.findOne(Quotation, {
          where: { id: quotationId },
        });
        if (!quotation) {
          throw new NotFoundException('Cotización no encontrada.');
        }
        if (quotation.mergedAt) {
          throw new BadRequestException(
            'Esta cotización se unió a otra; escribe la nota en esa.',
          );
        }
        const note = await manager.save(QuotationNote, {
          quotation: { id: quotationId } as Quotation,
          text: dto.text,
          createdBy: { id: userId } as QuotationNote['createdBy'],
        });
        return note.id;
      },
    );
    const saved = await this.notesRepository.findOneOrFail({
      where: { id: noteId },
      relations: { createdBy: true },
    });
    return QuotationNoteResponseDto.fromEntity(saved);
  }

  /** Admin only: takes a note out of the history (soft delete). */
  async removeNote(noteId: string): Promise<void> {
    const note = await this.notesRepository.findOne({ where: { id: noteId } });
    if (!note) {
      throw new NotFoundException('Nota no encontrada.');
    }
    await this.notesRepository.softDelete(note.id);
  }

  /**
   * Full-replace of a quotation's items. Diffs old vs. new by product id
   * and applies exactly one inventory movement per product whose net
   * quantity changed — a line dropped to a lower quantity (or removed
   * entirely) returns the difference to stock, a raised quantity (or a
   * brand-new line) takes more out, matching a real return/additional
   * sale. A line whose product was already on the quotation KEEPS the
   * `unitPrice` it was quoted at — the customer's price must not move just
   * because the product's price changed afterward (or because someone
   * edited the quotation). Only a product added by this edit is priced at
   * the product's current price. Either way, a line's `unitPriceOverride`
   * (the price typed inline on QuotationDetailPage) wins — it changes only
   * this quotation, never `product.salePrice`.
   */
  updateItems(
    id: string,
    dto: UpdateQuotationItemsDto,
    userId: string,
  ): Promise<QuotationResponseDto> {
    return withQuotationLock(this.quotationsRepository.manager, [id], () =>
      this.updateItemsLocked(id, dto, userId),
    );
  }

  private async updateItemsLocked(
    id: string,
    dto: UpdateQuotationItemsDto,
    userId: string,
  ): Promise<QuotationResponseDto> {
    const quotation = await this.loadWithItems(id);
    this.assertOpen(quotation);

    const newLines = await Promise.all(
      dto.items.map(async (itemDto) => {
        assertLineKind(itemDto);
        return {
          itemDto,
          // null for a one-off line: nothing in the catalog, nothing in stock.
          product: itemDto.productId
            ? await this.productsService.findOne(itemDto.productId)
            : null,
        };
      }),
    );

    const oldQtyByProduct = new Map<string, number>();
    for (const item of quotation.items) {
      if (!item.product) continue;
      oldQtyByProduct.set(
        item.product.id,
        (oldQtyByProduct.get(item.product.id) ?? 0) + item.quantity,
      );
    }
    const newQtyByProduct = new Map<string, number>();
    const productsById = new Map<string, Product>();
    for (const { itemDto, product } of newLines) {
      if (!product) continue;
      newQtyByProduct.set(
        product.id,
        (newQtyByProduct.get(product.id) ?? 0) + itemDto.quantity,
      );
      productsById.set(product.id, product);
    }
    for (const item of quotation.items) {
      if (item.product && !productsById.has(item.product.id)) {
        productsById.set(item.product.id, item.product);
      }
    }

    const productIds = new Set([
      ...oldQtyByProduct.keys(),
      ...newQtyByProduct.keys(),
    ]);
    const deltas: Array<{ productId: string; delta: number }> = [];
    for (const productId of productIds) {
      const delta =
        (newQtyByProduct.get(productId) ?? 0) -
        (oldQtyByProduct.get(productId) ?? 0);
      if (delta !== 0) {
        deltas.push({ productId, delta });
      }
    }

    for (const { productId, delta } of deltas) {
      if (delta > 0) {
        const product = productsById.get(productId)!;
        if (product.stock < delta) {
          throw new BadRequestException(
            `Stock insuficiente para ${product.reference}. Stock actual: ${product.stock}, adicional solicitado: ${delta}.`,
          );
        }
      }
    }

    const quotedPriceByProduct = new Map<string, number>();
    for (const item of quotation.items) {
      if (item.product && !quotedPriceByProduct.has(item.product.id)) {
        quotedPriceByProduct.set(item.product.id, item.unitPrice);
      }
    }
    const priceFor = (product: Product): number =>
      quotedPriceByProduct.get(product.id) ?? Number(product.salePrice);

    // One list drives both what is saved and the total, so they can't drift.
    const finalLines: ResolvedLine[] = newLines.map(({ itemDto, product }) => ({
      product,
      description: product ? null : (itemDto.description as string),
      quantity: itemDto.quantity,
      taxRate: product ? resolveTaxRate(product) : STANDARD_TAX_RATE,
      discount: itemDto.discount,
      unitPrice: product
        ? (itemDto.unitPriceOverride ?? priceFor(product))
        : (itemDto.customUnitPrice as number),
    }));

    // Saving the same lines again must not restart the "days since the last
    // change" counter (it bumps updated_at), so an unchanged list is a no-op.
    if (this.sameLines(quotation.items, finalLines)) {
      return this.findOne(quotation.id);
    }

    // Checked before any stock moves: the customer can't owe less than the
    // abonos they already paid. Returning parts down to exactly what was
    // paid settles the debt, so the quotation completes like a last abono.
    const totalAmount = this.sumTotal(finalLines);
    const paid = await sumPaidByQuotation(this.paymentsRepository, [
      quotation.id,
    ]);
    const paidAmount = paid.get(quotation.id) ?? 0;
    if (toCents(totalAmount) < toCents(paidAmount)) {
      throw new BadRequestException(
        `El nuevo total (${formatCop(totalAmount)}) queda por debajo de lo ya abonado (${formatCop(paidAmount)}). Un admin debe anular abonos primero.`,
      );
    }
    const settled =
      paidAmount > 0 && toCents(totalAmount) === toCents(paidAmount);

    for (const { productId, delta } of deltas) {
      await this.inventoryService.createMovement(
        {
          productId,
          quantity: -delta,
          notes: this.movementNote(quotation.number, 'ajuste'),
        },
        userId,
      );
    }

    await this.quotationItemsRepository.delete({
      quotation: { id: quotation.id },
    });
    const newItems = finalLines.map((line) =>
      this.quotationItemsRepository.create({
        quotation: { id: quotation.id } as Quotation,
        product: line.product ? { id: line.product.id } : null,
        description: line.description,
        quantity: line.quantity,
        taxRate: line.taxRate,
        discount: line.discount ?? null,
        unitPrice: line.unitPrice,
      }),
    );
    await this.quotationItemsRepository.save(newItems);

    await this.quotationsRepository.update(quotation.id, {
      totalAmount,
      ...(settled ? { completedAt: new Date() } : {}),
      updatedBy: { id: userId },
    });

    return this.findOne(quotation.id);
  }

  /**
   * Corrects the customer data saved on an open quotation (a typo, the
   * wrong customer picked). Only the quotation's own snapshot changes —
   * never the address book. `updated_at` is written back unchanged on
   * purpose: the payment-term counter counts from the last change to the
   * items, and fixing a name doesn't restart it.
   */
  async updateCustomer(
    id: string,
    dto: UpdateQuotationCustomerDto,
    userId: string,
  ): Promise<QuotationResponseDto> {
    const quotation = await this.loadWithItems(id);
    this.assertOpen(quotation);

    await this.quotationsRepository.update(quotation.id, {
      ...this.customerColumns(dto),
      updatedBy: { id: userId },
      updatedAt: quotation.updatedAt,
    });

    return this.findOne(quotation.id);
  }

  /**
   * Converts a quotation into a real invoice using its locked-in prices
   * (see QuotationItem's docstring) — stock was already decremented when
   * the quotation was created/edited, so InvoicesService.create() is told
   * to skip its own stock check/decrement entirely (see that method's
   * docstring for why re-running the check would be wrong, not just
   * redundant).
   */
  invoice(
    id: string,
    dto: InvoiceQuotationDto,
    userId: string,
    cashRegisterNumber: number,
  ): Promise<InvoiceResponseDto[]> {
    // Held until the quotation is marked invoiced, so a second "Enviar
    // factura" waits and then finds it already invoiced instead of sending
    // another invoice to Dataico.
    return withQuotationLock(this.quotationsRepository.manager, [id], () =>
      this.invoiceLocked(id, dto, userId, cashRegisterNumber),
    );
  }

  private async invoiceLocked(
    id: string,
    dto: InvoiceQuotationDto,
    userId: string,
    cashRegisterNumber: number,
  ): Promise<InvoiceResponseDto[]> {
    const quotation = await this.loadWithItems(id);
    this.assertOpen(quotation);

    if (!dto.useSameCustomer && !dto.customer) {
      throw new BadRequestException(
        'Debes indicar los datos del cliente al que se factura.',
      );
    }

    const customer = dto.useSameCustomer
      ? {
          customerIdentificationType: quotation.customerIdentificationType,
          customerIdentification: quotation.customerIdentification,
          customerPartyType: quotation.customerPartyType,
          customerTaxLevelCode: quotation.customerTaxLevelCode,
          customerRegimen: quotation.customerRegimen ?? undefined,
          customerCompanyName: quotation.customerCompanyName ?? undefined,
          customerFirstName: quotation.customerFirstName ?? undefined,
          customerFamilyName: quotation.customerFamilyName ?? undefined,
          customerCountryCode: quotation.customerCountryCode,
          customerDepartment: quotation.customerDepartment,
          customerCity: quotation.customerCity,
          customerAddressLine: quotation.customerAddressLine,
          customerEmail: quotation.customerEmail,
        }
      : dto.customer!;

    const createInvoiceDto: CreateInvoiceDto = {
      paymentDate: dto.paymentDate,
      paymentMeans: dto.paymentMeans,
      cashAmount: dto.cashAmount,
      paymentMeansType: dto.paymentMeansType,
      ...customer,
      items: quotation.items.map((item) =>
        item.product
          ? {
              productId: item.product.id,
              quantity: item.quantity,
              taxRate: Number(item.taxRate),
              discount: item.discount ?? undefined,
              unitPriceOverride: item.unitPrice,
            }
          : {
              // A one-off line goes to the invoice as typed.
              description: item.description ?? '',
              customUnitPrice: item.unitPrice,
              quantity: item.quantity,
              discount: item.discount ?? undefined,
            },
      ),
      notes: dto.notes,
    };

    // The money comes in where it's collected: the invoice goes to the
    // till of whoever invoices it, not the one the quotation was made in.
    const invoices = await this.invoicesService.create(
      createInvoiceDto,
      userId,
      cashRegisterNumber,
      { skipInventoryEffects: true },
    );

    // A "Consumidor final" sale may have been split into several invoices;
    // the quotation keeps a single link, to the first one.
    // .save() (not .update()) — TypeORM's QueryDeepPartialEntity inference
    // trips on Invoice's `unknown`-typed JSONB columns when a relation to
    // it is included in an .update() payload.
    await this.quotationsRepository.save({
      id: quotation.id,
      invoicedAt: new Date(),
      invoice: { id: invoices[0].id } as Quotation['invoice'],
      updatedBy: { id: userId } as Quotation['updatedBy'],
    });

    return invoices;
  }

  /**
   * Closes the quotation as paid without issuing an invoice — the stock
   * already left with the quotation, so nothing moves. Deliberately not
   * counted in the cash register's "recaudado": the store chose to keep
   * this as a plain close (no payment means, no till).
   */
  complete(id: string, userId: string): Promise<QuotationResponseDto> {
    return withQuotationLock(this.quotationsRepository.manager, [id], () =>
      this.completeLocked(id, userId),
    );
  }

  private async completeLocked(
    id: string,
    userId: string,
  ): Promise<QuotationResponseDto> {
    const quotation = await this.loadWithItems(id);
    this.assertOpen(quotation);

    await this.quotationsRepository.update(quotation.id, {
      completedAt: new Date(),
      updatedBy: { id: userId },
    });

    return this.findOne(quotation.id);
  }

  /**
   * Undoes a "Completar" pressed by mistake (admin only — enforced by the
   * controller): the quotation opens again and counts as owed. Only for one
   * completed by hand; one completed by its own abonos reopens by voiding
   * the abono in Cartera instead, or it would be open with nothing owed.
   */
  reopen(id: string, userId: string): Promise<QuotationResponseDto> {
    return withQuotationLock(this.quotationsRepository.manager, [id], () =>
      this.reopenLocked(id, userId),
    );
  }

  private async reopenLocked(
    id: string,
    userId: string,
  ): Promise<QuotationResponseDto> {
    const quotation = await this.loadWithItems(id);
    if (!quotation.completedAt) {
      throw new BadRequestException('Esta cotización no está completada.');
    }

    const paid =
      (await sumPaidByQuotation(this.paymentsRepository, [quotation.id])).get(
        quotation.id,
      ) ?? 0;
    if (toCents(paid) >= toCents(quotation.totalAmount)) {
      throw new BadRequestException(
        'Esta cotización se completó con sus abonos. Para reabrirla, un admin debe anular el último abono en Cartera.',
      );
    }

    // updated_at written back unchanged: reopening isn't a change to the
    // items, so the "último cambio" counter must not restart.
    await this.quotationsRepository.update(quotation.id, {
      completedAt: null,
      updatedBy: { id: userId },
      updatedAt: quotation.updatedAt,
    });

    return this.findOne(quotation.id);
  }

  /**
   * Joins several open quotations of the same customer into one, so they
   * can be invoiced (or kept open) together. The oldest one survives: the
   * 30-day payment term counts from the original date, so folding an old
   * debt into a newer quotation must not extend it. Every line moves over
   * as is — its locked price and discount included — and the others close
   * as "unida", pointing at the survivor. Nothing is invoiced and no stock
   * moves: the merchandise already left with each quotation.
   */
  async merge(
    dto: MergeQuotationsDto,
    userId: string,
  ): Promise<QuotationResponseDto> {
    const ids = [...new Set(dto.quotationIds)];
    if (ids.length < 2) {
      throw new BadRequestException(
        'Selecciona al menos dos cotizaciones para unir.',
      );
    }

    const targetId = await withQuotationLock(
      this.quotationsRepository.manager,
      ids,
      (manager) => this.mergeLocked(ids, userId, manager),
    );
    return this.findOne(targetId);
  }

  private async mergeLocked(
    ids: string[],
    userId: string,
    manager: EntityManager,
  ): Promise<string> {
    const quotations = await Promise.all(
      ids.map((id) => this.loadWithItems(id)),
    );
    for (const quotation of quotations) {
      this.assertOpen(quotation);
    }
    const identification = quotations[0].customerIdentification;
    if (quotations.some((q) => q.customerIdentification !== identification)) {
      throw new BadRequestException(
        'Solo se pueden unir cotizaciones del mismo cliente.',
      );
    }

    const [target, ...sources] = [...quotations].sort(
      (a, b) => a.number - b.number,
    );
    const sourceIds = sources.map((q) => q.id);
    const totalAmount = this.sumTotal(
      quotations.flatMap((q) =>
        q.items.map((item) => ({
          product: item.product,
          description: item.description,
          quantity: item.quantity,
          taxRate: Number(item.taxRate),
          discount: item.discount ?? undefined,
          unitPrice: item.unitPrice,
        })),
      ),
    );
    const notes =
      quotations
        .map((q) => q.notes?.trim())
        .filter(Boolean)
        .join('\n') || null;
    const mergedAt = new Date();

    // The lock's own transaction: all of the merge is written, or none.
    await manager
      .createQueryBuilder()
      .update(QuotationItem)
      .set({ quotation: { id: target.id } })
      .where('quotation_id IN (:...sourceIds)', { sourceIds })
      .execute();
    // Abonos follow their lines: what was paid toward a merged quotation is
    // now paid toward the survivor.
    await manager
      .createQueryBuilder()
      .update(QuotationPayment)
      .set({ quotation: { id: target.id } })
      .where('quotation_id IN (:...sourceIds)', { sourceIds })
      .execute();
    // So do the notes: the survivor keeps the whole conversation.
    await manager
      .createQueryBuilder()
      .update(QuotationNote)
      .set({ quotation: { id: target.id } })
      .where('quotation_id IN (:...sourceIds)', { sourceIds })
      .execute();
    await manager.update(Quotation, target.id, {
      totalAmount,
      notes,
      updatedBy: { id: userId },
    });
    // .save() (not .update()) for the self-relation — same reason as in
    // invoice() above.
    await manager.save(
      Quotation,
      sources.map((source) => ({
        id: source.id,
        mergedAt,
        mergedInto: { id: target.id } as Quotation,
        updatedBy: { id: userId } as Quotation['updatedBy'],
      })),
    );

    return target.id;
  }

  /** Returns every line's stock to inventory and closes the quotation. */
  cancel(id: string, userId: string): Promise<QuotationResponseDto> {
    // A second "Anular" waits, then finds it cancelled — the stock is
    // returned only once.
    return withQuotationLock(this.quotationsRepository.manager, [id], () =>
      this.cancelLocked(id, userId),
    );
  }

  private async cancelLocked(
    id: string,
    userId: string,
  ): Promise<QuotationResponseDto> {
    const quotation = await this.loadWithItems(id);
    this.assertOpen(quotation);

    // Cancelling returns the stock as if nothing was sold, which can't be
    // right while the customer has money paid toward it — an admin voids
    // (and the store refunds) the abonos first.
    const paid = await sumPaidByQuotation(this.paymentsRepository, [
      quotation.id,
    ]);
    if ((paid.get(quotation.id) ?? 0) > 0) {
      throw new BadRequestException(
        'Esta cotización tiene abonos. Un admin debe anularlos en Cartera antes de anularla.',
      );
    }

    for (const item of quotation.items) {
      // Nothing left the store for a one-off line, so nothing comes back.
      if (!item.product) continue;
      await this.inventoryService.createMovement(
        {
          productId: item.product.id,
          quantity: item.quantity,
          notes: this.movementNote(quotation.number, 'anulada — devolución'),
        },
        userId,
      );
    }

    await this.quotationsRepository.update(quotation.id, {
      cancelledAt: new Date(),
      updatedBy: { id: userId },
    });

    return this.findOne(quotation.id);
  }

  private async resolveNewLines(
    itemDtos: CreateQuotationItemDto[],
  ): Promise<ResolvedLine[]> {
    return Promise.all(
      itemDtos.map(async (itemDto): Promise<ResolvedLine> => {
        assertLineKind(itemDto);
        if (!itemDto.productId) {
          // One-off line: as typed, always with standard IVA, no stock.
          return {
            product: null,
            description: itemDto.description as string,
            quantity: itemDto.quantity,
            taxRate: STANDARD_TAX_RATE,
            discount: itemDto.discount,
            unitPrice: itemDto.customUnitPrice as number,
          };
        }
        const product = await this.productsService.findOne(itemDto.productId);
        if (product.stock < itemDto.quantity) {
          throw new BadRequestException(
            `Stock insuficiente para ${product.reference}. Stock actual: ${product.stock}, solicitado: ${itemDto.quantity}.`,
          );
        }
        return {
          product,
          description: null,
          quantity: itemDto.quantity,
          taxRate: resolveTaxRate(product),
          discount: itemDto.discount,
          unitPrice: itemDto.unitPriceOverride ?? Number(product.salePrice),
        };
      }),
    );
  }

  private sameLines(current: QuotationItem[], next: ResolvedLine[]): boolean {
    const key = (line: {
      productId: string | null;
      description: string | null;
      quantity: number;
      taxRate: number;
      discount?: number | null;
      unitPrice: number;
    }) =>
      [
        line.productId ?? '',
        line.productId ? '' : (line.description ?? ''),
        line.quantity,
        Number(line.taxRate),
        Number(line.discount ?? 0),
        Number(line.unitPrice),
      ].join('|');
    const before = current.map((item) =>
      key({ ...item, productId: item.product?.id ?? null }),
    );
    const after = next.map((line) =>
      key({ ...line, productId: line.product?.id ?? null }),
    );
    return (
      before.length === after.length &&
      before.every((value, index) => value === after[index])
    );
  }

  private sumTotal(lines: ResolvedLine[]): number {
    return lines.reduce(
      (sum, line) =>
        sum +
        computeLineAmounts(
          line.unitPrice,
          line.quantity,
          line.taxRate,
          line.discount ?? 0,
        ).total,
      0,
    );
  }

  private customerColumns(dto: UpdateQuotationCustomerDto) {
    return {
      customerIdentificationType: dto.customerIdentificationType,
      customerIdentification: dto.customerIdentification,
      customerIdentificationDv: dto.customerIdentificationDv ?? null,
      customerPartyType: dto.customerPartyType,
      customerTaxLevelCode: dto.customerTaxLevelCode,
      customerRegimen: dto.customerRegimen ?? null,
      customerCompanyName: dto.customerCompanyName ?? null,
      customerFirstName: dto.customerFirstName ?? null,
      customerFamilyName: dto.customerFamilyName ?? null,
      customerCountryCode: dto.customerCountryCode,
      customerDepartment: dto.customerDepartment,
      customerCity: dto.customerCity,
      customerAddressLine: dto.customerAddressLine,
      customerEmail: dto.customerEmail,
      customerPhone: dto.customerPhone ?? null,
    };
  }

  private async loadWithItems(id: string): Promise<Quotation> {
    // .withDeleted() disables TypeORM's automatic "deleted_at IS NULL" filter
    // for the quotation and every joined entity, so a line whose product was
    // later soft-deleted still resolves instead of coming back null (same
    // pattern as ProductsService.findOne() for department/group/brand).
    // The quotation's own soft-delete filter is re-added below.
    const quotation = await this.quotationsRepository
      .createQueryBuilder('quotation')
      .withDeleted()
      .leftJoinAndSelect('quotation.items', 'items')
      .leftJoinAndSelect('items.product', 'product')
      // The printed quotation shows each part's brand and who sold it.
      .leftJoinAndSelect('product.brand', 'brand')
      .leftJoinAndSelect('quotation.createdBy', 'createdBy')
      .leftJoinAndSelect('quotation.invoice', 'invoice')
      .leftJoinAndSelect('quotation.mergedInto', 'mergedInto')
      .where('quotation.id = :id', { id })
      .andWhere('quotation.deletedAt IS NULL')
      .getOne();
    if (!quotation) {
      throw new NotFoundException('Cotización no encontrada.');
    }
    return quotation;
  }

  private assertOpen(quotation: Quotation): void {
    if (quotation.cancelledAt) {
      throw new BadRequestException('Esta cotización ya fue anulada.');
    }
    if (quotation.invoicedAt) {
      throw new BadRequestException('Esta cotización ya fue facturada.');
    }
    if (quotation.completedAt) {
      throw new BadRequestException('Esta cotización ya fue completada.');
    }
    if (quotation.mergedAt) {
      throw new BadRequestException(
        `La cotización COT-${String(quotation.number).padStart(4, '0')} ya fue unida a otra.`,
      );
    }
  }

  /** Callers hold the 'quotations' numbering lock until the row is saved. */
  private async resolveNextNumber(): Promise<number> {
    const result = await this.quotationsRepository
      .createQueryBuilder('quotation')
      .select('MAX(quotation.number)', 'max')
      .getRawOne<{ max: string | null }>();
    return result?.max ? Number(result.max) + 1 : 1;
  }

  private movementNote(number: number, suffix: string): string {
    return `Cotización COT-${String(number).padStart(4, '0')} — ${suffix}`;
  }
}
