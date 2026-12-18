import { IsDateString, IsOptional } from 'class-validator';

export class VerifyPayoutMethodDto {
  @IsOptional()
  @IsDateString()
  expected_updated_at?: string;
}
