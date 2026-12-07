import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import {
  ALLOWED_REGIMEN_VALUES,
  INVALID_REGIMEN_MESSAGE,
} from '../../common/constants/regimen.constant';

export class UpdateCustomerDto {
  @ApiPropertyOptional({ example: 'NIT' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsString()
  @IsNotEmpty()
  identificationType?: string;

  @ApiPropertyOptional({ example: '830033494' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  identification?: string;

  @ApiPropertyOptional({
    example: '7',
    description:
      'Dígito de verificación — solo aplica para identificationType NIT.',
  })
  @IsOptional()
  @IsString()
  identificationDv?: string;

  @ApiPropertyOptional({
    example: 'PERSONA_JURIDICA',
    enum: ['PERSONA_JURIDICA', 'PERSONA_NATURAL'],
  })
  @IsOptional()
  @IsIn(['PERSONA_JURIDICA', 'PERSONA_NATURAL'])
  partyType?: string;

  @ApiPropertyOptional({ description: 'Required for PERSONA_JURIDICA.' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsString()
  companyName?: string;

  @ApiPropertyOptional({ description: 'Required for PERSONA_NATURAL.' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsString()
  firstName?: string;

  @ApiPropertyOptional({ description: 'Required for PERSONA_NATURAL.' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsString()
  familyName?: string;

  @ApiPropertyOptional({ example: 'COMUN' })
  @IsOptional()
  @IsString()
  taxLevelCode?: string;

  @ApiPropertyOptional({
    enum: ALLOWED_REGIMEN_VALUES,
    description: "Customer's régimen as Dataico takes it; '' for none.",
  })
  @IsOptional()
  @IsIn(ALLOWED_REGIMEN_VALUES, { message: INVALID_REGIMEN_MESSAGE })
  regimen?: string;

  @ApiPropertyOptional({ example: 'CO' })
  @IsOptional()
  @IsString()
  countryCode?: string;

  @ApiPropertyOptional({ example: '11', description: 'DANE department code.' })
  @IsOptional()
  @IsString()
  department?: string;

  @ApiPropertyOptional({ example: '001', description: 'DANE city code.' })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  addressLine?: string;

  @ApiPropertyOptional({
    example: 'TALLER DE PEPITO PEREZ',
    description: 'Taller — local-only, printed on the quotation.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsString()
  @MaxLength(255)
  workshop?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  responsableIva?: boolean;
}
