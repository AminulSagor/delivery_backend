import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Repository,
  Between,
  In,
  ObjectLiteral,
  SelectQueryBuilder,
} from 'typeorm';
import { Rider } from '../entities/rider.entity';
import { Parcel, ParcelStatus } from '../../parcels/entities/parcel.entity';
import { PickupRequest } from '../../pickup-requests/entities/pickup-request.entity';
import { RiderSettlement } from '../../hubs/entities/rider-settlement.entity';
import { PickupRequestStatus } from '../../common/enums/pickup-request-status.enum';
import { subDays } from 'date-fns';
import {
  getDhakaMonthToDateRange,
  getDhakaCompletedMonthShare,
  getDhakaTodayRange,
} from '../../common/utils/dhaka-date.util';
import { RiderFinanceSummaryMetric } from '../dto/rider-finance-summary-breakdown-query.dto';
import { ParcelTrackingEvent } from '../../parcels/entities/parcel-tracking-event.entity';
import { ParcelTrackingActorType } from '../../parcels/parcel-tracking.types';

const PARCEL_METRIC_STATUS = {
  [RiderFinanceSummaryMetric.DELIVERED]: ParcelStatus.DELIVERED,
  [RiderFinanceSummaryMetric.PARTIALLY_DELIVERED]:
    ParcelStatus.PARTIAL_DELIVERY,
  [RiderFinanceSummaryMetric.EXCHANGED]: ParcelStatus.EXCHANGE,
  [RiderFinanceSummaryMetric.RETURN]: ParcelStatus.RETURNED,
  [RiderFinanceSummaryMetric.PAID_RETURN]: ParcelStatus.PAID_RETURN,
  [RiderFinanceSummaryMetric.RETURN_TO_MERCHANT]:
    ParcelStatus.RETURN_TO_MERCHANT,
};

type ParcelMetric = Exclude<
  RiderFinanceSummaryMetric,
  RiderFinanceSummaryMetric.PICKUP
>;
type DateRange = { summaryStart: Date; summaryEnd: Date };

@Injectable()
export class RiderFinanceService {
  constructor(
    @InjectRepository(Rider)
    private riderRepository: Repository<Rider>,
    @InjectRepository(Parcel)
    private parcelRepository: Repository<Parcel>,
    @InjectRepository(PickupRequest)
    private pickupRequestRepository: Repository<PickupRequest>,
    @InjectRepository(RiderSettlement)
    private riderSettlementRepository: Repository<RiderSettlement>,
  ) {}

  async getFinanceSummaryByUserId(
    userId: string,
    startDate?: string | Date,
    endDate?: string | Date,
  ) {
    const rider = await this.riderRepository.findOne({
      where: { user_id: userId },
    });
    if (!rider)
      throw new NotFoundException('Rider profile not found for this user');
    return this.getFinanceSummary(rider.id, startDate, endDate);
  }

  async getFinanceSummaryBreakdownByUserId(
    userId: string,
    metric: RiderFinanceSummaryMetric,
    startDate?: string | Date,
    endDate?: string | Date,
    page: number = 1,
    limit: number = 20,
    search?: string,
  ) {
    const rider = await this.riderRepository.findOne({
      where: { user_id: userId },
    });

    if (!rider) {
      throw new NotFoundException('Rider profile not found for this user');
    }

    return this.getFinanceSummaryBreakdown(
      rider.id,
      metric,
      startDate,
      endDate,
      page,
      limit,
      search,
    );
  }

  async getFinanceSummary(
    riderId: string,
    startDate?: string | Date,
    endDate?: string | Date,
  ) {
    // Validate Rider
    const rider = await this.riderRepository.findOne({
      where: { id: riderId },
    });
    if (!rider) throw new NotFoundException('Rider not found');
    const { summaryStart, summaryEnd } = this.resolveSummaryDateRange(
      startDate,
      endDate,
      rider.created_at,
    );

    const { start: todayStart, end: todayEnd } = getDhakaTodayRange();
    const { start: monthStart } = getDhakaMonthToDateRange();

    // 1. Earning Today
    const commissionToday = await this.calculateCommission(
      rider,
      todayStart,
      todayEnd,
    );

    // 2. Earning This Month
    const commissionThisMonth = await this.calculateCommission(
      rider,
      monthStart,
      todayEnd,
    );
    // The salary is earned by completing the month, so it is added on the
    // month's last day. Until then only commission counts. A rider who started
    // mid-month gets the share for the days since approval.
    const fixedSalaryThisMonth = this.roundMoney(
      (Number(rider.fixed_salary) || 0) *
        getDhakaCompletedMonthShare(rider.approved_at ?? rider.created_at),
    );
    const earningsToday = this.roundMoney(commissionToday);
    const earningsMonth = this.roundMoney(
      fixedSalaryThisMonth + commissionThisMonth,
    );

    // 3. Lifetime Cash Collection (Last 30 days as per user request)
    const thirtyDaysAgo = subDays(todayStart, 30);
    const lifetimeCashCollection = await this.calculateCashCollection(
      riderId,
      thirtyDaysAgo,
      todayEnd,
    );

    // 4. COD Summary for Today
    const codSummary = await this.calculateCODSummary(
      riderId,
      todayStart,
      todayEnd,
    );
    const latestSettlement = await this.riderSettlementRepository.findOne({
      where: { rider_id: riderId, hub_id: rider.hub_id },
      order: { settled_at: 'DESC', created_at: 'DESC' },
    });
    const cashSettlementDue = Number(latestSettlement?.new_due_amount ?? 0);

    // 5. Tasks for today cards (pickups + deliveries + today's returned parcels)
    const tasksForToday = await this.calculateTasksForToday(
      riderId,
      todayStart,
      todayEnd,
    );

    // 6. Detailed summary for the selected Bangladesh calendar dates
    const detailedSummary = await this.calculateDetailedSummary(
      riderId,
      summaryStart,
      summaryEnd,
    );

    const totalTasksToday =
      tasksForToday.pickups + tasksForToday.deliveries + tasksForToday.returned;

    return {
      earnings: {
        today: earningsToday,
        this_month: earningsMonth,
        breakdown: {
          today: {
            fixed_salary: 0,
            commission: this.roundMoney(commissionToday),
            total: earningsToday,
          },
          this_month: {
            fixed_salary: fixedSalaryThisMonth,
            commission: this.roundMoney(commissionThisMonth),
            total: earningsMonth,
          },
        },
      },
      tasks_for_today: {
        total: totalTasksToday,
        pickups: tasksForToday.pickups,
        deliveries: tasksForToday.deliveries,
        returned: tasksForToday.returned,
      },
      cards: {
        tasks_for_today: {
          title: 'Tasks for Today',
          total: totalTasksToday,
          pickups: tasksForToday.pickups,
          deliveries: tasksForToday.deliveries,
          returned: tasksForToday.returned,
        },
        cod_collected: {
          title: 'COD Collected',
          // Cash the rider still has to hand over, including any earlier due.
          total: this.roundMoney(
            codSummary.total_collected_amount + cashSettlementDue,
          ),
        },
        earning_today: {
          title: 'Earning Today',
          total: earningsToday,
        },
      },
      lifetime_cash_collection_30_days: lifetimeCashCollection,
      cod_summary_today: codSummary,
      cash_settlement_due: cashSettlementDue,
      summary: {
        date_range: {
          start: summaryStart,
          end: summaryEnd,
        },
        ...detailedSummary,
      },
    };
  }

  async getFinanceSummaryBreakdown(
    riderId: string,
    metric: RiderFinanceSummaryMetric,
    startDate?: string | Date,
    endDate?: string | Date,
    page = 1,
    limit = 20,
    search?: string,
  ) {
    const rider = await this.riderRepository.findOne({
      where: { id: riderId },
    });
    if (!rider) throw new NotFoundException('Rider not found');

    const range = this.resolveSummaryDateRange(
      startDate,
      endDate,
      rider.created_at,
    );
    const offset = (page - 1) * limit;
    const date_range = { start: range.summaryStart, end: range.summaryEnd };
    const term = search?.trim();

    if (metric === RiderFinanceSummaryMetric.PICKUP) {
      const query = this.pickupHistoryQuery(riderId, range)
        .leftJoinAndSelect('pickup.store', 'store')
        .leftJoinAndSelect('pickup.assignedRider', 'assignedRider')
        .leftJoinAndSelect('assignedRider.user', 'riderUser');
      if (term) {
        query.andWhere(
          `(${[
            'pickup.request_code',
            'store.business_name',
            'store.phone_number',
            'store.business_address',
          ]
            .map((column) => `LOWER(${column}) LIKE LOWER(:term)`)
            .join(' OR ')})`,
          { term: '%' + term + '%' },
        );
      }

      const [items, listCount] = await query
        .orderBy('pickup.picked_up_at', 'DESC')
        .addOrderBy('pickup.id', 'DESC')
        .skip(offset)
        .take(limit)
        .getManyAndCount();
      const total = await this.countCollectedParcels(query);
      return {
        metric,
        item_type: 'pickup_request' as const,
        date_range,
        total,
        list_count: listCount,
        items,
        pagination: this.breakdownPagination(listCount, page, limit),
      };
    }

    const query = this.parcelHistoryQuery(riderId, range, metric)
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect(
        'parcel.assignedRider',
        'assignedRider',
        'assignedRider.id = :riderId',
        { riderId },
      )
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverage')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'provider');
    if (term) {
      query.andWhere(
        `(${[
          'parcel.parcel_tx_id',
          'parcel.tracking_number',
          'parcel.merchant_order_id',
          'parcel.customer_name',
          'parcel.customer_phone',
          'parcel.customer_address',
          'parcel.delivery_area',
          'coverage.area',
          'coverage.city',
          'coverage.zone',
        ]
          .map((column) => `LOWER(${column}) LIKE LOWER(:term)`)
          .join(' OR ')})`,
        { term: '%' + term + '%' },
      );
    }

    const [items, total] = await query
      .orderBy('history_at', 'DESC')
      .addOrderBy('parcel.id', 'DESC')
      .skip(offset)
      .take(limit)
      .getManyAndCount();
    return {
      metric,
      item_type: 'parcel' as const,
      date_range,
      total,
      list_count: total,
      items,
      pagination: this.breakdownPagination(total, page, limit),
    };
  }

  private breakdownPagination(total: number, page: number, limit: number) {
    const totalPages = Math.ceil(total / limit);
    return {
      total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };
  }

  private resolveSummaryDateRange(
    startDate?: string | Date,
    endDate?: string | Date,
    riderCreatedAt?: Date,
  ): DateRange {
    if ((startDate === undefined) !== (endDate === undefined)) {
      throw new BadRequestException('Provide both startDate and endDate');
    }
    const parseDate = (value: string | Date) => {
      if (value instanceof Date && Number.isFinite(value.getTime()))
        return value;
      if (
        typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value)
      ) {
        throw new BadRequestException('Invalid date filter');
      }
      const calendarDate = value.slice(0, 10);
      const normalized = new Date(calendarDate + 'T12:00:00.000Z');
      if (
        !Number.isFinite(normalized.getTime()) ||
        normalized.toISOString().slice(0, 10) !== calendarDate ||
        !Number.isFinite(new Date(value).getTime())
      ) {
        throw new BadRequestException('Invalid date filter');
      }
      return normalized;
    };

    const summaryStart = getDhakaTodayRange(
      startDate !== undefined
        ? parseDate(startDate)
        : (riderCreatedAt ?? new Date(0)),
    ).start;
    const summaryEnd = getDhakaTodayRange(
      endDate !== undefined ? parseDate(endDate) : new Date(),
    ).end;
    if (summaryStart > summaryEnd) {
      throw new BadRequestException('startDate must be on or before endDate');
    }
    return { summaryStart, summaryEnd };
  }

  private async calculateCommission(
    rider: Rider,
    start: Date,
    end: Date,
  ): Promise<number> {
    // Commission is earned on successful delivery statuses, including parcels
    // whose price was changed. Keep this in line with the salary payment.
    const commissionableStatuses = [
      ParcelStatus.DELIVERED,
      ParcelStatus.PARTIAL_DELIVERY,
      ParcelStatus.EXCHANGE,
      ParcelStatus.PAID_RETURN,
    ];

    const count = await this.parcelRepository.count({
      where: {
        assigned_rider_id: rider.id,
        status: In(commissionableStatuses),
        delivered_at: Between(start, end),
      },
    });

    // Fixed commission per parcel
    return this.roundMoney(
      count * (Number(rider.commission_per_delivery) || 0),
    );
  }

  private roundMoney(value: number): number {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  private async calculateCashCollection(
    riderId: string,
    start: Date,
    end: Date,
    onlyWithRider = false,
  ): Promise<number> {
    // Cash collected from parcels, including ones whose price was changed:
    // the hub expects that cash too.
    // Assuming 'cod_collected_amount' is the field tracking actual cash collected by rider
    const query = this.parcelRepository
      .createQueryBuilder('parcel')
      .select('SUM(parcel.cod_collected_amount)', 'total')
      .where('parcel.assigned_rider_id = :riderId', { riderId })
      .andWhere('parcel.delivered_at BETWEEN :start AND :end', { start, end });
    if (onlyWithRider) query.andWhere('parcel.cod_cleared_at IS NULL');
    const { total } = await query.getRawOne();

    return Number(total) || 0;
  }

  private async calculateCODSummary(riderId: string, start: Date, end: Date) {
    // Collected today and not yet handed over to the hub
    const totalCollected = await this.calculateCashCollection(
      riderId,
      start,
      end,
      true,
    );

    // Total Pending (Out for Delivery Today)
    // Pending amount is the expected COD amount for parcels currently out for delivery
    const { pending } = await this.parcelRepository
      .createQueryBuilder('parcel')
      .select('SUM(parcel.cod_amount)', 'pending')
      .where('parcel.assigned_rider_id = :riderId', { riderId })
      .andWhere('parcel.status = :status', {
        status: ParcelStatus.OUT_FOR_DELIVERY,
      })
      // We might want to filter Out For Delivery parcels that were updated today, or just all currently OFD
      // User request says "Summary for Today", usually implies current state or active today.
      // Let's stick to status = OUT_FOR_DELIVERY (Live status)
      .getRawOne();

    const pendingAmount = Number(pending) || 0;

    return {
      total_collected_amount: totalCollected,
      total_pending: pendingAmount,
      total_collection: totalCollected + pendingAmount, // Total Expected + Collected
    };
  }

  private async calculateTasksForToday(
    riderId: string,
    todayStart: Date,
    todayEnd: Date,
  ) {
    // Keep this consistent with dashboard logic so app cards match across endpoints.
    const pickups = await this.pickupRequestRepository.count({
      where: {
        assigned_rider_id: riderId,
        status: PickupRequestStatus.CONFIRMED,
        rider_assigned_at: Between(todayStart, todayEnd),
      },
    });

    const deliveries = await this.parcelRepository.count({
      where: {
        rider_action_rider_id: riderId,
        rider_action_at: Between(todayStart, todayEnd),
        rider_action_status: In([
          ParcelStatus.DELIVERED,
          ParcelStatus.PARTIAL_DELIVERY,
          ParcelStatus.EXCHANGE,
          ParcelStatus.PAID_RETURN,
          ParcelStatus.RETURNED,
          ParcelStatus.RETURN_TO_MERCHANT,
          ParcelStatus.DELIVERY_RESCHEDULED,
        ]),
      },
    });

    const returned = await this.parcelRepository.count({
      where: {
        assigned_rider_id: riderId,
        status: ParcelStatus.ASSIGNED_TO_RIDER,
        assigned_at: Between(todayStart, todayEnd),
        is_return_parcel: true,
      },
    });

    return {
      pickups,
      deliveries,
      returned,
    };
  }

  private pickupHistoryQuery(riderId: string, range: DateRange) {
    return this.pickupRequestRepository
      .createQueryBuilder('pickup')
      .where('pickup.completed_by_rider_id = :riderId', { riderId })
      .andWhere('pickup.status = :pickedUp', {
        pickedUp: PickupRequestStatus.PICKED_UP,
      })
      .andWhere(
        'pickup.picked_up_at BETWEEN :summaryStart AND :summaryEnd',
        range,
      );
  }

  private async countCollectedParcels(
    query: SelectQueryBuilder<PickupRequest>,
  ) {
    const result = await query
      .clone()
      .skip(undefined)
      .take(undefined)
      .orderBy()
      .select('COALESCE(SUM(pickup.picked_up_count), 0)', 'total')
      .getRawOne<{ total: string | number }>();
    return Number(result?.total ?? 0);
  }

  private parcelHistoryQuery(
    riderId: string,
    range: DateRange,
    metric: ParcelMetric,
  ) {
    const query = this.parcelRepository.createQueryBuilder('parcel');
    if (metric === RiderFinanceSummaryMetric.PRICE_CHANGE) {
      return query
        .addSelect('parcel.price_changed_at', 'history_at')
        .where('parcel.assigned_rider_id = :riderId', { riderId })
        .andWhere('parcel.is_price_changed = true')
        .andWhere(
          'parcel.price_changed_at BETWEEN :summaryStart AND :summaryEnd',
          range,
        );
    }

    const status = PARCEL_METRIC_STATUS[metric];
    const merchantHandover =
      metric === RiderFinanceSummaryMetric.RETURN_TO_MERCHANT;
    const eventSource = merchantHandover
      ? 'RIDER_RETURN_TASK'
      : 'DELIVERY_VERIFICATION';
    const legacyDate =
      merchantHandover ||
      metric === RiderFinanceSummaryMetric.RETURN ||
      metric === RiderFinanceSummaryMetric.PAID_RETURN
        ? 'COALESCE(parcel.completed_at, parcel.delivered_at, parcel.updated_at)'
        : 'parcel.delivered_at';

    // Attested rider events retain history after a later attempt replaces the
    // parcel's latest action. Older parcels fall back to their recorded action
    // or, if absent, the legacy status and assigned rider.
    const eventScope = (builder: SelectQueryBuilder<ObjectLiteral>) =>
      builder
        .from(ParcelTrackingEvent, 'event')
        .where('event.actor_type = :riderActor', {
          riderActor: ParcelTrackingActorType.RIDER,
        })
        .andWhere('event.source = :eventSource', { eventSource })
        .andWhere('event.to_status = :eventStatus', { eventStatus: status });

    return query
      .leftJoin(
        (builder) =>
          eventScope(builder)
            .select('event.parcel_id', 'parcel_id')
            .addSelect('MAX(event.occurred_at)', 'occurred_at')
            .andWhere('event.actor_id = :riderId', { riderId })
            .andWhere(
              'event.occurred_at BETWEEN :summaryStart AND :summaryEnd',
              range,
            )
            .groupBy('event.parcel_id'),
        'rider_event',
        'rider_event.parcel_id = parcel.id',
      )
      .addSelect(
        `COALESCE(rider_event.occurred_at, parcel.rider_action_at, ${legacyDate})`,
        'history_at',
      )
      .where(
        '(parcel.is_price_changed = false OR parcel.is_price_changed IS NULL)',
      )
      .andWhere(
        merchantHandover
          ? `(parcel.is_return_parcel = true OR (
              parcel.rider_action_rider_id IS NULL AND NOT EXISTS (
                SELECT 1 FROM parcels linked WHERE linked.original_parcel_id = parcel.id
              )
            ))`
          : 'parcel.is_return_parcel = false',
      )
      .andWhere(
        `(rider_event.parcel_id IS NOT NULL OR (
            parcel.rider_action_rider_id = :riderId
            AND parcel.rider_action_status = :actionStatus
            AND parcel.rider_action_at BETWEEN :summaryStart AND :summaryEnd
          ) OR (
            parcel.rider_action_rider_id IS NULL
            AND parcel.assigned_rider_id = :riderId
            AND parcel.status = :legacyStatus
            AND ${legacyDate} BETWEEN :summaryStart AND :summaryEnd
            AND NOT EXISTS ${eventScope(query.subQuery())
              .select('1')
              .andWhere('event.parcel_id = parcel.id')
              .getQuery()}
          ))`,
        { actionStatus: status, legacyStatus: status },
      );
  }

  private async calculateDetailedSummary(
    riderId: string,
    start: Date,
    end: Date,
  ) {
    const range = { summaryStart: start, summaryEnd: end };
    const metrics = Object.values(RiderFinanceSummaryMetric).filter(
      (metric): metric is ParcelMetric =>
        metric !== RiderFinanceSummaryMetric.PICKUP,
    );
    const [parcelCounts, pickup] = await Promise.all([
      Promise.all(
        metrics.map(
          async (metric) =>
            [
              metric,
              await this.parcelHistoryQuery(riderId, range, metric).getCount(),
            ] as const,
        ),
      ),
      this.countCollectedParcels(this.pickupHistoryQuery(riderId, range)),
    ]);
    const counts = Object.fromEntries(parcelCounts) as Record<
      ParcelMetric,
      number
    >;
    const total = parcelCounts.reduce(
      (sum, [metric, count]) =>
        metric === RiderFinanceSummaryMetric.PRICE_CHANGE ? sum : sum + count,
      pickup,
    );
    return { total_parcel: total, ...counts, pickup };
  }
}
