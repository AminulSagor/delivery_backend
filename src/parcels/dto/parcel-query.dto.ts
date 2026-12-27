import { Transform, Type } from 'class-transformer';

import {
  IsOptional,
  IsEnum,
  IsUUID,
  IsInt,
  Min,
  Max,
  IsIn,
  IsString,
  IsNumber,
  IsDateString,
  IsBoolean,
} from 'class-validator';

import { PaginationDto } from '../../common/dto/pagination.dto';
import { ParcelStatus, PaymentStatus } from '../entities/parcel.entity';
import { DeliveryType } from '../../common/enums/delivery-type.enum';
import {
  MERCHANT_ACTIVE_PARCEL_STATUSES,
  MerchantActiveParcelStatus,
} from '../merchant-active-parcel-statuses';

export type ParcelStatusQuery = ParcelStatus | 'ACTIVE';

export enum ParcelAssignmentFilter {
  UNASSIGNED = 'UNASSIGNED',
  RIDER = 'RIDER',
  THIRD_PARTY = 'THIRD_PARTY',
}

export class ParcelQueryDto extends PaginationDto {
  @IsOptional()
  @IsIn(['true', 'false'])
  includeStatusOptions?: string;

  @IsOptional()
  @IsIn([...Object.values(ParcelStatus), 'ACTIVE'], {
    message: 'Invalid parcel status. Use a valid status or ACTIVE',
  })
  status?: ParcelStatusQuery;

  @IsOptional()
  @IsIn(MERCHANT_ACTIVE_PARCEL_STATUSES)
  activeStatus?: MerchantActiveParcelStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Days must be an integer' })
  @Min(1, { message: 'Days must be at least 1' })
  @Max(365, { message: 'Days cannot exceed 365' })
  days?: number;

  @IsOptional()
  @IsDateString({}, { message: 'Invalid start date' })
  startDate?: string;

  @IsOptional()
  @IsDateString({}, { message: 'Invalid end date' })
  endDate?: string;

  @IsOptional()
  @IsEnum(PaymentStatus, { message: 'Invalid payment status' })
  paymentStatus?: PaymentStatus;

  @IsOptional()
  @IsUUID('4', { message: 'Invalid store ID' })
  storeId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'Invalid merchant ID' })
  merchantId?: string;

  @IsOptional()
  @IsString({ message: 'Customer name must be a string' })
  customerName?: string;

  @IsOptional()
  @IsString({ message: 'Customer phone must be a string' })
  customerPhone?: string;

  @IsOptional()
  @IsString({ message: 'Merchant name must be a string' })
  merchantName?: string;

  @IsOptional()
  @IsString({ message: 'Area must be a string' })
  area?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Minimum amount must be a number' })
  @Min(0, { message: 'Minimum amount cannot be negative' })
  minAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Maximum amount must be a number' })
  @Min(0, { message: 'Maximum amount cannot be negative' })
  maxAmount?: number;

  @IsOptional()
  @IsEnum(DeliveryType, { message: 'Invalid delivery type' })
  deliveryType?: DeliveryType;

  @IsOptional()
  @IsUUID('4', { message: 'Invalid hub ID' })
  hubId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'Invalid rider ID' })
  riderId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'Invalid third-party provider ID' })
  providerId?: string;

  @IsOptional()
  @IsEnum(ParcelAssignmentFilter, {
    message: 'Assignment must be UNASSIGNED, RIDER, or THIRD_PARTY',
  })
  assignment?: ParcelAssignmentFilter;

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  history?: boolean;
}
