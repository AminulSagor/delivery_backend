import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { CodStatus, ParcelStatus } from '../../parcels/entities/parcel.entity';

// ValidationPipe converts number-typed fields before validation. Inspect the
// original value so empty strings and booleans cannot turn into cash amounts.
export const CashAmountInput = () =>
  Transform(({ obj, key }) => {
    const raw: unknown = obj[key];
    if (typeof raw === 'number') return raw;
    return typeof raw === 'string' && /^\d+(?:\.\d{1,2})?$/.test(raw.trim())
      ? Number(raw)
      : Number.NaN;
  });

export class HubActionCorrectionDto {
  @IsUUID()
  parcel_id: string;

  @IsEnum(ParcelStatus)
  action_status: ParcelStatus;

  @IsOptional()
  @IsEnum(CodStatus)
  cod_status?: CodStatus;
}

export class CollectCodDto {
  @IsNotEmpty()
  @CashAmountInput()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  counted_amount: number; // The manual "Counted Amount" from hub manager

  /** Selected rows. Required so confirmation can never clear unrelated parcels. */
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  parcel_ids: string[];

  /** Optional final status corrections applied before confirmation. */
  @IsOptional()
  @IsArray()
  @ArrayUnique(
    (correction: HubActionCorrectionDto | null) => correction?.parcel_id,
  )
  @ValidateNested({ each: true })
  @Type(() => HubActionCorrectionDto)
  corrections?: HubActionCorrectionDto[];
}
