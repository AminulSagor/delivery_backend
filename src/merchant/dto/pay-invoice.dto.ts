import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { PickType } from '@nestjs/mapped-types';

export class PayInvoiceDto {
  @IsUUID('4')
  account_id: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  payment_reference?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class BulkPayInvoicesDto extends PayInvoiceDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  invoice_ids: string[];
}

export class ExportEblInvoicesDto extends PickType(BulkPayInvoicesDto, ['invoice_ids', 'account_id'] as const) {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  batch_no: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  transaction_type: string;
}
