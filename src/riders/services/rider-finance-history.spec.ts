import {
  DataSource,
  EntitySchema,
  EntitySchemaRelationOptions,
  Repository,
} from 'typeorm';
import { BadRequestException } from '@nestjs/common';
import { PickupRequest } from '../../pickup-requests/entities/pickup-request.entity';
import { Parcel, ParcelStatus } from '../../parcels/entities/parcel.entity';
import { ParcelTrackingEvent } from '../../parcels/entities/parcel-tracking-event.entity';
import { Rider } from '../entities/rider.entity';
import { RiderSettlement } from '../../hubs/entities/rider-settlement.entity';
import { RiderFinanceSummaryMetric as Metric } from '../dto/rider-finance-summary-breakdown-query.dto';
import { RiderFinanceService } from './riders-finance.service';

type Row = Record<string, unknown>;
const reference = (target: string): EntitySchemaRelationOptions => ({
  type: 'many-to-one',
  target,
});
const refFields = (fields: string[], target: string) =>
  Object.fromEntries(fields.map((field) => [field, reference(target)]));
const schema = (
  name: string,
  tableName: string,
  fields: string[],
  relations: Record<string, EntitySchemaRelationOptions> = {},
  target?: typeof ParcelTrackingEvent,
) =>
  new EntitySchema<Row>({
    name,
    tableName,
    target,
    columns: {
      id: { type: String, primary: true },
      ...Object.fromEntries(
        fields.map((field) => [
          field,
          {
            type: field.endsWith('_at') ? Date : String,
            nullable: true,
          },
        ]),
      ),
    },
    relations,
  });

const Contact = schema(
  'Contact',
  'contacts',
  ['area', 'city', 'zone', 'business_name', 'business_address', 'phone_number'],
  refFields(['hub', 'merchant', 'user'], 'Contact'),
);
const RiderRow = schema(
  'RiderRow',
  'riders',
  [
    'user_id',
    'hub_id',
    'created_at',
    'fixed_salary',
    'commission_per_delivery',
  ],
  refFields(['user', 'hub'], 'Contact'),
);
const PickupRow = schema(
  'PickupRow',
  'pickup_requests',
  [
    'completed_by_rider_id',
    'assigned_rider_id',
    'status',
    'picked_up_at',
    'rider_assigned_at',
    'picked_up_count',
    'request_code',
  ],
  { store: reference('Contact'), assignedRider: reference('RiderRow') },
);
const ParcelRow = schema(
  'ParcelRow',
  'parcels',
  [
    'assigned_rider_id',
    'status',
    'rider_action_rider_id',
    'rider_action_at',
    'rider_action_status',
    'is_return_parcel',
    'original_parcel_id',
    'is_price_changed',
    'price_changed_at',
    'delivered_at',
    'completed_at',
    'updated_at',
    'assigned_at',
    'cod_amount',
    'cod_collected_amount',
    'cod_cleared_at',
    'parcel_tx_id',
    'tracking_number',
    'merchant_order_id',
    'customer_name',
    'customer_phone',
    'customer_address',
    'delivery_area',
  ],
  {
    ...refFields(
      [
        'merchant',
        'customer',
        'store',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
      'Contact',
    ),
    assignedRider: reference('RiderRow'),
  },
);
const EventRow = schema(
  'ParcelTrackingEvent',
  'parcel_tracking_events',
  ['parcel_id', 'occurred_at', 'actor_id', 'actor_type', 'to_status', 'source'],
  {},
  ParcelTrackingEvent,
);

describe('Rider finance history queries', () => {
  let db: DataSource;
  let service: RiderFinanceService;
  const start = '2026-12-11';
  const end = start;
  const day = new Date('2026-12-11T00:00:00Z');
  const boundary = new Date('2026-12-10T18:00:00Z');

  beforeAll(async () => {
    db = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [Contact, RiderRow, PickupRow, ParcelRow, EventRow],
    });
    await db.initialize();
    // Build only the in-memory test tables. No project schema or database is used.
    for (const entity of db.entityMetadatas) {
      const columns = entity.columns.map(
        (column) =>
          '"' +
          column.databaseName +
          '" ' +
          (column.isPrimary ? 'TEXT PRIMARY KEY' : ''),
      );
      await db.query(
        'CREATE TABLE "' + entity.tableName + '" (' + columns.join(', ') + ')',
      );
    }
    const riders = db.getRepository(RiderRow);
    const parcels = db.getRepository(ParcelRow);
    const pickups = db.getRepository(PickupRow);
    const events = db.getRepository(EventRow);
    await riders.insert([
      { id: 'rider-1', user_id: 'user-1', created_at: day },
      { id: 'rider-2', user_id: 'user-2', created_at: day },
    ]);
    const regular = {
      assigned_rider_id: 'rider-1',
      is_return_parcel: 0,
      is_price_changed: 0,
      delivered_at: day,
      updated_at: day,
    };
    await parcels.insert([
      {
        ...regular,
        id: 'legacy',
        customer_name: 'Zahara',
        status: ParcelStatus.DELIVERED,
        delivered_at: boundary,
      },
      {
        ...regular,
        id: 'earlier',
        status: ParcelStatus.DELIVERED,
        delivered_at: new Date(boundary.getTime() - 1),
      },
      {
        ...regular,
        id: 'outside-end',
        status: ParcelStatus.DELIVERED,
        delivered_at: new Date('2026-12-11T18:00:00Z'),
      },
      {
        ...regular,
        id: 'reassigned',
        assigned_rider_id: 'rider-2',
        rider_action_rider_id: 'rider-2',
        rider_action_at: day,
        rider_action_status: ParcelStatus.PARTIAL_DELIVERY,
        status: ParcelStatus.PARTIAL_DELIVERY,
      },
      {
        ...regular,
        id: 'other-rider',
        assigned_rider_id: 'rider-2',
        customer_name: 'Zahara',
        status: ParcelStatus.DELIVERED,
      },
      {
        ...regular,
        id: 'paid-return',
        status: ParcelStatus.RETURNED_TO_HUB,
        rider_action_rider_id: 'rider-1',
        rider_action_at: day,
        rider_action_status: ParcelStatus.PAID_RETURN,
      },
      { ...regular, id: 'source', status: ParcelStatus.RETURN_TO_MERCHANT },
      {
        ...regular,
        id: 'handover',
        is_return_parcel: 1,
        original_parcel_id: 'source',
        status: ParcelStatus.RETURN_TO_MERCHANT,
        rider_action_rider_id: 'rider-1',
        rider_action_at: day,
        rider_action_status: ParcelStatus.RETURN_TO_MERCHANT,
      },
      {
        ...regular,
        id: 'price',
        is_price_changed: 1,
        price_changed_at: day,
        status: ParcelStatus.DELIVERED,
      },
    ]);
    const event = {
      parcel_id: 'reassigned',
      actor_id: 'rider-1',
      actor_type: 'RIDER',
      source: 'DELIVERY_VERIFICATION',
      to_status: ParcelStatus.DELIVERED,
      occurred_at: day,
    };
    await events.insert([
      { ...event, id: 'event-1' },
      { ...event, id: 'event-2' },
    ]);
    await pickups.insert([
      {
        id: 'received',
        request_code: 'REQ-42',
        completed_by_rider_id: 'rider-1',
        status: 'PICKED_UP',
        picked_up_at: day,
        picked_up_count: 3,
      },
      {
        id: 'awaiting',
        request_code: 'REQ-43',
        completed_by_rider_id: 'rider-1',
        status: 'CONFIRMED',
        picked_up_at: day,
        picked_up_count: 4,
      },
      {
        id: 'other',
        request_code: 'REQ-44',
        completed_by_rider_id: 'rider-2',
        status: 'PICKED_UP',
        picked_up_at: day,
        picked_up_count: 5,
      },
    ]);
    service = new RiderFinanceService(
      riders as unknown as Repository<Rider>,
      parcels as unknown as Repository<Parcel>,
      pickups as unknown as Repository<PickupRequest>,
      {
        findOne: jest.fn().mockResolvedValue(null),
      } as unknown as Repository<RiderSettlement>,
    );
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  it('uses the same scoped totals for every summary list and excludes out-of-day rows', async () => {
    const summary = await service.getFinanceSummaryByUserId(
      'user-1',
      start,
      end,
    );
    expect(summary.summary).toMatchObject({
      delivered: 2,
      partially_delivered: 0,
      return: 0,
      paid_return: 1,
      pickup: 3,
      exchanged: 0,
      return_to_merchant: 1,
      price_change: 1,
      total_parcel: 7,
    });
    for (const metric of Object.values(Metric)) {
      const list = await service.getFinanceSummaryBreakdownByUserId(
        'user-1',
        metric,
        start,
        end,
      );
      expect(list.total).toBe(summary.summary[metric]);
      expect(list.date_range).toEqual(summary.summary.date_range);
    }
    const pickups = await service.getFinanceSummaryBreakdownByUserId(
      'user-1',
      Metric.PICKUP,
      start,
      end,
      1,
      1,
      'req-42',
    );
    expect(pickups).toMatchObject({
      item_type: 'pickup_request',
      total: 3,
      list_count: 1,
      items: [{ id: 'received' }],
    });
  });

  it('deduplicates prior attempts, filters before paging and keeps other riders out of search results', async () => {
    const first = await service.getFinanceSummaryBreakdownByUserId(
      'user-1',
      Metric.DELIVERED,
      start,
      end,
      1,
      1,
    );
    const second = await service.getFinanceSummaryBreakdownByUserId(
      'user-1',
      Metric.DELIVERED,
      start,
      end,
      2,
      1,
    );
    const search = await service.getFinanceSummaryBreakdownByUserId(
      'user-1',
      Metric.DELIVERED,
      start,
      end,
      1,
      1,
      'zahara',
    );
    expect(first.items.map(({ id }) => id)).toEqual(['reassigned']);
    expect(second.items.map(({ id }) => id)).toEqual(['legacy']);
    expect(search).toMatchObject({ total: 1, items: [{ id: 'legacy' }] });
    const other = await service.getFinanceSummaryBreakdownByUserId(
      'user-2',
      Metric.DELIVERED,
      start,
      end,
    );
    expect(other.items.map(({ id }) => id)).toEqual(['other-rider']);
  });

  it.each([
    [start, undefined],
    ['2026-02-30', end],
    ['2026-12-12', end],
  ])(
    'rejects invalid date windows %s through %s before reading history',
    async (from, to) => {
      await expect(
        service.getFinanceSummaryBreakdownByUserId(
          'user-1',
          Metric.DELIVERED,
          from,
          to,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );
});
