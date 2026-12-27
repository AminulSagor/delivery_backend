import {
  IsString,
  IsEmail,
  IsEnum,
  IsOptional,
  IsNotEmpty,
  Matches,
  IsNumber,
  Min,
  MinLength,
  MaxLength,
} from 'class-validator';
import { BikeType } from '../entities/rider.entity';
import { Transform, TransformFnParams } from 'class-transformer';

const blankStringToNull = ({ value }: TransformFnParams): unknown => {
  const input: unknown = value;
  return typeof input === 'string' && input.trim() === '' ? null : input;
};

export class CreateRiderDto {
  // User fields
  @IsString()
  @IsNotEmpty()
  full_name: string;

  @IsString()
  @Matches(/^01[0-9]{9}$/, {
    message: 'Phone must be a valid Bangladesh number (01XXXXXXXXX)',
  })
  phone: string;

  @IsEmail()
  @IsOptional()
  email?: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  password: string;

  // Rider-specific fields
  @IsString()
  @IsOptional()
  photo?: string;

  @IsString()
  @Matches(/^01[0-9]{9}$/, {
    message: 'Guardian phone must be a valid Bangladesh number',
  })
  guardian_mobile_no: string;

  @IsEnum(BikeType, { message: 'Invalid bike type' })
  bike_type: BikeType;

  @IsString()
  @IsOptional()
  @Transform(blankStringToNull)
  nid_number?: string | null;

  @IsString()
  @IsOptional()
  @Transform(blankStringToNull)
  license_no?: string | null;

  @IsString()
  @IsNotEmpty()
  present_address: string;

  @IsString()
  @IsNotEmpty()
  permanent_address: string;

  @IsNumber()
  @Min(0, { message: 'Fixed salary cannot be negative' })
  fixed_salary: number;

  /**
   * Commission per delivered parcel (flat rate in BDT)
   * This is NOT a percentage - it's a fixed amount per delivery
   * e.g., 20 means rider gets 20 BDT for each delivered parcel
   */
  @IsNumber()
  @Min(0, { message: 'Commission per delivery cannot be negative' })
  commission_per_delivery: number;

  // Bank Information
  @IsString()
  @IsOptional()
  bank_name?: string;

  @IsString()
  @IsOptional()
  bank_account_number?: string;

  @IsString()
  @IsOptional()
  bank_branch?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  bank_account_holder_name?: string;

  @IsOptional()
  @Matches(/^\d{9}$/, { message: 'Bank routing number must contain 9 digits' })
  bank_routing_number?: string;

  // Documents
  @IsString()
  @IsOptional()
  nid_front_photo?: string;

  @IsString()
  @IsOptional()
  nid_back_photo?: string;

  @IsString()
  @IsOptional()
  license_front_photo?: string;

  @IsString()
  @IsOptional()
  license_back_photo?: string;

  @IsString()
  @IsOptional()
  parent_nid_front_photo?: string;

  @IsString()
  @IsOptional()
  parent_nid_back_photo?: string;

  // Hub assignment (only for Admin)
  @IsString()
  @IsOptional()
  hub_id?: string;
}
