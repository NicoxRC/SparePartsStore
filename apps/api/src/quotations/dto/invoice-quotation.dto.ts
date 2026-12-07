import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  ValidateNested,
} from 'class-validator';
import {
  ALLOWED_REGIMEN_VALUES,
  INVALID_REGIMEN_MESSAGE,
} from '../../common/constants/regimen.constant';

/** Only used when invoicing a quotation "a nombre de otro cliente". */
export class InvoiceQuotationCustomerDto {
  @ApiProperty({ example: 'NIT' })
  @IsString()
  @IsNotEmpty()
  customerIdentificationType: string;

  @ApiProperty({ example: '830033494' })
  @IsString()
  @IsNotEmpty()
  customerIdentification: string;

  @ApiProperty({ example: 'PERSONA_JURIDICA' })
  @IsString()
  @IsNotEmpty()
  customerPartyType: string;

  @ApiProperty({ example: 'COMUN' })
  @IsString()
  @IsNotEmpty()
  customerTaxLevelCode: string;

  @ApiPropertyOptional({
    enum: ALLOWED_REGIMEN_VALUES,
    description: "Customer's régimen as Dataico takes it; '' for none.",
  })
  @IsOptional()
  @IsIn(ALLOWED_REGIMEN_VALUES, { message: INVALID_REGIMEN_MESSAGE })
  customerRegimen?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerCompanyName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerFirstName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerFamilyName?: string;

  @ApiProperty({ example: 'CO' })
  @IsString()
  @IsNotEmpty()
  customerCountryCode: string;

  @ApiProperty({ example: '11' })
  @IsString()
  @IsNotEmpty()
  customerDepartment: string;

  @ApiProperty({ example: '001' })
  @IsString()
  @IsNotEmpty()
  customerCity: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  customerAddressLine: string;

  @ApiProperty()
  @IsEmail()
  customerEmail: string;
}

export class InvoiceQuotationDto {
  @ApiPropertyOptional({
    description:
      'Only meaningful when paymentMeansType is CREDITO — defaults to today otherwise.',
  })
  @IsOptional()
  @IsDateString()
  paymentDate?: string;

  @ApiProperty({
    example: 'CASH',
    description:
      'CASH, BANK_TRANSFER, CARD or MIXED (pago mixto, needs cashAmount).',
  })
  @IsString()
  @IsNotEmpty()
  paymentMeans: string;

  @ApiPropertyOptional({
    example: 50000,
    description:
      'Only with paymentMeans MIXED: the part paid in cash. Must be less than the total; the rest is the transfer.',
  })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  cashAmount?: number;

  @ApiProperty({ example: 'DEBITO' })
  @IsString()
  @IsNotEmpty()
  paymentMeansType: string;

  @ApiProperty({
    description:
      'true = bill to the same customer data already on the quotation. false = bill to `customer` instead.',
  })
  @IsBoolean()
  useSameCustomer: boolean;

  @ApiPropertyOptional({
    type: InvoiceQuotationCustomerDto,
    description: 'Required when useSameCustomer is false.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => InvoiceQuotationCustomerDto)
  customer?: InvoiceQuotationCustomerDto;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  notes?: string[];
}
