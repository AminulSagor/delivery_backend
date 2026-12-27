import { IsOptional, IsEnum, IsIn, IsUUID, IsString, MaxLength } from 'class-validator';
import { ParcelQueryDto } from '../../parcels/dto/parcel-query.dto';
import { CodStatus } from '../../parcels/entities/parcel.entity';

export class HubParcelQueryDto extends ParcelQueryDto {
  @IsOptional()
  @IsIn(['true', 'false'])
  confirmable_only?: string;

  @IsOptional()
  @IsUUID('4', { message: 'Invalid rider ID' })
  rider_id?: string;

  @IsOptional()
  @IsUUID('4', { message: 'Invalid provider ID' })
  provider_id?: string;

  @IsOptional()
  @IsEnum(CodStatus, { message: 'Invalid COD status' })
  codStatus?: CodStatus;
}

export class HubTransferParcelQueryDto extends HubParcelQueryDto {
  @IsOptional()
  @IsIn(['true', 'false'])
  returnOnly?: string;
}

export class HubParcelAssignmentQueryDto extends HubParcelQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  scan?: string;
}
