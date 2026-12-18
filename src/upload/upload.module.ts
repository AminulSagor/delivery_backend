import { Module } from '@nestjs/common';
import { UploadController } from './upload.controller';
import { ConfigModule } from '@nestjs/config';
import { S3Service } from './s3-upload.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MerchantProfile } from '../merchant/entities/merchant-profile.entity';
import { Rider } from '../riders/entities/rider.entity';
import { Staff } from '../staff/entities/staff.entity';
import { HubExpense } from '../hubs/entities/hub-expense.entity';
import { HubTransferRecord } from '../hubs/entities/hub-transfer-record.entity';
import { UploadAccessService } from './upload-access.service';

@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forFeature([
      MerchantProfile,
      Rider,
      Staff,
      HubExpense,
      HubTransferRecord,
    ]),
  ],
  controllers: [UploadController],
  providers: [S3Service, UploadAccessService],
  exports: [S3Service],
})
export class UploadModule {}
