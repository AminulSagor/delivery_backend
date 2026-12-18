import { MigrationInterface, QueryRunner } from 'typeorm';

export class DefaultMerchantAdvancePaymentOff1797206400000
  implements MigrationInterface
{
  name = 'DefaultMerchantAdvancePaymentOff1797206400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "merchants" ALTER COLUMN "is_advance_payment_disabled" SET DEFAULT TRUE',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "merchants" ALTER COLUMN "is_advance_payment_disabled" SET DEFAULT FALSE',
    );
  }
}
