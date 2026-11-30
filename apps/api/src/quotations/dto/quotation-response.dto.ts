import { ApiProperty } from '@nestjs/swagger';
import { QuotationItem } from '../entities/quotation-item.entity';
import { Quotation } from '../entities/quotation.entity';
import {
  QuotationNoteResponseDto,
  QuotationPaymentResponseDto,
} from './quotation-activity.dto';

export class QuotationItemResponseDto {
  @ApiProperty() id: string;
  @ApiProperty({ nullable: true, type: String })
  productId: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'null for a one-off line (not a catalog product).',
  })
  productReference: string | null;
  @ApiProperty() productDescription: string;
  @ApiProperty({ nullable: true, type: String })
  productBrand: string | null;
  @ApiProperty() quantity: number;
  @ApiProperty() taxRate: number;
  @ApiProperty({ nullable: true }) discount: number | null;
  @ApiProperty({ description: 'Locked price — see entity docstring.' })
  unitPrice: number;

  static fromEntity(item: QuotationItem): QuotationItemResponseDto {
    const dto = new QuotationItemResponseDto();
    dto.id = item.id;
    dto.productId = item.product?.id ?? null;
    dto.productReference = item.product?.reference ?? null;
    dto.productDescription =
      item.product?.description ?? item.description ?? '';
    dto.productBrand = item.product?.brand?.name ?? null;
    dto.quantity = item.quantity;
    dto.taxRate = Number(item.taxRate);
    dto.discount = item.discount;
    dto.unitPrice = item.unitPrice;
    return dto;
  }
}

export class QuotationResponseDto {
  @ApiProperty() id: string;
  @ApiProperty() number: number;
  @ApiProperty({
    enum: ['open', 'invoiced', 'completed', 'cancelled', 'merged'],
  })
  status: 'open' | 'invoiced' | 'completed' | 'cancelled' | 'merged';
  @ApiProperty() customerIdentificationType: string;
  @ApiProperty() customerIdentification: string;
  @ApiProperty({ nullable: true }) customerIdentificationDv: string | null;
  @ApiProperty() customerPartyType: string;
  @ApiProperty() customerTaxLevelCode: string;
  @ApiProperty({ nullable: true }) customerRegimen: string | null;
  @ApiProperty({ nullable: true }) customerCompanyName: string | null;
  @ApiProperty({ nullable: true }) customerFirstName: string | null;
  @ApiProperty({ nullable: true }) customerFamilyName: string | null;
  @ApiProperty() customerCountryCode: string;
  @ApiProperty() customerDepartment: string;
  @ApiProperty() customerCity: string;
  @ApiProperty() customerAddressLine: string;
  @ApiProperty() customerEmail: string;
  @ApiProperty({ nullable: true }) customerPhone: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    required: false,
    description:
      "The saved customer's taller, read live from `customers` — only on the detail (it's printed under the address).",
  })
  customerWorkshop?: string | null;
  @ApiProperty({
    nullable: true,
    description: 'The observation typed when the quotation was made.',
  })
  notes: string | null;
  @ApiProperty() totalAmount: number;
  @ApiProperty({
    description:
      'Sum of the abonos that were not voided — what the customer has already paid toward totalAmount (see the cartera).',
  })
  paidAmount: number;
  @ApiProperty({ nullable: true }) invoiceId: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'The quotation this one was merged into, when status is merged.',
  })
  mergedIntoId: string | null;
  @ApiProperty({ nullable: true, type: Number })
  mergedIntoNumber: number | null;
  @ApiProperty() createdAt: string;
  @ApiProperty({
    description:
      'Last time the quotation changed — its items are the only thing editable while open, so on an open quotation this is when something was last added or removed (informative only — the payment term counts from createdAt).',
  })
  lastChangedAt: string;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Who made the quotation (the "vendedor" on the printout).',
  })
  createdByName: string | null;
  @ApiProperty({ type: [QuotationItemResponseDto], required: false })
  items?: QuotationItemResponseDto[];
  @ApiProperty({
    type: [QuotationPaymentResponseDto],
    required: false,
    description:
      'Its abonos, oldest first, voided ones included — only on the detail. Registered in the cartera.',
  })
  payments?: QuotationPaymentResponseDto[];
  @ApiProperty({
    type: [QuotationNoteResponseDto],
    required: false,
    description:
      'Notes history written by staff, newest first — only on the detail. Not the same as `notes`.',
  })
  quotationNotes?: QuotationNoteResponseDto[];

  static fromEntity(
    quotation: Quotation,
    includeItems = false,
    paidAmount = 0,
  ): QuotationResponseDto {
    const dto = new QuotationResponseDto();
    dto.id = quotation.id;
    dto.number = quotation.number;
    dto.status = quotation.cancelledAt
      ? 'cancelled'
      : quotation.mergedAt
        ? 'merged'
        : quotation.invoicedAt
          ? 'invoiced'
          : quotation.completedAt
            ? 'completed'
            : 'open';
    dto.customerIdentificationType = quotation.customerIdentificationType;
    dto.customerIdentification = quotation.customerIdentification;
    dto.customerIdentificationDv = quotation.customerIdentificationDv;
    dto.customerPartyType = quotation.customerPartyType;
    dto.customerTaxLevelCode = quotation.customerTaxLevelCode;
    dto.customerRegimen = quotation.customerRegimen;
    dto.customerCompanyName = quotation.customerCompanyName;
    dto.customerFirstName = quotation.customerFirstName;
    dto.customerFamilyName = quotation.customerFamilyName;
    dto.customerCountryCode = quotation.customerCountryCode;
    dto.customerDepartment = quotation.customerDepartment;
    dto.customerCity = quotation.customerCity;
    dto.customerAddressLine = quotation.customerAddressLine;
    dto.customerEmail = quotation.customerEmail;
    dto.customerPhone = quotation.customerPhone;
    dto.notes = quotation.notes;
    dto.totalAmount = quotation.totalAmount;
    dto.paidAmount = paidAmount;
    dto.invoiceId = quotation.invoice?.id ?? null;
    dto.mergedIntoId = quotation.mergedInto?.id ?? null;
    dto.mergedIntoNumber = quotation.mergedInto?.number ?? null;
    dto.createdAt = quotation.createdAt.toISOString();
    dto.lastChangedAt = quotation.updatedAt.toISOString();
    dto.createdByName = quotation.createdBy
      ? `${quotation.createdBy.firstName} ${quotation.createdBy.lastName}`.trim()
      : null;
    if (includeItems) {
      dto.items = quotation.items.map((item) =>
        QuotationItemResponseDto.fromEntity(item),
      );
    }
    return dto;
  }
}
