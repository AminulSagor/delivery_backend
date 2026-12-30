import { MigrationInterface, QueryRunner } from 'typeorm';

export class BackfillReturnParcelCarrybeeLocation1798588800000
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE parcels AS parcel
      SET recipient_carrybee_city_id = store.carrybee_city_id,
          recipient_carrybee_zone_id = store.carrybee_zone_id
      FROM stores AS store
      WHERE parcel.is_return_parcel IS TRUE
        AND store.id = parcel.store_id
        AND btrim(parcel.customer_address) = btrim(store.business_address)
        AND btrim(store.business_address) <> ''
        AND store.carrybee_city_id > 0
        AND store.carrybee_zone_id > 0
        AND (
          COALESCE(parcel.recipient_carrybee_city_id, 0) <= 0 OR
          COALESCE(parcel.recipient_carrybee_zone_id, 0) <= 0
        )
        AND (
          COALESCE(parcel.recipient_carrybee_city_id, 0) <= 0 OR
          parcel.recipient_carrybee_city_id = store.carrybee_city_id
        )
        AND (
          COALESCE(parcel.recipient_carrybee_zone_id, 0) <= 0 OR
          parcel.recipient_carrybee_zone_id = store.carrybee_zone_id
        )
        AND EXISTS (
          SELECT 1 FROM coverage_areas AS coverage
          WHERE coverage.city_id = store.carrybee_city_id
            AND coverage.zone_id = store.carrybee_zone_id
        )
    `);
  }

  async down(_queryRunner: QueryRunner): Promise<void> {
    // Preserve verified IDs because they may already have been used for assignment.
  }
}
