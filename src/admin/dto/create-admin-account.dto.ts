import {
  IsString,
  IsNotEmpty,
  IsEnum,
  IsOptional,
  IsNumber,
  Min,
  Max,
  MaxLength,
  ValidateIf,
  IsBoolean,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { AccountProviderType } from '../../common/enums/account-type.enum';
import { PartialType } from '@nestjs/mapped-types';

const trimText = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateAdminAccountDto {
  @Transform(trimText)
  @IsNotEmpty()
  @IsString()
  @MaxLength(100)
  account_name: string;

  @ValidateIf(
    (dto: CreateAdminAccountDto, value: unknown) =>
      dto.provider_type !== AccountProviderType.CASH || value !== undefined,
  )
  @Transform(trimText)
  @IsNotEmpty()
  @IsString()
  @MaxLength(50)
  account_number?: string;

  @ValidateIf(
    (dto: CreateAdminAccountDto, value: unknown) =>
      dto.provider_type !== AccountProviderType.CASH || value !== undefined,
  )
  @Transform(trimText)
  @IsNotEmpty()
  @IsString()
  @MaxLength(100)
  account_holder_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  district?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  branch_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  routing?: string;

  @IsNotEmpty()
  @IsEnum(AccountProviderType)
  provider_type: AccountProviderType;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9_999_999_999_999.99)
  opening_balance?: number;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class UpdateAdminAccountDto extends PartialType(CreateAdminAccountDto) {
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}
