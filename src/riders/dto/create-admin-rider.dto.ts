import { OmitType } from '@nestjs/mapped-types';
import { Transform, TransformFnParams } from 'class-transformer';
import { IsOptional, IsString, IsUUID } from 'class-validator';
import { CreateRiderDto } from './create-rider.dto';

export class CreateAdminRiderDto extends OmitType(CreateRiderDto, [
  'hub_id',
  'permanent_address',
] as const) {
  @IsUUID()
  hub_id: string;

  @Transform(({ value }: TransformFnParams) =>
    typeof value === 'string' ? value.trim() : value,
  )
  declare present_address: string;

  @IsOptional()
  @IsString()
  @Transform(({ value }: TransformFnParams) =>
    typeof value === 'string' ? value.trim() : value,
  )
  permanent_address?: string | null;
}
