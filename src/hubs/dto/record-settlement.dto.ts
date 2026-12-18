import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsNumber,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { CashAmountInput } from './collect-cod.dto';

export class RecordSettlementDto {
  @CashAmountInput()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Cash received must be a number with max 2 decimal places' },
  )
  @Min(0, { message: 'Cash received cannot be negative' })
  @Max(99999999.99)
  cash_received: number;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  parcel_ids: string[];
}
