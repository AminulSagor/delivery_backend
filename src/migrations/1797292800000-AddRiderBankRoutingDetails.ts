import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRiderBankRoutingDetails1797292800000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "riders"
        ADD COLUMN "bank_account_holder_name" varchar(255),
        ADD COLUMN "bank_routing_number" varchar(9)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "riders"
        DROP COLUMN "bank_routing_number",
        DROP COLUMN "bank_account_holder_name"
    `);
  }
}
