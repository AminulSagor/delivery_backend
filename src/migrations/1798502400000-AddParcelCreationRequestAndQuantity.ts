import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddParcelCreationRequestAndQuantity1798502400000
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "parcels"
        ADD COLUMN "creation_request_key" uuid,
        ADD COLUMN "creation_request_fingerprint" varchar(64),
        ADD COLUMN "quantity" integer NOT NULL DEFAULT 1
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_parcels_merchant_creation_request"
      ON "parcels" ("merchant_id", "creation_request_key")
      WHERE "creation_request_key" IS NOT NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX "UQ_parcels_merchant_creation_request"');
    await queryRunner.query(`
      ALTER TABLE "parcels"
        DROP COLUMN "quantity",
        DROP COLUMN "creation_request_fingerprint",
        DROP COLUMN "creation_request_key"
    `);
  }
}
