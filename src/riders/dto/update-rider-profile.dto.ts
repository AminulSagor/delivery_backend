import {
  IsString,
  IsOptional,
  Matches,
} from 'class-validator';

export class UpdateRiderProfileDto {
  @IsString()
  @IsOptional()
  full_name?: string;

  @IsString()
  @IsOptional()
  @Matches(/^01[0-9]{9}$/, {
    message: 'Phone must be a valid Bangladesh number (01XXXXXXXXX)',
  })
  phone?: string;

}
