import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMerchantUserId1797120000000 implements MigrationInterface {
  name = 'AddMerchantUserId1797120000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE SEQUENCE "merchant_user_id_seq"
        AS integer MINVALUE 100000 MAXVALUE 999999 START WITH 100000 NO CYCLE
    `);

    // PostgreSQL evaluates the sequence default separately for each existing row.
    await queryRunner.query(`
      ALTER TABLE "merchants"
        ADD COLUMN "merchant_user_id" integer NOT NULL
          DEFAULT nextval('merchant_user_id_seq'::regclass),
        ADD CONSTRAINT "UQ_merchants_merchant_user_id" UNIQUE ("merchant_user_id"),
        ADD CONSTRAINT "CHK_merchants_merchant_user_id"
          CHECK ("merchant_user_id" BETWEEN 100000 AND 999999)
    `);

    await queryRunner.query(`
      ALTER SEQUENCE "merchant_user_id_seq" OWNED BY "merchants"."merchant_user_id"
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // PostgreSQL also drops the sequence owned by the column.
    await queryRunner.query(`
      ALTER TABLE "merchants" DROP COLUMN "merchant_user_id"
    `);
  }
}
