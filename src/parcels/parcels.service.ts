import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  InternalServerErrorException,
  Logger,
  ConflictException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Repository,
  Between,
  FindOptionsWhere,
  In,
  IsNull,
  Not,
  SelectQueryBuilder,
  DataSource,
} from 'typeorm';
import {
  PaginatedResponse,
  PaginationMeta,
} from '../common/dto/pagination.dto';
import {
  CodStatus,
  HubConfirmationStatus,
  Parcel,
  ParcelIssueType,
  ParcelStatus,
  PaymentStatus,
} from './entities/parcel.entity';
import {
  canConfirmRiderCash,
  expectedRiderCash,
  riderCashAction,
  riderCashConfirmationCondition,
  riderCashStatuses,
} from './rider-cash-confirmation';
import { FinancialStatus } from '../common/enums/financial-status.enum';
import { CreateParcelDto } from './dto/create-parcel.dto';
import { AdminCreateParcelDto } from './dto/admin-create-parcel.dto';
import { UpdateParcelDto } from './dto/update-parcel.dto';
import { UpdateParcelChargesDto } from './dto/update-parcel-charges.dto';
import { UserRole } from '../common/enums/user-role.enum';
import { CoverageArea } from '../coverage-areas/entities/coverage-area.entity';
import {
  AddressPrediction,
  CoverageAreasService,
} from '../coverage-areas/coverage-areas.service';
import { SuggestAddressDto } from '../coverage-areas/dto/suggest-coverage-area.dto';
import { Store, StoreStatus } from '../stores/entities/store.entity';
import { Merchant } from '../merchant/entities/merchant.entity';
import { Hub } from '../hubs/entities/hub.entity';
import { PricingService } from '../pricing/pricing.service';
import { PricingZone } from '../common/enums/pricing-zone.enum';
import { CustomerService } from '../customer/customer.service';
import { CalculatePricingDto } from './dto/calculate-pricing.dto';
import { CalculateTotalPricingDto } from './dto/calculate-total-pricing.dto';
import { PickupRequestsService } from '../pickup-requests/pickup-requests.service';
import { Rider } from '../riders/entities/rider.entity';
import { AssignParcelToRiderDto } from '../riders/dto/assign-parcel.dto';
import { BulkAssignParcelsToRiderDto } from '../riders/dto/bulk-assign-parcel.dto';
import { BulkTransferDto, TransferParcelDto } from './dto/transfer-parcel.dto';
import { BulkOrderItemDto } from './dto/bulk-suggest.dto';
import { ParsedBulkImportRow } from './dto/bulk-import.dto';
import { ParcelType } from '../common/enums/parcel-type.enum';
import { DeliveryType } from '../common/enums/delivery-type.enum';
import { DeliveryProvider } from '../common/enums/delivery-provider.enum';
import { v4 as uuidv4 } from 'uuid'; // npm install uuid
import { createHash } from 'crypto';
import { getDhakaTodayRange } from '../common/utils/dhaka-date.util';
import { ParcelQueryService } from './services/parcel-query.service';
import { ParcelQueryDto } from './dto/parcel-query.dto';
import { RiderParcelSummaryQueryDto } from '../riders/dto/rider-parcel-summary-query.dto';
import { PARCEL_RECEIPT_STATUSES } from './parcel-receipt-statuses';
import {
  MERCHANT_ACTIVE_PARCEL_STATUSES,
  MerchantActiveParcelStatus,
} from './merchant-active-parcel-statuses';
import {
  RETURN_TO_MERCHANT_SOURCE_STATUSES,
  UNPROCESSED_DELIVERY_OUTCOMES,
} from './parcel-return-statuses';

// --- EXPORTED TYPES (Required for Controller) ---
export interface ParcelCreationResult {
  success: boolean;
  row_id?: string;
  tracking?: string;
  error?: string;
}

export interface BulkImportRowResult extends ParcelCreationResult {
  row_number: number;
  merchant_order_id?: string;
}

export interface SuggestionResult {
  original_row: BulkOrderItemDto;
  row_id?: string;
  status: 'SUCCESS' | 'FAILED' | 'RESOLVED';
  error?: string;

  // Suggestion fields
  suggested_area_id?: string;
  suggested_division?: string;
  suggested_city?: string;
  suggested_city_id?: number;
  suggested_zone?: string | null;
  suggested_zone_id?: number | null;
  suggested_area?: string | null;
  suggested_carrybee_area_id?: number | null;
  coverage_area_uuid?: string | null;
  inside_dhaka_flag?: boolean;
  match_level?: 'CITY' | 'ZONE' | 'AREA';
  confidence?: number;
  total_charge?: number;
  delivery_charge?: number;
  weight_charge?: number;
  cod_charge?: number;
  discount?: number;
  receivable_amount?: number;
}

interface AddressComponents {
  division: string;
  city: string;
  zone: string;
  area: string;
}

type CoverageAreaWithNorms = CoverageArea & {
  _zone_norm: string;
  _city_norm: string;
  _area_norm: string;
};

type MerchantStoreWithCoverage = Store & {
  merchant_coverage_area?: CoverageArea | null;
};

interface ParcelListFilterOptions {
  search?: string;
  merchantId?: string;
  storeId?: string;
  customerName?: string;
  customerPhone?: string;
  merchantName?: string;
  area?: string;
  minAmount?: number;
  maxAmount?: number;
  deliveryType?: DeliveryType;
  paymentStatus?: PaymentStatus;
  includeLinkedReturnInSearch?: boolean;
  includeOutcomeDetailsInSearch?: boolean;
}
import { User } from '../users/entities/user.entity';
import { ParcelReportQueryDto } from 'src/hubs/dto/parcel-report-query.dto';
import {
  BulkResolveReportDto,
  ResolveReportDto,
} from 'src/hubs/dto/resolve-report.dto';
import { BulkAcceptDto } from 'src/hubs/dto/bulk-accept-parcels.dto';
import { CarrybeeService } from '../carrybee/carrybee.service';
import { SmsService } from '../utils/sms.service';
import { toParcelListItem } from '../common/interfaces/responses.interface';
import { CarrybeeJob } from '../carrybee/entities/carrybee-job.entity';
import { SmsPreferencesService } from '../admin/services/sms-preferences.service';
import {
  SmsPreferenceEvent,
  SmsPreferenceRecipient,
} from '../admin/entities/sms-preference.entity';
import { ParcelTrackingService } from './services/parcel-tracking.service';
import type { TimelineAudience } from './parcel-timeline';
import { ParcelTrackingEvent } from './entities/parcel-tracking-event.entity';
import {
  ParcelTrackingActorType,
  ParcelTrackingEventType,
} from './parcel-tracking.types';

type ParcelStatusFilter = ParcelStatus | 'ACTIVE';


@Injectable()
export class ParcelsService {
  private readonly logger = new Logger(ParcelsService.name);
  private readonly activeParcelStatuses: ParcelStatus[] = [
    ParcelStatus.PENDING,
    ParcelStatus.PICKED_UP,
    ParcelStatus.IN_TRANSIT,
    ParcelStatus.IN_HUB,
    ParcelStatus.ASSIGNED_TO_RIDER,
    ParcelStatus.OUT_FOR_DELIVERY,
    ParcelStatus.DELIVERY_RESCHEDULED,
  ];

  private coverageCache: CoverageAreaWithNorms[] | null = null;
  private coverageByCityNorm: Map<string, CoverageAreaWithNorms[]> = new Map();

  constructor(
    @InjectRepository(Parcel)
    private parcelRepository: Repository<Parcel>,
    @InjectRepository(CoverageArea)
    private coverageAreaRepository: Repository<CoverageArea>,
    @InjectRepository(Store)
    private storeRepository: Repository<Store>,
    @InjectRepository(Merchant)
    private merchantRepository: Repository<Merchant>,
    @InjectRepository(Rider)
    private riderRepository: Repository<Rider>,
    @InjectRepository(Hub)
    private hubRepository: Repository<Hub>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private pricingService: PricingService,
    private customerService: CustomerService,
    private pickupRequestsService: PickupRequestsService,
    @Inject(forwardRef(() => CarrybeeService))
    private carrybeeService: CarrybeeService,
    private smsService: SmsService,
    private smsPreferencesService: SmsPreferencesService,
    private dataSource: DataSource,
    private parcelTrackingService: ParcelTrackingService,
    private coverageAreasService: CoverageAreasService,
    private parcelQueryService: ParcelQueryService,
  ) {}

  queryHubParcels(hubId: string, query: ParcelQueryDto) {
    return this.parcelQueryService.queryHubParcels(hubId, query);
  }

  queryRiderParcelSummary(riderId: string, query: RiderParcelSummaryQueryDto) {
    return this.parcelQueryService.queryRiderParcelSummary(riderId, query);
  }

  private readonly parcelDetailRelations = [
    'merchant',
    'merchant.user',
    'store',
    'store.hub',
    'store.merchant',
    'store.merchant.user',
    'delivery_coverage_area',
    'customer',
    'assignedRider',
    'assignedRider.user',
    'assignedRider.hub',
    'currentHub',
    'originHub',
    'destinationHub',
    'thirdPartyProvider',
    'originalParcel',
  ];

  private formatSmsAmount(amount: number): string {
    const value = Number(amount || 0);
    if (Number.isInteger(value)) {
      return `${value}`;
    }
    return value
      .toFixed(2)
      .replace(/\.00$/, '')
      .replace(/(\.\d)0$/, '$1');
  }

  private async sendAssignForRiderSms(parcel: Parcel, rider: Rider) {
    if (!parcel.customer_phone) {
      return;
    }

    const smsEnabled = await this.smsPreferencesService.isEnabled(
      SmsPreferenceRecipient.CUSTOMER,
      SmsPreferenceEvent.DELIVERY_MAN_ASSIGNED,
    );

    if (!smsEnabled) {
      this.logger.log(
        `[ASSIGN SMS SKIPPED] Customer preference disabled for parcel ${parcel.tracking_number}`,
      );
      return;
    }

    const parcelId = parcel.parcel_tx_id || parcel.tracking_number || parcel.id;
    const riderName = rider.user?.full_name || 'Delivery Rider';
    const riderPhone = rider.user?.phone || 'N/A';

    const message =
      `[Meghswar Courier] Your parcel (${parcelId}) is out for delivery by ${riderName} (${riderPhone}). ` +
      `Use OTP to receive your order. Please share it only with the delivery agent.`;

    try {
      await this.smsService.sendSms(parcel.customer_phone, message);
      this.logger.log(
        `[ASSIGN SMS SENT] Parcel: ${parcel.tracking_number}, To: ${parcel.customer_phone}`,
      );
    } catch (error: any) {
      this.logger.warn(
        `[ASSIGN SMS FAILED] Parcel: ${parcel.tracking_number}, Error: ${error.message}`,
      );
    }
  }

  /**
   * Generate unique tracking number with retry logic for race conditions
   * Format: TRK-YYYYMMDD-XXXXX (with random suffix on collision)
   */
  private async generateTrackingNumber(retryCount = 0): Promise<string> {
    const now = new Date();
    const dateStr = now.toISOString().split('T')[0].replace(/-/g, '');
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(now);
    endOfDay.setHours(23, 59, 59, 999);

    const count = await this.parcelRepository.count({
      where: { created_at: Between(startOfDay, endOfDay) as any },
    });

    // Base sequence number
    let sequenceNumber = (count + 1).toString().padStart(5, '0');

    // On retry, add random suffix to avoid collision
    if (retryCount > 0) {
      const randomSuffix = Math.random()
        .toString(36)
        .substring(2, 5)
        .toUpperCase();
      sequenceNumber = `${sequenceNumber}-${randomSuffix}`;
    }

    const trackingNumber = `TRK-${dateStr}-${sequenceNumber}`;

    // Check if tracking number already exists
    const existing = await this.parcelRepository.findOne({
      where: { tracking_number: trackingNumber },
      select: ['id'],
    });

    if (existing) {
      if (retryCount >= 5) {
        // Fallback to UUID-based tracking after 5 retries
        const uuid = uuidv4().substring(0, 8).toUpperCase();
        return `TRK-${dateStr}-${uuid}`;
      }
      // Retry with incremented counter
      return this.generateTrackingNumber(retryCount + 1);
    }

    return trackingNumber;
  }

  /**
   * Generate unique parcel_tx_id for display purposes
   * Format: [PREFIX][DDMMYY][RANDOM4]
   * Example: MF020426A9X2
   */
  private async generateParcelTxId(
    prefix: 'MF' | 'ME' | 'MR',
    date: Date = new Date(),
    retryCount = 0,
  ): Promise<string> {
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = String(date.getFullYear()).slice(-2);
    const datePart = `${day}${month}${year}`;

    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let randomPart = '';
    for (let i = 0; i < 4; i++) {
      randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    const txId = `${prefix}${datePart}${randomPart}`;

    const existing = await this.parcelRepository.findOne({
      where: { parcel_tx_id: txId },
      select: ['id'],
    });

    if (existing) {
      if (retryCount >= 20) {
        throw new InternalServerErrorException(
          'Unable to generate unique parcel display ID',
        );
      }
      return this.generateParcelTxId(prefix, date, retryCount + 1);
    }

    return txId;
  }

  private getParcelIdPrefix(options: {
    isExchange?: boolean;
    isReturnParcel?: boolean;
    status?: ParcelStatus;
  }): 'MF' | 'ME' | 'MR' {
    if (options.isReturnParcel) return 'MR';
    if (options.status === ParcelStatus.RETURN_TO_MERCHANT) return 'MR';
    if (options.status === ParcelStatus.RETURNED) return 'MR';
    if (options.status === ParcelStatus.PAID_RETURN) return 'MR';
    if (options.status === ParcelStatus.EXCHANGE || options.isExchange) {
      return 'ME';
    }
    return 'MF';
  }

  private determinePricingZone(coverageArea: CoverageArea | null): PricingZone {
    if (!coverageArea) return PricingZone.OUTSIDE_DHAKA;
    if (coverageArea.division === 'Dhaka') {
      return coverageArea.inside_dhaka_flag
        ? PricingZone.INSIDE_DHAKA
        : PricingZone.SUB_DHAKA;
    }
    return PricingZone.OUTSIDE_DHAKA;
  }

  /**
   * Get today's parcel summary for merchant
   * Shows count and total COD amount for each status category
   * Partial deliveries count the COD actually collected, not the full COD
   */
  async getTodaySummary(
    merchantId: string,
    date?: string,
  ): Promise<{
    date: string;
    summary: {
      new_parcels: { count: number; amount: number };
      pickup: { count: number; amount: number };
      in_transit: { count: number; amount: number };
      assigned: { count: number; amount: number };
      out_for_delivery: { count: number; amount: number };
      delivered: { count: number; amount: number };
      delivery_rescheduled: { count: number; amount: number };
      returned: { count: number; amount: number };
      cancelled: { count: number; amount: number };
    };
    total: { count: number; amount: number };
  }> {
    // Use provided date or default to today
    const targetDate = date ? new Date(date) : new Date();
    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);

    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);

    // Helper function to calculate count and amount
    const calculateStats = async (
      whereCondition: FindOptionsWhere<Parcel> | FindOptionsWhere<Parcel>[],
    ): Promise<{ count: number; amount: number }> => {
      const parcels = await this.parcelRepository.find({
        where: whereCondition,
        select: ['id', 'status', 'cod_amount', 'cod_collected_amount'],
      });

      return {
        count: parcels.length,
        amount: parcels.reduce(
          (sum, p) =>
            sum +
            (Number(
              p.status === ParcelStatus.PARTIAL_DELIVERY
                ? p.cod_collected_amount
                : p.cod_amount,
            ) || 0),
          0,
        ),
      };
    };

    // 1. New Parcels (PENDING, created today)
    const newParcels = await calculateStats({
      merchant_id: merchantId,
      status: ParcelStatus.PENDING,
      created_at: Between(startOfDay, endOfDay),
    });

    // 2. Pickup (PICKED_UP, OUT_FOR_PICKUP - picked up today)
    const pickup = await calculateStats([
      {
        merchant_id: merchantId,
        status: ParcelStatus.PICKED_UP,
        picked_up_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.OUT_FOR_PICKUP,
        updated_at: Between(startOfDay, endOfDay),
      },
    ]);

    // 3. In Transit (IN_TRANSIT, IN_HUB - in transit today)
    const inTransit = await calculateStats([
      {
        merchant_id: merchantId,
        status: ParcelStatus.IN_TRANSIT,
        updated_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.IN_HUB,
        updated_at: Between(startOfDay, endOfDay),
      },
    ]);

    // 4. Assigned (ASSIGNED_TO_RIDER, ASSIGNED_TO_THIRD_PARTY - assigned today)
    const assigned = await calculateStats([
      {
        merchant_id: merchantId,
        status: ParcelStatus.ASSIGNED_TO_RIDER,
        assigned_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.ASSIGNED_TO_THIRD_PARTY,
        assigned_at: Between(startOfDay, endOfDay),
      },
    ]);

    // 5. Out for Delivery
    const outForDelivery = await calculateStats({
      merchant_id: merchantId,
      status: ParcelStatus.OUT_FOR_DELIVERY,
      out_for_delivery_at: Between(startOfDay, endOfDay),
    });

    // 6. Delivered (DELIVERED, PARTIAL_DELIVERY, EXCHANGE, PAID_RETURN - delivered today)
    const delivered = await calculateStats([
      {
        merchant_id: merchantId,
        status: ParcelStatus.DELIVERED,
        delivered_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.PARTIAL_DELIVERY,
        delivered_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.EXCHANGE,
        delivered_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.PAID_RETURN,
        delivered_at: Between(startOfDay, endOfDay),
      },
    ]);

    // 7. Delivery Rescheduled
    const deliveryRescheduled = await calculateStats({
      merchant_id: merchantId,
      status: ParcelStatus.DELIVERY_RESCHEDULED,
      updated_at: Between(startOfDay, endOfDay),
    });

    // 8. Returned (RETURNED, PAID_RETURN, RETURN_TO_MERCHANT, RETURNED_TO_HUB)
    const returned = await calculateStats([
      {
        merchant_id: merchantId,
        status: ParcelStatus.RETURNED,
        updated_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.PAID_RETURN,
        updated_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.RETURN_TO_MERCHANT,
        updated_at: Between(startOfDay, endOfDay),
      },
      {
        merchant_id: merchantId,
        status: ParcelStatus.RETURNED_TO_HUB,
        updated_at: Between(startOfDay, endOfDay),
      },
    ]);

    // 9. Cancelled
    const cancelled = await calculateStats({
      merchant_id: merchantId,
      status: ParcelStatus.CANCELLED,
      updated_at: Between(startOfDay, endOfDay),
    });

    // Calculate total for today (all parcels created today)
    const totalToday = await calculateStats({
      merchant_id: merchantId,
      created_at: Between(startOfDay, endOfDay),
    });

    return {
      date: targetDate.toISOString().split('T')[0],
      summary: {
        new_parcels: newParcels,
        pickup: pickup,
        in_transit: inTransit,
        assigned: assigned,
        out_for_delivery: outForDelivery,
        delivered: delivered,
        delivery_rescheduled: deliveryRescheduled,
        returned: returned,
        cancelled: cancelled,
      },
      total: totalToday,
    };
  }

  /**
   * Get lifetime parcel summary for merchant
   * Shows counts and COD totals, using collected COD for partial deliveries.
   */
  async getLifetimeSummary(
    merchantId: string,
    startDate?: string,
    endDate?: string,
  ): Promise<{
    total_parcel: { count: number; amount: number };
    delivered: { count: number; amount: number };
    partially_delivered: { count: number; amount: number };
    paid_return: { count: number; amount: number };
    exchange: { count: number; amount: number };
    pending_delivery: { count: number; amount: number };
    return_percentage: number;
    return_amount: number;
    pending_return: { count: number; amount: number };
    return_to_merchant: { count: number; amount: number };
  }> {
    const dateRange = this.resolveLifetimeSummaryDateRange(startDate, endDate);

    const calculateStats = async (
      whereCondition: FindOptionsWhere<Parcel> | FindOptionsWhere<Parcel>[],
      amountField: 'cod_amount' | 'cod_collected_amount' = 'cod_amount',
    ): Promise<{ count: number; amount: number }> => {
      const parcels = await this.parcelRepository.find({
        where: whereCondition,
        select: ['id', amountField],
      });

      return {
        count: parcels.length,
        amount: parcels.reduce(
          (sum, parcel) => sum + (Number(parcel[amountField]) || 0),
          0,
        ),
      };
    };

    // A parcel counts only after a hub has received it. Linked return parcels are
    // created inside the hub without a received_at, so they never count twice.
    const receivedByHub: FindOptionsWhere<Parcel> = {
      merchant_id: merchantId,
      received_at: Not(IsNull()),
    };

    // 1. Total Parcel (received)
    const totalParcel = await calculateStats(
      this.applyCreatedAtDateRange(
        receivedByHub,
        dateRange,
      ),
    );

    // 2. Delivered
    const delivered = await calculateStats(
      this.applyCreatedAtDateRange(
        {
          merchant_id: merchantId,
          status: ParcelStatus.DELIVERED,
        },
        dateRange,
      ),
    );

    // 3. Partially Delivered
    const partiallyDelivered = await calculateStats(
      this.applyCreatedAtDateRange(
        {
          merchant_id: merchantId,
          status: ParcelStatus.PARTIAL_DELIVERY,
        },
        dateRange,
      ),
      'cod_collected_amount',
    );

    // 4. Paid Return
    const paidReturn = await calculateStats(
      this.applyCreatedAtDateRange(
        {
          merchant_id: merchantId,
          status: ParcelStatus.PAID_RETURN,
        },
        dateRange,
      ),
    );

    // 5. Exchange
    const exchange = await calculateStats(
      this.applyCreatedAtDateRange(
        {
          merchant_id: merchantId,
          status: ParcelStatus.EXCHANGE,
        },
        dateRange,
      ),
    );

    // 6. Pending Delivery
    // Received parcels that are still moving through the delivery flow
    // and have not reached a final delivery/return state.
    const pendingDelivery = await calculateStats(
      this.applyCreatedAtDateRange(
        {
          ...receivedByHub,
          status: In([
            ParcelStatus.PENDING,
            ParcelStatus.OUT_FOR_PICKUP,
            ParcelStatus.PICKED_UP,
            ParcelStatus.IN_TRANSIT,
            ParcelStatus.IN_HUB,
            ParcelStatus.ASSIGNED_TO_RIDER,
            ParcelStatus.ASSIGNED_TO_THIRD_PARTY,
            ParcelStatus.OUT_FOR_DELIVERY,
            ParcelStatus.DELIVERY_RESCHEDULED,
          ]),
        },
        dateRange,
      ),
    );

    // 7. Pending Return
    // Return has started, but the parcel has not yet been
    // completed as RETURN_TO_MERCHANT.
    const pendingReturn = await calculateStats(
      this.applyCreatedAtDateRange(
        [
          {
            merchant_id: merchantId,
            status: ParcelStatus.RETURNED,
          },
          {
            merchant_id: merchantId,
            status: ParcelStatus.RETURNED_TO_HUB,
          },
        ],
        dateRange,
      ),
    );

    // 8. Return To Merchant
    const returnToMerchant = await calculateStats(
      this.applyCreatedAtDateRange(
        {
          merchant_id: merchantId,
          status: ParcelStatus.RETURN_TO_MERCHANT,
        },
        dateRange,
      ),
    );

    // 9. Return totals and percentage
    //
    // Returned outcomes include:
    // - RETURNED
    // - RETURNED_TO_HUB
    // - RETURN_TO_MERCHANT
    // - PAID_RETURN
    //
    // Percentage = returned received parcels / total received parcels * 100
    const returned = await calculateStats(
      this.applyCreatedAtDateRange(
        {
          ...receivedByHub,
          status: In([
            ParcelStatus.RETURNED,
            ParcelStatus.RETURNED_TO_HUB,
            ParcelStatus.RETURN_TO_MERCHANT,
            ParcelStatus.PAID_RETURN,
          ]),
        },
        dateRange,
      ),
    );

    const returnPercentage =
      totalParcel.count > 0
        ? Number(
            ((returned.count / totalParcel.count) * 100).toFixed(2),
          )
        : 0;

    return {
      total_parcel: totalParcel,
      delivered,
      partially_delivered: partiallyDelivered,
      paid_return: paidReturn,
      exchange,
      pending_delivery: pendingDelivery,
      return_percentage: returnPercentage,
      return_amount: returned.amount,
      pending_return: pendingReturn,
      return_to_merchant: returnToMerchant,
    };
  }

  private resolveLifetimeSummaryDateRange(
    startDate?: string,
    endDate?: string,
  ): { start: Date; endInclusive: Date } | null {
    if ((startDate && !endDate) || (!startDate && endDate)) {
      throw new BadRequestException(
        'startDate and endDate must be provided together',
      );
    }

    if (!startDate || !endDate) {
      return null;
    }

    const start = this.parseDateOnlyAsUtc(startDate, 'startDate');
    const end = this.parseDateOnlyAsUtc(endDate, 'endDate');

    if (start > end) {
      throw new BadRequestException(
        'startDate must be less than or equal to endDate',
      );
    }

    const endInclusive = new Date(end);
    endInclusive.setUTCHours(23, 59, 59, 999);

    return {
      start,
      endInclusive,
    };
  }

  private parseDateOnlyAsUtc(value: string, fieldName: string): Date {
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) {
      throw new BadRequestException(
        `${fieldName} must be in YYYY-MM-DD format`,
      );
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));

    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      throw new BadRequestException(
        `${fieldName} is not a valid calendar date`,
      );
    }

    return parsed;
  }

  private applyCreatedAtDateRange(
    whereCondition: FindOptionsWhere<Parcel> | FindOptionsWhere<Parcel>[],
    dateRange: { start: Date; endInclusive: Date } | null,
  ): FindOptionsWhere<Parcel> | FindOptionsWhere<Parcel>[] {
    if (!dateRange) {
      return whereCondition;
    }

    const createdAtCondition = Between(dateRange.start, dateRange.endInclusive);

    if (Array.isArray(whereCondition)) {
      return whereCondition.map((condition) => ({
        ...condition,
        created_at: createdAtCondition,
      }));
    }

    return {
      ...whereCondition,
      created_at: createdAtCondition,
    };
  }

  private parseRawNumeric(raw: string | undefined): number {
    const val = raw ? parseFloat(raw) : NaN;
    if (isNaN(val) || val < 0) {
      // Throwing an error here is essential for failing the suggestion/creation step
      throw new BadRequestException(`Invalid numeric value: ${raw}`);
    }
    return val;
  }

  // --- TEXT NORMALIZATION HELPERS ---

  private normalizeText(input?: string | null): string {
    if (!input) return '';
    return input
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ') // keep letters & digits (Bangla + English)
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Tokenize address.
   * - keeps numbers (10, 14, 32 etc.)
   * - drops tiny noise words like rd, h, r, no, etc.
   */
  private tokenizeAddress(input?: string | null): string[] {
    const norm = this.normalizeText(input);
    if (!norm) return [];
    return norm
      .split(' ')
      .filter((t) => t.length >= 3 || /^\d+$/.test(t))
      .filter(
        (t) => !['road', 'rd', 'house', 'flat', 'h', 'r', 'no'].includes(t),
      );
  }

  // --- SIMILARITY HELPERS ---

  private levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;

    const prev = new Array(b.length + 1).fill(0).map((_, i) => i);
    const cur = new Array(b.length + 1).fill(0);

    for (let i = 1; i <= a.length; i++) {
      cur[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        cur[j] = Math.min(
          prev[j] + 1, // delete
          cur[j - 1] + 1, // insert
          prev[j - 1] + cost, // substitute
        );
      }
      for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
    }
    return prev[b.length];
  }

  private similarity(a: string, b: string): number {
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    const dist = this.levenshtein(a, b);
    return 1 - dist / Math.max(a.length, b.length);
  }

  private jaccard(a: string[], b: string[]): number {
    if (!a.length || !b.length) return 0;
    const sa = new Set(a);
    const sb = new Set(b);
    let inter = 0;
    for (const t of sa) if (sb.has(t)) inter++;
    const union = sa.size + sb.size - inter;
    return union === 0 ? 0 : inter / union;
  }

  private scoreCoverageForAddress(
    addressTokens: string[],
    area: CoverageAreaWithNorms,
  ): number {
    const areaTokens = this.tokenizeAddress(area.area);
    const zoneTokens = this.tokenizeAddress(area.zone);
    const cityTokens = this.tokenizeAddress(area.city);

    return (
      3 * this.jaccard(addressTokens, areaTokens) +
      2 * this.jaccard(addressTokens, zoneTokens) +
      1 * this.jaccard(addressTokens, cityTokens)
    );
  }

  private findBestCoverageAreaFromAddress(
    rawAddress: string,
    coverageAreas: CoverageAreaWithNorms[],
  ): CoverageArea | null {
    const addrNorm = this.normalizeText(rawAddress);
    const addrNormWS = ` ${addrNorm} `;
    const addrTokens = this.tokenizeAddress(rawAddress);

    // --------------------------------
    // Build city map once from passed areas
    // --------------------------------
    const cityMap = new Map<string, CoverageAreaWithNorms[]>();
    for (const c of coverageAreas) {
      const cn = c._city_norm;
      if (!cn) continue;
      const list = cityMap.get(cn) || [];
      list.push(c);
      cityMap.set(cn, list);
    }
    const cityKeys = Array.from(cityMap.keys());

    // --------------------------------
    // 1. Split into comma parts and normalize
    // --------------------------------
    const partsRaw = rawAddress
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    const partsNorm = partsRaw.map((p) => this.normalizeText(p));

    // --------------------------------
    // 2. CITY DETECTION (right to left)
    //    Typically last part is division/city ("Dhaka", "Sylhet", "Narayanganj")
    // --------------------------------
    let cityIndex: number | null = null;
    let candidateCities: string[] = [];

    for (let i = partsNorm.length - 1; i >= 0; i--) {
      const segment = partsNorm[i];
      if (!segment) continue;

      let bestCityKey = '';
      let bestSim = 0;

      for (const cityKey of cityKeys) {
        if (!cityKey) continue;
        const sim = this.similarity(segment, cityKey);
        if (sim > bestSim) {
          bestSim = sim;
          bestCityKey = cityKey;
        }
      }

      // strict for city
      if (bestSim >= 0.8) {
        candidateCities = [bestCityKey];
        cityIndex = i;
        break;
      }
    }

    // fallback: old full-address gating if no city found from parts
    if (candidateCities.length === 0) {
      const matchedCityKeys = cityKeys.filter(
        (k) => k && addrNormWS.includes(` ${k} `),
      );
      if (matchedCityKeys.length > 0) {
        candidateCities = matchedCityKeys;
      }
    }

    let candidates: CoverageAreaWithNorms[] = coverageAreas;
    if (candidateCities.length > 0) {
      candidates = candidateCities.flatMap((key) => cityMap.get(key) || []);
    }

    // --------------------------------
    // 3. ZONE / AREA DETECTION from parts (right to left)
    //    This fixes:
    //    - Bashundhora R/A -> Bashundhara R/A
    //    - Mirpur 10 vs Mirpur 1
    //    - Deep Jungle Area, Unknown -> no match
    // --------------------------------
    let bestZoneCandidate: CoverageAreaWithNorms | null = null;
    let bestZoneSim = 0;

    for (let i = partsNorm.length - 1; i >= 0; i--) {
      if (cityIndex !== null && i === cityIndex) continue; // skip the city segment

      const segment = partsNorm[i];
      if (!segment || segment.length < 3) continue;

      for (const c of candidates) {
        const zoneNorm = c._zone_norm || '';
        const areaNorm = c._area_norm || '';

        const simZone = zoneNorm ? this.similarity(segment, zoneNorm) : 0;
        const simArea = areaNorm ? this.similarity(segment, areaNorm) : 0;
        const sim = Math.max(simZone, simArea);

        if (sim > bestZoneSim) {
          bestZoneSim = sim;
          bestZoneCandidate = c;
        }
      }

      // If this part clearly matches a zone/area (e.g. "bashundhora r a", "mirpur 10")
      if (bestZoneSim >= 0.8 && bestZoneCandidate) {
        return bestZoneCandidate;
      }
    }

    const zoneBackup =
      bestZoneCandidate && bestZoneSim >= 0.7 ? bestZoneCandidate : null;

    // --------------------------------
    // 4. OLD LOGIC: exact zone phrase, keyword+number, Jaccard
    // --------------------------------

    // 4.1 Exact zone phrase: "gulshan 1", "banani"
    const zonesSeen = new Map<string, CoverageAreaWithNorms>();
    for (const c of candidates) {
      if (!c._zone_norm) continue;
      if (!zonesSeen.has(c._zone_norm)) zonesSeen.set(c._zone_norm, c);
    }

    const exactZoneNorms: string[] = [];
    for (const [zn] of zonesSeen.entries()) {
      if (!zn) continue;
      if (addrNormWS.includes(` ${zn} `)) {
        exactZoneNorms.push(zn);
      }
    }

    if (exactZoneNorms.length > 0) {
      const exactCandidates = candidates.filter((c) =>
        exactZoneNorms.includes(c._zone_norm || ''),
      );
      const insideDhaka = exactCandidates.filter(
        (c) => String(c.inside_dhaka_flag).toUpperCase() === 'TRUE',
      );
      const picked = insideDhaka[0] || exactCandidates[0];
      return picked;
    }

    // 4.2 keyword+number: "sector 14", "mirpur 10", "gulshan 1"
    const patternRegex = /([a-zA-Zঅ-হ]+)\s*(\d+)/g;
    const keywordNumPairs: { word: string; num: string }[] = [];
    let m: RegExpExecArray | null;
    while ((m = patternRegex.exec(addrNorm)) !== null) {
      keywordNumPairs.push({ word: m[1], num: m[2] });
    }

    // 4.2.a exact "word num" phrase inside zone
    const strongMatches: CoverageAreaWithNorms[] = [];
    for (const { word, num } of keywordNumPairs) {
      const phrase = `${word} ${num}`;
      const phraseWS = ` ${phrase} `;
      for (const c of candidates) {
        const zn = c._zone_norm || '';
        if (!zn) continue;
        if (` ${zn} `.includes(phraseWS)) {
          strongMatches.push(c);
        }
      }
    }

    if (strongMatches.length > 0) {
      const insideDhaka = strongMatches.filter(
        (c) => String(c.inside_dhaka_flag).toUpperCase() === 'TRUE',
      );
      return insideDhaka[0] || strongMatches[0];
    }

    // 4.2.b fuzzy keyword+number: "golshan 1" -> "gulshan 1"
    const fuzzyMatches: { area: CoverageAreaWithNorms; score: number }[] = [];
    for (const { word, num } of keywordNumPairs) {
      for (const c of candidates) {
        const zn = c._zone_norm || '';
        if (!zn) continue;
        // require same number inside zone
        if (!` ${zn} `.includes(` ${num} `)) continue;

        const mainZoneText = this.normalizeText(
          (zn || '').replace(/\d+/g, '').trim(),
        );
        const mainWords = mainZoneText.split(' ').filter(Boolean);
        const mainKeyword = mainWords[0] || mainZoneText;

        const sim = this.similarity(word, mainKeyword);
        if (sim >= 0.7) {
          fuzzyMatches.push({ area: c, score: sim });
        }
      }
    }

    if (fuzzyMatches.length > 0) {
      fuzzyMatches.sort((a, b) => b.score - a.score);
      return fuzzyMatches[0].area;
    }

    // 4.3 Jaccard fallback
    let best: CoverageAreaWithNorms | null = null;
    let bestScore = 0;

    for (const c of candidates) {
      const score = this.scoreCoverageForAddress(addrTokens, c);
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    if (best) return best;

    // last fallback: any zone candidate from parts
    return zoneBackup;
  }

  /**
   * Calculate all charges for a parcel using zone-based weight charging
   *
   * WEIGHT CHARGE ALGORITHM (per zone):
   * 1. Free weight: 0.5 kg for INSIDE_DHAKA, 1 kg for SUB_DHAKA and OUTSIDE_DHAKA
   * 2. Remaining weight is charged per step:
   *    - INSIDE_DHAKA: 0.5 kg steps, 10 BDT/step
   *    - SUB_DHAKA: 1.0 kg steps, 20 BDT/step
   *    - OUTSIDE_DHAKA: 1.0 kg steps, 20 BDT/step
   * 3. Steps are rounded UP (any fraction = 1 step)
   *
   * @param storeId - Store ID for store-specific pricing
   * @param deliveryCoverageAreaId - Delivery area to determine zone
   * @param weight - Parcel weight in kg
   * @param isCod - Whether this is a Cash on Delivery order
   * @param codAmount - COD amount to collect
   */
  private async calculateCharges(
    storeId: string | null,
    deliveryCoverageAreaId: string | null,
    weight: number = 0,
    isCod: boolean,
    codAmount: number,
  ): Promise<{
    delivery_charge: number;
    weight_charge: number;
    cod_charge: number;
    discount: number;
    total_charge: number;
    receivable_amount: number;
  }> {
    let deliveryArea: CoverageArea | null = null;
    if (deliveryCoverageAreaId) {
      deliveryArea = await this.coverageAreaRepository.findOne({
        where: { id: deliveryCoverageAreaId },
      });
      if (!deliveryArea)
        throw new NotFoundException(
          `Delivery coverage area with ID ${deliveryCoverageAreaId} not found`,
        );
    }

    const pricingZone = this.determinePricingZone(deliveryArea);

    const { baseDeliveryCharge, codPercentage, discountPercentage } =
      await this.getEffectiveDeliveryPricing(storeId, pricingZone);

    // Calculate weight charge using the new zone-based algorithm
    const weightChargeResult = await this.pricingService.calculateWeightCharge(
      storeId,
      pricingZone,
      weight,
    );

    const weightCharge = weightChargeResult.weight_charge;

    // COD charge: percentage of COD amount
    const codCharge = isCod
      ? Math.round(((codAmount * codPercentage) / 100) * 100) / 100
      : 0;

    // Discount: percentage of delivery charge
    const discount =
      Math.round(((baseDeliveryCharge * discountPercentage) / 100) * 100) / 100;

    // Total charge = base delivery + weight charge + COD charge - discount
    const totalCharge =
      Math.round(
        (baseDeliveryCharge + weightCharge + codCharge - discount) * 100,
      ) / 100;

    // Receivable amount = COD amount - total charge
    const receivableAmount = Math.round((codAmount - totalCharge) * 100) / 100;

    this.logger.log(
      `[CHARGES CALCULATED] Zone: ${pricingZone}, Delivery: ${baseDeliveryCharge}, ` +
        `Weight: ${weightCharge} (${weight}kg), COD: ${codCharge}, Discount: ${discount}, ` +
        `Total: ${totalCharge}, Receivable: ${receivableAmount} BDT`,
    );

    return {
      delivery_charge: baseDeliveryCharge,
      weight_charge: weightCharge,
      cod_charge: codCharge,
      discount: discount,
      total_charge: totalCharge,
      receivable_amount: receivableAmount,
    };
  }

  async previewEntryCharges(
    dto: CalculateTotalPricingDto,
    actor: { role: UserRole; merchantId?: string | null; hubId?: string | null },
  ) {
    const store = await this.storeRepository.findOne({ where: { id: dto.store_id } });
    if (!store || store.status !== StoreStatus.APPROVED) {
      throw new NotFoundException('Approved store not found');
    }
    if (
      (actor.role === UserRole.MERCHANT && (!actor.merchantId || store.merchant_id !== actor.merchantId)) ||
      (actor.role === UserRole.HUB_MANAGER && (!actor.hubId || store.hub_id !== actor.hubId)) ||
      ![UserRole.MERCHANT, UserRole.HUB_MANAGER, UserRole.ADMIN].includes(actor.role)
    ) {
      throw new ForbiddenException('Store is not available for this account');
    }
    const codAmount = dto.cod_amount ?? 0;
    return this.calculateCharges(
      dto.store_id,
      dto.delivery_coverage_area_id,
      dto.weight ?? 0.5,
      codAmount > 0,
      codAmount,
    );
  }

  /**
   * Resolve delivery pricing in priority order:
   * 1. Active store-specific configuration
   * 2. Admin-managed global defaults for the parcel's zone
   */
  private async getEffectiveDeliveryPricing(
    storeId: string | null,
    pricingZone: PricingZone,
  ): Promise<{
    baseDeliveryCharge: number;
    codPercentage: number;
    discountPercentage: number;
  }> {
    const storePricing = storeId
      ? await this.pricingService.getActivePricing(storeId, pricingZone)
      : null;

    if (storePricing) {
      return {
        baseDeliveryCharge: Number(storePricing.delivery_charge),
        codPercentage: Number(storePricing.cod_percentage),
        discountPercentage: Number(storePricing.discount_percentage || 0),
      };
    }

    const defaults = await this.pricingService.getPricingDefaults(pricingZone);
    const defaultPricing = defaults.delivery_charges[pricingZone];

    return {
      baseDeliveryCharge: Number(defaultPricing.delivery_charge),
      codPercentage: Number(defaultPricing.cod_percentage),
      discountPercentage: Number(defaultPricing.discount_percentage || 0),
    };
  }

  /**
   * Rebuild aggregate amounts from the persisted charge components.
   *
   * Parcels do not have a discount column, so derive the discount that was
   * fixed at entry time before replacing an individual charge. This prevents
   * later pricing configuration changes from silently changing old parcels.
   */
  private applyChargeComponentUpdate(
    parcel: Parcel,
    updates: { codCharge?: number; weightCharge?: number },
  ): void {
    const deliveryCharge = Number(parcel.delivery_charge) || 0;
    const previousWeightCharge = Number(parcel.weight_charge) || 0;
    const previousCodCharge = Number(parcel.cod_charge) || 0;
    const previousTotalCharge = Number(parcel.total_charge) || 0;
    const fixedDiscount = Math.max(
      0,
      Math.round(
        (deliveryCharge +
          previousWeightCharge +
          previousCodCharge -
          previousTotalCharge) *
          100,
      ) / 100,
    );

    if (updates.weightCharge !== undefined) {
      parcel.weight_charge = updates.weightCharge;
    }
    if (updates.codCharge !== undefined) {
      parcel.cod_charge = updates.codCharge;
    }

    const totalCharge =
      Math.round(
        (deliveryCharge +
          Number(parcel.weight_charge || 0) +
          Number(parcel.cod_charge || 0) -
          fixedDiscount) *
          100,
      ) / 100;

    parcel.total_charge = totalCharge;
    parcel.receivable_amount =
      Math.round((Number(parcel.cod_amount || 0) - totalCharge) * 100) / 100;
  }

  private async findMerchantCreationRequest(
    merchantId: string,
    key: string,
    fingerprint: string,
  ): Promise<Parcel | null> {
    const parcel = await this.parcelRepository
      .createQueryBuilder('parcel')
      .addSelect('parcel.creation_request_fingerprint')
      .where({ merchant_id: merchantId, creation_request_key: key })
      .getOne();

    if (parcel && parcel.creation_request_fingerprint !== fingerprint) {
      throw new ConflictException(
        'This draft already created a parcel with different details. Check the parcel list before creating another order.',
      );
    }
    return parcel;
  }

  async create(
    createParcelDto: CreateParcelDto,
    userId: string,
    merchantId?: string,
  ): Promise<Parcel> {
    try {
      if (!userId) throw new ForbiddenException('User ID (userId) is required');

      // Validate user exists
      const user = await this.userRepository.findOne({ where: { id: userId } });
      if (!user)
        throw new NotFoundException('User not found. Please login again.');

      // If merchantId not provided (backward compatibility), fetch it
      if (!merchantId) {
        const merchant = await this.merchantRepository.findOne({
          where: { user_id: userId },
        });
        if (!merchant)
          throw new NotFoundException(
            'Merchant profile not found for this user. Please contact support.',
          );
        merchantId = merchant.id;
      }

      const { idempotency_key: requestKey, ...parcelInput } = createParcelDto;
      const quantity = parcelInput.quantity ?? 1;
      const deliveryType = parcelInput.delivery_type ?? DeliveryType.NORMAL;
      let fingerprint: string | null = null;
      if (requestKey) {
        const normalizedInput = { ...parcelInput, quantity, delivery_type: deliveryType };
        const canonicalInput = JSON.stringify(normalizedInput, Object.keys(normalizedInput).sort());
        fingerprint = createHash('sha256').update(canonicalInput).digest('hex');

        const saved = await this.findMerchantCreationRequest(merchantId, requestKey, fingerprint);
        if (saved) return saved;
      }

      // Validate store and get pickup request
      let store: Store | null = null;
      let pickupRequest: any = null;
      if (createParcelDto.store_id) {
        store = await this.storeRepository.findOne({
          where: { id: createParcelDto.store_id, merchant_id: merchantId },
        });
        if (!store)
          throw new NotFoundException(
            'Store not found or does not belong to this merchant. Please check the store ID.',
          );

        // Validate store is approved
        if (store.status !== StoreStatus.APPROVED) {
          throw new BadRequestException(
            `Store must be APPROVED to create parcels. Current status: ${store.status}`,
          );
        }

        // Phase 2: Auto-link to pickup request
        try {
          pickupRequest =
            await this.pickupRequestsService.findOrCreateActiveForStore(
              merchantId,
              createParcelDto.store_id,
            );
          this.logger.log(
            `[PICKUP REQUEST] Linked parcel to pickup request: ${pickupRequest.id}`,
          );
        } catch (error: any) {
          this.logger.error(
            `[PICKUP REQUEST ERROR] Could not create/find pickup request for store ${createParcelDto.store_id}, merchant ${merchantId}: ${error.message}`,
            error.stack,
          );
          // Continue without pickup request if it fails
        }
      }

      const deliveryArea = createParcelDto.delivery_coverage_area_id
        ? await this.coverageAreaRepository.findOne({
            where: { id: createParcelDto.delivery_coverage_area_id },
          })
        : null;
      if (createParcelDto.delivery_coverage_area_id && !deliveryArea)
        throw new NotFoundException(
          `Delivery coverage area not found. Please select a valid delivery area.`,
        );

      // COD amount = product_price (if product has a price, it's COD)
      const codAmount = createParcelDto.product_price || 0;
      const isCod = codAmount > 0;

      if (createParcelDto.product_weight && createParcelDto.product_weight < 0)
        throw new BadRequestException('Product weight cannot be negative.');
      const phoneRegex = /^01[0-9]{9}$/;
      if (!phoneRegex.test(createParcelDto.customer_phone))
        throw new BadRequestException(
          'Invalid customer phone number. Must be in format: 01XXXXXXXXX',
        );
      let customer, isNewCustomer;
      try {
        const result = await this.customerService.findOrCreateFromParcelPayload(
          {
            customer_name: createParcelDto.customer_name,
            customer_phone: createParcelDto.customer_phone,
            customer_address: createParcelDto.customer_address,
            customer_secondary_phone: createParcelDto.customer_secondary_phone,
            delivery_coverage_area_id:
              createParcelDto.delivery_coverage_area_id,
          },
        );
        customer = result.customer;
        isNewCustomer = result.isNew;
      } catch (error: any) {
        this.logger.error(`[CUSTOMER ERROR] ${error.message}`, error.stack);
        throw new BadRequestException(
          'Failed to process customer information. Please check the customer details.',
        );
      }
      let charges;
      try {
        charges = await this.calculateCharges(
          createParcelDto.store_id || null,
          createParcelDto.delivery_coverage_area_id || null,
          createParcelDto.product_weight || 0,
          isCod,
          codAmount,
        );
      } catch (error: any) {
        this.logger.error(`[PRICING ERROR] ${error.message}`, error.stack);
        throw new BadRequestException(
          'Failed to calculate pricing. Please try again or contact support.',
        );
      }
      let trackingNumber;
      let parcelTxId;
      try {
        trackingNumber = await this.generateTrackingNumber();
        const parcelPrefix = this.getParcelIdPrefix({
          isExchange: createParcelDto.is_exchange,
        });
        parcelTxId = await this.generateParcelTxId(parcelPrefix);
      } catch (error: any) {
        this.logger.error(
          `[TRACKING/TX_ID ERROR] ${error.message}`,
          error.stack,
        );
        throw new InternalServerErrorException(
          'Failed to generate tracking number. Please try again.',
        );
      }
      // Auto-populate Carrybee IDs from coverage area
      const recipient_carrybee_city_id =
        deliveryArea?.city_id ||
        createParcelDto.recipient_carrybee_city_id ||
        null;
      const recipient_carrybee_zone_id =
        deliveryArea?.zone_id ||
        createParcelDto.recipient_carrybee_zone_id ||
        null;
      const recipient_carrybee_area_id =
        deliveryArea?.area_id ||
        createParcelDto.recipient_carrybee_area_id ||
        null;

      const parcel = this.parcelRepository.create({
        ...parcelInput,
        merchant_id: merchantId, // merchant_id references merchants table (FK constraint)
        merchant_order_id: createParcelDto.merchant_order_id, // From frontend
        creation_request_key: requestKey ?? null,
        creation_request_fingerprint: fingerprint,
        quantity,
        customer_id: customer.id,
        tracking_number: trackingNumber,
        parcel_tx_id: parcelTxId, // Display ID like #139679
        pickup_request_id: pickupRequest?.id || null, // Phase 2: Link to pickup request
        status: ParcelStatus.PENDING,
        payment_status: PaymentStatus.UNPAID,
        financial_status: FinancialStatus.PENDING, // CRITICAL: Must always be PENDING on creation
        delivery_type: deliveryType,
        is_cod: isCod, // Auto-set based on product_price > 0
        cod_amount: codAmount, // Set from product_price
        is_exchange: createParcelDto.is_exchange || false, // Exchange flag
        delivery_charge: charges.delivery_charge,
        weight_charge: charges.weight_charge,
        cod_charge: charges.cod_charge,
        total_charge: charges.total_charge,
        // Receivable amount calculated by backend (same as /calculate-pricing)
        receivable_amount: Math.max(0, charges.receivable_amount),
        // Auto-populate Carrybee IDs from coverage area
        recipient_carrybee_city_id,
        recipient_carrybee_zone_id,
        recipient_carrybee_area_id,
      });
      parcel.tracking_context = {
        actor_type: ParcelTrackingActorType.MERCHANT,
        actor_id: merchantId,
        actor_name: user.full_name || null,
        source: 'MERCHANT_CREATE',
      };
      let savedParcel;
      try {
        savedParcel = await this.parcelRepository.save(parcel);

        // Phase 2: Update pickup request actual parcels count
        if (pickupRequest) {
          try {
            await this.pickupRequestsService.updateActualParcelsCount(
              pickupRequest.id,
            );
          } catch (error: any) {
            this.logger.warn(
              `[PICKUP REQUEST] Could not update parcel count: ${error.message}`,
            );
          }
        }
      } catch (error: any) {
        if (error.code === '23505' && requestKey && fingerprint) {
          // A concurrent request may have committed the same draft first.
          const saved = await this.findMerchantCreationRequest(merchantId, requestKey, fingerprint);
          if (saved) return saved;
        }
        this.logger.error(`[PARCEL SAVE ERROR] ${error.message}`, error.stack);
        if (error.code === '23505')
          throw new BadRequestException(
            'Duplicate tracking number detected. Please try again.',
          );
        else if (error.code === '23503') {
          // FK constraint violation - provide better error message
          const constraintMsg = error.constraint || 'unknown';
          this.logger.error(
            `[FK CONSTRAINT VIOLATION] Constraint: ${constraintMsg}, Detail: ${error.detail}`,
          );

          if (constraintMsg.includes('delivery_coverage_area')) {
            throw new BadRequestException(
              'Invalid delivery area ID. Please verify the delivery coverage area exists.',
            );
          } else if (constraintMsg.includes('store')) {
            throw new BadRequestException(
              'Invalid store ID. Please verify the store exists and belongs to your account.',
            );
          } else if (constraintMsg.includes('merchant')) {
            throw new BadRequestException(
              'Invalid merchant ID. Please contact support.',
            );
          } else if (constraintMsg.includes('customer')) {
            throw new BadRequestException(
              'Invalid customer ID. Please verify the customer exists.',
            );
          }
          throw new BadRequestException(
            'Invalid reference data. Please check store ID, delivery area ID, and customer ID.',
          );
        }
        throw new InternalServerErrorException(
          'Failed to create parcel. Please try again or contact support.',
        );
      }
      this.logger.log(
        `[PARCEL CREATED] Tracking: ${trackingNumber}, Merchant: ${merchantId}, Charge: ${charges.total_charge} BDT`,
      );

      // ===== AUTO-ASSIGN TO CARRYBEE (If Enabled) =====
      if (store && store.auto_assign_to_carrybee) {
        try {
          // Validate parcel has required Carrybee location IDs
          if (
            savedParcel.recipient_carrybee_city_id &&
            savedParcel.recipient_carrybee_zone_id &&
            savedParcel.recipient_carrybee_area_id &&
            store.hub_id // Store must be assigned to a hub
          ) {
            this.logger.log(
              `[AUTO-ASSIGN CARRYBEE] Attempting auto-assignment for parcel ${savedParcel.tracking_number}`,
            );

            // Trigger Carrybee assignment asynchronously (don't block parcel creation)
            // Note: carrybeeService.assignParcelToCarrybee will auto-fetch the provider
            this.carrybeeService
              .assignParcelToCarrybee(
                savedParcel.id,
                { provider_id: null, notes: 'Auto-assigned by system' } as any,
                store.hub_id,
              )
              .then(() => {
                this.logger.log(
                  `[AUTO-ASSIGN SUCCESS] Parcel ${savedParcel.tracking_number} assigned to Carrybee`,
                );
              })
              .catch((error) => {
                this.logger.error(
                  `[AUTO-ASSIGN FAILED] Could not auto-assign parcel ${savedParcel.tracking_number} to Carrybee: ${error.message}`,
                  error.stack,
                );
                // Don't throw error - parcel creation should succeed even if auto-assignment fails
              });
          } else {
            this.logger.warn(
              `[AUTO-ASSIGN SKIPPED] Parcel ${savedParcel.tracking_number} missing Carrybee location IDs or hub assignment`,
            );
          }
        } catch (error: any) {
          this.logger.error(
            `[AUTO-ASSIGN ERROR] ${error.message}`,
            error.stack,
          );
          // Don't throw - parcel creation succeeded
        }
      }

      return savedParcel;
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof InternalServerErrorException
      )
        throw error;
      this.logger.error(`[PARCEL CREATE ERROR] ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        'An unexpected error occurred while creating the parcel. Please try again.',
      );
    }
  }

  /**
   * Create parcel by Hub Manager (Create & Receive)
   * Sets status to IN_HUB immediately
   */
  async createByHubManager(
    createParcelDto: CreateParcelDto,
    hubManagerUserId: string,
    hubId: string,
  ): Promise<Parcel> {
    try {
      // 1. Validate Merchant ID (Must be provided by Hub Manager)
      // The dropdown in frontend sends merchant_id
      const merchantId = createParcelDto.merchant_id;
      if (!merchantId) {
        throw new BadRequestException(
          'Merchant ID is required for Hub Manager creation',
        );
      }

      // 2. Validate Store
      // Ensure the store belongs to the merchant AND is assigned to this Hub
      const store = await this.storeRepository.findOne({
        where: {
          id: createParcelDto.store_id,
          merchant_id: merchantId,
          hub_id: hubId, // Security check: Ensure store belongs to this Hub
        },
      });

      if (!store) {
        throw new NotFoundException(
          'Store not found, does not belong to this merchant, or is not assigned to your hub.',
        );
      }

      // Validate store is approved
      if (store.status !== StoreStatus.APPROVED) {
        throw new BadRequestException(
          `Store must be APPROVED to create parcels. Current status: ${store.status}`,
        );
      }

      // 3. Find/Create Customer (Reused logic)
      let customer;
      try {
        const result = await this.customerService.findOrCreateFromParcelPayload(
          {
            customer_name: createParcelDto.customer_name,
            customer_phone: createParcelDto.customer_phone,
            customer_address: createParcelDto.customer_address,
            customer_secondary_phone: createParcelDto.customer_secondary_phone,
            delivery_coverage_area_id:
              createParcelDto.delivery_coverage_area_id,
          },
        );
        customer = result.customer;
      } catch (error: any) {
        throw new BadRequestException(
          'Invalid customer details: ' + error.message,
        );
      }

      // 4. Calculate Charges
      const codAmount = createParcelDto.product_price || 0;
      const isCod = codAmount > 0;

      const charges = await this.calculateCharges(
        createParcelDto.store_id || null,
        createParcelDto.delivery_coverage_area_id || null,
        createParcelDto.product_weight || 0,
        isCod,
        codAmount,
      );

      // 5. Generate Tracking Number
      const trackingNumber = await this.generateTrackingNumber();
      const parcelPrefix = this.getParcelIdPrefix({
        isExchange: createParcelDto.is_exchange,
      });
      const parcelTxId = await this.generateParcelTxId(parcelPrefix);

      // 6. Carrybee Mapping (Optional/Existing logic)
      const deliveryArea = createParcelDto.delivery_coverage_area_id
        ? await this.coverageAreaRepository.findOne({
            where: { id: createParcelDto.delivery_coverage_area_id },
          })
        : null;

      // 7. Create Parcel Entity
      const parcel = this.parcelRepository.create({
        ...createParcelDto,
        merchant_id: merchantId,
        customer_id: customer.id,
        tracking_number: trackingNumber,
        parcel_tx_id: parcelTxId,

        // --- KEY DIFFERENCES FOR HUB MANAGER ---
        status: ParcelStatus.PENDING, // Goes to receive queue first
        current_hub_id: hubId, // Associated with this hub
        // -------------------------------------

        pickup_request_id: null, // No pickup request needed, it's already here
        payment_status: PaymentStatus.UNPAID,
        delivery_type: createParcelDto.delivery_type || DeliveryType.NORMAL,
        is_cod: isCod,
        cod_amount: codAmount,
        is_exchange: createParcelDto.is_exchange || false,

        // Financials
        delivery_charge: charges.delivery_charge,
        weight_charge: charges.weight_charge,
        cod_charge: charges.cod_charge,
        total_charge: charges.total_charge,
        receivable_amount: Math.max(0, charges.receivable_amount),

        // Carrybee fields
        recipient_carrybee_city_id: deliveryArea?.city_id || null,
        recipient_carrybee_zone_id: deliveryArea?.zone_id || null,
        recipient_carrybee_area_id: deliveryArea?.area_id || null,
      });
      parcel.tracking_context = {
        actor_type: ParcelTrackingActorType.HUB,
        actor_id: hubId,
        source: 'HUB_CREATE',
      };

      const savedParcel = await this.parcelRepository.save(parcel);

      this.logger.log(
        `[HUB PARCEL CREATE] ${trackingNumber} created by Hub ${hubId} for Merchant ${merchantId}`,
      );

      // ===== AUTO-ASSIGN TO CARRYBEE (If Enabled) =====
      if (store.auto_assign_to_carrybee) {
        try {
          // Validate parcel has required Carrybee location IDs
          if (
            savedParcel.recipient_carrybee_city_id &&
            savedParcel.recipient_carrybee_zone_id &&
            savedParcel.recipient_carrybee_area_id
          ) {
            this.logger.log(
              `[AUTO-ASSIGN CARRYBEE] Hub Manager - Attempting auto-assignment for parcel ${savedParcel.tracking_number}`,
            );

            // Trigger Carrybee assignment asynchronously
            this.carrybeeService
              .assignParcelToCarrybee(
                savedParcel.id,
                {
                  provider_id: null,
                  notes: 'Auto-assigned by hub manager',
                } as any,
                hubId,
              )
              .then(() => {
                this.logger.log(
                  `[AUTO-ASSIGN SUCCESS] Hub Manager - Parcel ${savedParcel.tracking_number} assigned to Carrybee`,
                );
              })
              .catch((error) => {
                this.logger.error(
                  `[AUTO-ASSIGN FAILED] Hub Manager - Could not auto-assign parcel ${savedParcel.tracking_number}: ${error.message}`,
                  error.stack,
                );
              });
          } else {
            this.logger.warn(
              `[AUTO-ASSIGN SKIPPED] Hub Manager - Parcel ${savedParcel.tracking_number} missing Carrybee location IDs`,
            );
          }
        } catch (error: any) {
          this.logger.error(
            `[AUTO-ASSIGN ERROR] Hub Manager - ${error.message}`,
            error.stack,
          );
        }
      }

      return savedParcel;
    } catch (error: any) {
      this.logger.error(`[HUB CREATE ERROR] ${error.message}`, error.stack);
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      )
        throw error;
      throw new InternalServerErrorException(
        'Failed to create and receive parcel',
      );
    }
  }

  /**
   * Create parcel by Admin (Create & Receive)
   * Sets status to IN_HUB immediately at the hub assigned to the store.
   */
  async createByAdmin(
    dto: AdminCreateParcelDto,
    adminId: string,
  ): Promise<Parcel> {
    try {
      const { merchant_id, store_id } = dto;

      // 1. Validate Store and Merchant relationship
      const store = await this.storeRepository.findOne({
        where: {
          id: store_id,
          merchant_id: merchant_id,
        },
      });

      if (!store) {
        throw new NotFoundException(
          'Store not found or does not belong to the specified merchant.',
        );
      }

      // Validate store is approved
      if (store.status !== StoreStatus.APPROVED) {
        throw new BadRequestException(
          `Store must be APPROVED to create parcels. Current status: ${store.status}`,
        );
      }

      if (!store.hub_id) {
        throw new BadRequestException(
          `Store "${store.business_name}" is not assigned to any hub. Please assign a hub to the store first.`,
        );
      }

      const hub_id = store.hub_id;

      // 2. Find/Create Customer (Reused logic)
      let customer;
      try {
        const result = await this.customerService.findOrCreateFromParcelPayload(
          {
            customer_name: dto.customer_name,
            customer_phone: dto.customer_phone,
            customer_address: dto.customer_address,
            customer_secondary_phone: dto.customer_secondary_phone,
            delivery_coverage_area_id: dto.delivery_coverage_area_id,
          },
        );
        customer = result.customer;
      } catch (error: any) {
        throw new BadRequestException(
          'Invalid customer details: ' + error.message,
        );
      }

      // 3. Calculate Charges
      const codAmount = dto.product_price || 0;
      const isCod = codAmount > 0;

      const charges = await this.calculateCharges(
        dto.store_id,
        dto.delivery_coverage_area_id || null,
        dto.product_weight || 0,
        isCod,
        codAmount,
      );

      // 4. Generate Tracking & Transaction IDs
      const trackingNumber = await this.generateTrackingNumber();
      const parcelPrefix = this.getParcelIdPrefix({
        isExchange: dto.is_exchange,
      });
      const parcelTxId = await this.generateParcelTxId(parcelPrefix);

      // 5. Carrybee Mapping
      const deliveryArea = dto.delivery_coverage_area_id
        ? await this.coverageAreaRepository.findOne({
            where: { id: dto.delivery_coverage_area_id },
          })
        : null;

      // 6. Create Parcel Entity
      const parcel = this.parcelRepository.create({
        ...dto,
        customer_id: customer.id,
        tracking_number: trackingNumber,
        parcel_tx_id: parcelTxId,

        // --- KEY DIFFERENCES FOR ADMIN ---
        status: ParcelStatus.IN_HUB, // Set to IN_HUB immediately for Admin Receive
        current_hub_id: hub_id,
        origin_hub_id: hub_id,
        received_at: new Date(),
        picked_up_at: new Date(),
        // ---------------------------------

        pickup_request_id: null,
        payment_status: PaymentStatus.UNPAID,
        delivery_type: dto.delivery_type || DeliveryType.NORMAL,
        is_cod: isCod,
        cod_amount: codAmount,
        is_exchange: dto.is_exchange || false,

        // Financials
        delivery_charge: charges.delivery_charge,
        weight_charge: charges.weight_charge,
        cod_charge: charges.cod_charge,
        total_charge: charges.total_charge,
        receivable_amount: Math.max(0, charges.receivable_amount),

        // Carrybee fields
        recipient_carrybee_city_id: deliveryArea?.city_id || null,
        recipient_carrybee_zone_id: deliveryArea?.zone_id || null,
        recipient_carrybee_area_id: deliveryArea?.area_id || null,
      });
      parcel.tracking_context = {
        actor_type: ParcelTrackingActorType.ADMIN,
        actor_id: adminId,
        source: 'ADMIN_CREATE',
      };

      const savedParcel = await this.parcelRepository.save(parcel);

      this.logger.log(
        `[ADMIN PARCEL CREATE] ${trackingNumber} created and received by Admin ${adminId} for Hub ${hub_id}`,
      );

      // 7. Auto-assign to Carrybee (If Enabled)
      if (store.auto_assign_to_carrybee) {
        try {
          if (
            savedParcel.recipient_carrybee_city_id &&
            savedParcel.recipient_carrybee_zone_id &&
            savedParcel.recipient_carrybee_area_id
          ) {
            this.logger.log(
              `[AUTO-ASSIGN CARRYBEE] Admin - Attempting auto-assignment for parcel ${savedParcel.tracking_number}`,
            );

            this.carrybeeService
              .assignParcelToCarrybee(
                savedParcel.id,
                {
                  provider_id: null,
                  notes: 'Auto-assigned by admin',
                } as any,
                hub_id,
              )
              .then(() => {
                this.logger.log(
                  `[AUTO-ASSIGN SUCCESS] Admin - Parcel ${savedParcel.tracking_number} assigned to Carrybee`,
                );
              })
              .catch((error) => {
                this.logger.error(
                  `[AUTO-ASSIGN FAILED] Admin - Could not auto-assign parcel ${savedParcel.tracking_number}: ${error.message}`,
                  error.stack,
                );
              });
          }
        } catch (error: any) {
          this.logger.error(
            `[AUTO-ASSIGN ERROR] Admin - ${error.message}`,
            error.stack,
          );
        }
      }

      return savedParcel;
    } catch (error: any) {
      this.logger.error(`[ADMIN CREATE ERROR] ${error.message}`, error.stack);
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      )
        throw error;
      throw new InternalServerErrorException(
        'Failed to create and receive parcel by admin',
      );
    }
  }

  async findAllForMerchant(
    merchantId: string,
    page: number = 1,
    limit: number = 20,
    status?: ParcelStatusFilter,
    storeId?: string,
    sortBy: string = 'created_at',
    order: 'ASC' | 'DESC' = 'DESC',
    days?: number,
    startDate?: string,
    endDate?: string,
    paymentStatus?: PaymentStatus,
    search?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
    activeStatus?: MerchantActiveParcelStatus,
    includeStatusOptions = false,
  ): Promise<PaginatedResponse<Parcel> & { available_statuses?: ParcelStatus[] }> {
    try {
      if (!merchantId) {
        throw new ForbiddenException('Merchant ID is required');
      }

      const queryBuilder = this.parcelRepository
        .createQueryBuilder('parcel')
        .leftJoinAndSelect('parcel.merchant', 'merchant')
        .leftJoinAndSelect('merchant.user', 'merchantUser')
        .leftJoinAndSelect('parcel.store', 'store')
        .leftJoinAndSelect('store.hub', 'storeHub')
        .leftJoinAndSelect('store.merchant', 'storeMerchant')
        .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
        .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
        .leftJoinAndSelect('parcel.customer', 'customer')
        .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
        .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
        .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
        .leftJoinAndSelect('parcel.currentHub', 'currentHub')
        .leftJoinAndSelect('parcel.originHub', 'originHub')
        .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
        .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider')
        .where('parcel.merchant_id = :merchantId', { merchantId });

      if (status === 'ACTIVE') {
        queryBuilder.andWhere('parcel.status IN (:...activeStatuses)', {
          activeStatuses: MERCHANT_ACTIVE_PARCEL_STATUSES,
        });
        queryBuilder.andWhere('parcel.is_return_parcel IS NOT TRUE');
      }

      if (startDate || endDate) {
        if (!startDate || !endDate) {
          throw new BadRequestException(
            'startDate and endDate must be provided together',
          );
        }

        const parsedStartDate = this.parseDateOnlyAsUtc(startDate, 'startDate');

        const parsedEndDate = this.parseDateOnlyAsUtc(endDate, 'endDate');

        if (parsedStartDate > parsedEndDate) {
          throw new BadRequestException(
            'startDate must be less than or equal to endDate',
          );
        }

        parsedEndDate.setUTCHours(23, 59, 59, 999);

        queryBuilder.andWhere(
          'parcel.created_at BETWEEN :startDate AND :endDate',
          {
            startDate: parsedStartDate,
            endDate: parsedEndDate,
          },
        );
      } else if (days) {
        const daysEndDate = new Date();
        const daysStartDate = new Date(daysEndDate);

        daysStartDate.setDate(daysStartDate.getDate() - (days - 1));

        daysStartDate.setHours(0, 0, 0, 0);

        queryBuilder.andWhere(
          'parcel.created_at BETWEEN :startDate AND :endDate',
          {
            startDate: daysStartDate,
            endDate: daysEndDate,
          },
        );
      }

      this.applyParcelListFilters(queryBuilder, {
        search,
        storeId,
        customerName,
        customerPhone,
        merchantName,
        area,
        minAmount,
        maxAmount,
        deliveryType,
        paymentStatus,
      });

      const availableStatuses = includeStatusOptions ? await this.findAvailableStatuses(queryBuilder) : undefined;
      if (status === 'ACTIVE' && activeStatus) {
        queryBuilder.andWhere('parcel.status = :activeStatus', { activeStatus });
      } else if (status && status !== 'ACTIVE') {
        queryBuilder.andWhere('parcel.status = :status', { status });
      }
      this.applyParcelListSorting(queryBuilder, sortBy, order);

      queryBuilder.skip((page - 1) * limit).take(limit);

      const [items, total] = await queryBuilder.getManyAndCount();

      const totalPages = Math.ceil(total / limit);

      const pagination: PaginationMeta = {
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      };

      this.logger.log(
        `Retrieved ${items.length} parcels for merchant ${merchantId}`,
      );

      return {
        items,
        pagination,
        ...(availableStatuses && { available_statuses: availableStatuses }),
      };
    } catch (error: any) {
      if (
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }

      this.logger.error(`[FIND PARCELS ERROR] ${error.message}`, error.stack);

      throw new InternalServerErrorException(
        'Failed to retrieve parcels. Please try again.',
      );
    }
  }

  getTimeline(parcel: Parcel, audience: TimelineAudience) {
    return this.parcelTrackingService.timelineFor(parcel, audience);
  }

  async findOneByTrackingNumber(trackingNumber: string): Promise<Parcel> {
    try {
      const normalizedTrackingNumber = trackingNumber?.trim();
      if (!normalizedTrackingNumber) {
        throw new BadRequestException('Tracking number is required');
      }
      const parcel = await this.parcelRepository.findOne({
        where: [
          { tracking_number: normalizedTrackingNumber },
          { parcel_tx_id: normalizedTrackingNumber },
        ],
        relations: this.parcelDetailRelations,
      });
      if (!parcel) throw new NotFoundException('Parcel not found');
      return await this.parcelTrackingService.enrichParcel(parcel);
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      )
        throw error;
      this.logger.error(
        `[FIND PARCEL BY TRACKING ERROR] ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException(
        'Failed to retrieve parcel details. Please try again.',
      );
    }
  }

  async findOne(
    id: string,
    merchantId: string | null,
    isAdmin: boolean = false,
    riderId: string | null = null,
    hubId: string | null = null,
  ): Promise<Parcel> {
    try {
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(id))
        throw new BadRequestException('Invalid parcel ID format');
      const parcel = await this.parcelRepository.findOne({
        where: { id },
        relations: this.parcelDetailRelations,
      });
      if (!parcel) throw new NotFoundException(`Parcel not found`);
      // Rider can only view parcels assigned to them
      if (riderId) {
        if (parcel.assigned_rider_id !== riderId)
          throw new ForbiddenException(
            'You do not have permission to view this parcel',
          );
      }
      // Keep detail access consistent with the hub parcel list: a parcel is in
      // scope when it is currently at the hub or belongs to one of its stores.
      if (hubId) {
        const belongsToHub =
          parcel.current_hub_id === hubId || parcel.store?.hub_id === hubId;
        if (!belongsToHub)
          throw new ForbiddenException(
            'You do not have permission to view this parcel',
          );
      }
      // merchant_id references merchants table, so compare with merchantId from JWT
      if (
        !riderId &&
        !hubId &&
        !isAdmin &&
        merchantId &&
        parcel.merchant_id !== merchantId
      )
        throw new ForbiddenException(
          'You do not have permission to view this parcel',
        );
      return await this.parcelTrackingService.enrichParcel(parcel);
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      this.logger.error(
        `[FIND ONE PARCEL ERROR] ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException(
        'Failed to retrieve parcel details. Please try again.',
      );
    }
  }

  async findForShippingLabels(
    parcelIds: string[],
    merchantId: string | null,
    isAdmin: boolean,
    hubId: string | null,
  ): Promise<Parcel[]> {
    const uniqueIds = Array.from(new Set(parcelIds));
    const parcels = await this.parcelRepository.find({
      where: { id: In(uniqueIds) },
      relations: this.parcelDetailRelations,
    });
    const parcelsById = new Map(parcels.map((parcel) => [parcel.id, parcel]));

    for (const parcelId of uniqueIds) {
      if (!parcelsById.has(parcelId)) {
        throw new NotFoundException(`Parcel with ID ${parcelId} not found`);
      }
    }

    if (!isAdmin && !merchantId && !hubId) {
      throw new ForbiddenException(
        'You do not have permission to print shipping labels',
      );
    }

    for (const parcel of parcels) {
      if (merchantId && parcel.merchant_id !== merchantId) {
        throw new ForbiddenException(
          'One or more parcels do not belong to this merchant',
        );
      }
      if (hubId && parcel.current_hub_id !== hubId) {
        throw new ForbiddenException(
          'One or more parcels are not currently assigned to this hub',
        );
      }
    }

    return uniqueIds.map((parcelId) => parcelsById.get(parcelId)!);
  }

  async calculatePricing(
    userId: string,
    calculateDto: CalculatePricingDto,
    merchantId?: string,
  ): Promise<{
    delivery_fee: number;
    cod_fee: number;
    weight_charge: number;
    discount: number;
    total_fee: number;
    receivable_amount: number;
  }> {
    try {
      if (!userId) throw new ForbiddenException('User ID (userId) is required');
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(calculateDto.store_id))
        throw new BadRequestException('Invalid store ID format');
      if (!uuidRegex.test(calculateDto.delivery_coverage_area_id))
        throw new BadRequestException(
          'Invalid delivery coverage area ID format',
        );

      // If merchantId not provided (backward compatibility), fetch it
      if (!merchantId) {
        const merchant = await this.merchantRepository.findOne({
          where: { user_id: userId },
        });
        if (!merchant)
          throw new NotFoundException(
            'Merchant profile not found for this user. Please contact support.',
          );
        merchantId = merchant.id;
      }

      // Validate store belongs to merchant
      const store = await this.storeRepository.findOne({
        where: { id: calculateDto.store_id, merchant_id: merchantId },
      });
      if (!store)
        throw new NotFoundException(
          'Store not found or does not belong to this merchant.',
        );

      const deliveryArea = await this.coverageAreaRepository.findOne({
        where: { id: calculateDto.delivery_coverage_area_id },
      });
      if (!deliveryArea)
        throw new NotFoundException(
          `Delivery coverage area not found. Please select a valid delivery area.`,
        );
      const pricingZone = this.determinePricingZone(deliveryArea);
      const pricingConfig = await this.pricingService.getActivePricing(
        calculateDto.store_id,
        pricingZone,
      );

      // Get default/fixed values for this zone
      const defaults = this.pricingService.getDefaultPricingValues(pricingZone);

      // Fixed values (not configurable)
      const freeWeightKg = defaults.free_weight_kg; // 0.5 for INSIDE_DHAKA, 1 for others
      const chargePerStep = defaults.charge_per_step; // 10 for INSIDE_DHAKA, 20 for others

      // Configurable values
      let deliveryFee = defaults.delivery_charge;
      let codPercentage = defaults.cod_percentage;
      let weightStepKg = defaults.weight_step_kg;
      let discountPercentage: number = 0;

      if (pricingConfig) {
        deliveryFee = Number(pricingConfig.delivery_charge);
        codPercentage = Number(pricingConfig.cod_percentage);
        weightStepKg =
          Number(pricingConfig.weight_step_kg) || defaults.weight_step_kg;
        discountPercentage = pricingConfig.discount_percentage
          ? Number(pricingConfig.discount_percentage)
          : 0;
      }

      // Calculate weight charge
      const billableWeight = Math.max(0, calculateDto.weight_kg - freeWeightKg);
      let weightCharge = 0;
      if (billableWeight > 0) {
        const totalSteps = Math.ceil(billableWeight / weightStepKg);
        weightCharge = totalSteps * chargePerStep;
      }

      // Calculate COD fee
      const codFee =
        Math.round(
          ((calculateDto.amount_to_receive * codPercentage) / 100) * 100,
        ) / 100;

      // Calculate discount (on delivery fee)
      const discount =
        Math.round(((deliveryFee * discountPercentage) / 100) * 100) / 100;

      // Calculate total fee
      const totalFee =
        Math.round((deliveryFee + codFee + weightCharge - discount) * 100) /
        100;

      // Calculate receivable amount
      const receivableAmount =
        Math.round((calculateDto.amount_to_receive - totalFee) * 100) / 100;

      return {
        delivery_fee: deliveryFee,
        cod_fee: codFee,
        weight_charge: weightCharge,
        discount: discount,
        total_fee: totalFee,
        receivable_amount: receivableAmount,
      };
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      this.logger.error(
        `[CALCULATE PRICING ERROR] ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException(
        'Failed to calculate pricing. Please try again.',
      );
    }
  }

  /**
   * Calculate total delivery cost with detailed breakdown
   * Returns: Delivery Fee, COD Fee, Weight Charge, Discount, Total Fee
   */
  async calculateTotalPricing(
    userId: string,
    calculateDto: CalculateTotalPricingDto,
    merchantId?: string,
  ): Promise<{
    zone: string;
    delivery_fee: number;
    cod_fee: number;
    weight_charge: number;
    discount: number;
    total_fee: number;
    breakdown: {
      base_delivery_charge: number;
      // Zone-based weight charge details
      free_weight_kg: number;
      billable_weight_kg: number;
      weight_step_kg: number;
      charge_per_step: number;
      total_steps: number;
      weight_charge_breakdown: string;
      cod_percentage: number;
      discount_percentage: number | null;
      weight_kg: number;
      quantity: number;
      cod_amount: number;
    };
  }> {
    try {
      if (!userId) throw new ForbiddenException('User ID (userId) is required');

      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(calculateDto.store_id))
        throw new BadRequestException('Invalid store ID format');
      if (!uuidRegex.test(calculateDto.delivery_coverage_area_id))
        throw new BadRequestException(
          'Invalid delivery coverage area ID format',
        );

      // Default values
      const weight = calculateDto.weight ?? 0.5;
      const quantity = calculateDto.quantity ?? 1;
      const codAmount = calculateDto.cod_amount ?? 0;

      // If merchantId not provided (backward compatibility), fetch it
      if (!merchantId) {
        const merchant = await this.merchantRepository.findOne({
          where: { user_id: userId },
        });
        if (!merchant)
          throw new NotFoundException(
            'Merchant profile not found for this user. Please contact support.',
          );
        merchantId = merchant.id;
      }

      // Validate store belongs to merchant
      const store = await this.storeRepository.findOne({
        where: { id: calculateDto.store_id, merchant_id: merchantId },
      });
      if (!store)
        throw new NotFoundException(
          'Store not found or does not belong to this merchant.',
        );

      const deliveryArea = await this.coverageAreaRepository.findOne({
        where: { id: calculateDto.delivery_coverage_area_id },
      });
      if (!deliveryArea)
        throw new NotFoundException(
          `Delivery coverage area not found. Please select a valid delivery area.`,
        );

      const pricingZone = this.determinePricingZone(deliveryArea);
      const { baseDeliveryCharge, codPercentage, discountPercentage } =
        await this.getEffectiveDeliveryPricing(
          calculateDto.store_id,
          pricingZone,
        );

      // Calculate fees
      const deliveryFee = baseDeliveryCharge;

      // COD fee: percentage of COD amount
      const codFee =
        codAmount > 0
          ? Math.round(((codAmount * codPercentage) / 100) * 100) / 100
          : 0;

      // Weight charge: Use zone-based step calculation
      const weightChargeResult =
        await this.pricingService.calculateWeightCharge(
          calculateDto.store_id,
          pricingZone,
          weight,
        );
      const weightCharge = weightChargeResult.weight_charge;

      // Subtotal before discount
      const subtotal = deliveryFee + codFee + weightCharge;

      // Discount: percentage of subtotal
      const discount = discountPercentage
        ? Math.round(((subtotal * discountPercentage) / 100) * 100) / 100
        : 0;

      // Total fee
      const totalFee = Math.round((subtotal - discount) * 100) / 100;

      this.logger.log(
        `[TOTAL PRICING] Zone: ${pricingZone}, Delivery: ৳${deliveryFee}, ` +
          `COD: ৳${codFee}, Weight: ৳${weightCharge}, Discount: -৳${discount}, Total: ৳${totalFee}`,
      );

      return {
        zone: pricingZone,
        delivery_fee: deliveryFee,
        cod_fee: codFee,
        weight_charge: weightCharge,
        discount: discount,
        total_fee: totalFee,
        breakdown: {
          base_delivery_charge: baseDeliveryCharge,
          // Zone-based weight charge details
          free_weight_kg: weightChargeResult.free_weight_kg,
          billable_weight_kg: weightChargeResult.billable_weight_kg,
          weight_step_kg: weightChargeResult.weight_step_kg,
          charge_per_step: weightChargeResult.charge_per_step,
          total_steps: weightChargeResult.total_steps,
          weight_charge_breakdown: weightChargeResult.breakdown,
          cod_percentage: codPercentage,
          discount_percentage: discountPercentage,
          weight_kg: weight,
          quantity: quantity,
          cod_amount: codAmount,
        },
      };
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        throw error;
      this.logger.error(
        `[CALCULATE TOTAL PRICING ERROR] ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException(
        'Failed to calculate total pricing. Please try again.',
      );
    }
  }

  async findAll(
    page: number = 1,
    limit: number = 20,
    status?: ParcelStatusFilter,
    merchantId?: string,
    sortBy: string = 'created_at',
    order: 'ASC' | 'DESC' = 'DESC',
    days?: number,
    startDate?: string,
    endDate?: string,
    paymentStatus?: PaymentStatus,
    search?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
    storeId?: string,
    hubId?: string,
    includeStatusOptions = false,
  ): Promise<PaginatedResponse<Parcel> & { available_statuses?: ParcelStatus[] }> {
    try {
      const queryBuilder = this.parcelRepository
        .createQueryBuilder('parcel')
        .leftJoinAndSelect('parcel.merchant', 'merchant')
        .leftJoinAndSelect('merchant.user', 'merchantUser')
        .leftJoinAndSelect('parcel.store', 'store')
        .leftJoinAndSelect('store.hub', 'storeHub')
        .leftJoinAndSelect('store.merchant', 'storeMerchant')
        .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
        .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
        .leftJoinAndSelect('parcel.customer', 'customer')
        .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
        .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
        .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
        .leftJoinAndSelect('parcel.currentHub', 'currentHub')
        .leftJoinAndSelect('parcel.originHub', 'originHub')
        .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
        .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider');

      if (status === 'ACTIVE') {
        queryBuilder.andWhere('parcel.status IN (:...activeStatuses)', {
          activeStatuses: this.activeParcelStatuses,
        });
      }

      if (startDate || endDate) {
        if (!startDate || !endDate) {
          throw new BadRequestException(
            'startDate and endDate must be provided together',
          );
        }

        const parsedStartDate = this.parseDateOnlyAsUtc(startDate, 'startDate');

        const parsedEndDate = this.parseDateOnlyAsUtc(endDate, 'endDate');

        if (parsedStartDate > parsedEndDate) {
          throw new BadRequestException(
            'startDate must be less than or equal to endDate',
          );
        }

        parsedEndDate.setUTCHours(23, 59, 59, 999);

        queryBuilder.andWhere(
          'parcel.created_at BETWEEN :startDate AND :endDate',
          {
            startDate: parsedStartDate,
            endDate: parsedEndDate,
          },
        );
      } else if (days) {
        const daysEndDate = new Date();
        const daysStartDate = new Date(daysEndDate);

        daysStartDate.setDate(daysStartDate.getDate() - (days - 1));

        daysStartDate.setHours(0, 0, 0, 0);

        queryBuilder.andWhere(
          'parcel.created_at BETWEEN :startDate AND :endDate',
          {
            startDate: daysStartDate,
            endDate: daysEndDate,
          },
        );
      }

      if (hubId) {
        queryBuilder.andWhere('parcel.current_hub_id = :hubId', { hubId });
      }

      this.applyParcelListFilters(queryBuilder, {
        search,
        merchantId,
        storeId,
        customerName,
        customerPhone,
        merchantName,
        area,
        minAmount,
        maxAmount,
        deliveryType,
        paymentStatus,
      });

      const availableStatuses = includeStatusOptions ? await this.findAvailableStatuses(queryBuilder) : undefined;
      if (status && status !== 'ACTIVE') {
        queryBuilder.andWhere('parcel.status = :status', { status });
      }
      this.applyParcelListSorting(queryBuilder, sortBy, order);

      queryBuilder.skip((page - 1) * limit).take(limit);

      const [items, total] = await queryBuilder.getManyAndCount();

      const totalPages = Math.ceil(total / limit);

      const pagination: PaginationMeta = {
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      };

      this.logger.log(`Retrieved ${items.length} parcels (Admin view)`);

      return {
        items,
        pagination,
        ...(availableStatuses && { available_statuses: availableStatuses }),
      };
    } catch (error: any) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      this.logger.error(
        `[FIND ALL PARCELS ERROR] ${error.message}`,
        error.stack,
      );

      throw new InternalServerErrorException(
        'Failed to retrieve parcels. Please try again.',
      );
    }
  }

  /**
   * Get all parcels received by a hub (for hub managers)
   * Returns full non-sensitive parcel payloads for hub manager views
   */
  async findAllForHub(
    hubId: string,
    page: number = 1,
    limit: number = 20,
    status?: ParcelStatusFilter,
    sortBy: string = 'created_at',
    order: 'ASC' | 'DESC' = 'DESC',
    days?: number,
    startDate?: string,
    endDate?: string,
    paymentStatus?: PaymentStatus,
    search?: string,
    merchantId?: string,
    storeId?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
    isReceiptQueue: boolean = false,
  ): Promise<PaginatedResponse<any>> {
    try {
      const stores = await this.storeRepository.find({
        where: { hub_id: hubId },
        select: ['id'],
      });

      const storeIds = stores.map((store) => store.id);

      if (storeIds.length === 0) {
        return {
          items: [],
          pagination: {
            total: 0,
            page,
            limit,
            totalPages: 0,
            hasNext: false,
            hasPrev: false,
          },
        };
      }

      const queryBuilder = this.parcelRepository
        .createQueryBuilder('parcel')
        .leftJoinAndSelect('parcel.merchant', 'merchant')
        .leftJoinAndSelect('merchant.user', 'merchantUser')
        .leftJoinAndSelect('parcel.store', 'store')
        .leftJoinAndSelect('store.hub', 'storeHub')
        .leftJoinAndSelect('store.merchant', 'storeMerchant')
        .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
        .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
        .leftJoinAndSelect('parcel.customer', 'customer')
        .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
        .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
        .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
        .leftJoinAndSelect('parcel.currentHub', 'currentHub')
        .leftJoinAndSelect('parcel.originHub', 'originHub')
        .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
        .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider')
        .where('parcel.store_id IN (:...storeIds)', { storeIds });

      if (status === 'ACTIVE') {
        queryBuilder.andWhere('parcel.status IN (:...activeStatuses)', {
          activeStatuses: this.activeParcelStatuses,
        });
      } else if (status) {
        queryBuilder.andWhere('parcel.status = :status', { status });
      } else if (isReceiptQueue) {
        queryBuilder.andWhere('parcel.status IN (:...defaultStatuses)', {
          defaultStatuses: PARCEL_RECEIPT_STATUSES,
        });
      }

      if (startDate || endDate) {
        if (!startDate || !endDate) {
          throw new BadRequestException(
            'startDate and endDate must be provided together',
          );
        }

        const parsedStartDate = this.parseDateOnlyAsUtc(startDate, 'startDate');

        const parsedEndDate = this.parseDateOnlyAsUtc(endDate, 'endDate');

        if (parsedStartDate > parsedEndDate) {
          throw new BadRequestException(
            'startDate must be less than or equal to endDate',
          );
        }

        parsedEndDate.setUTCHours(23, 59, 59, 999);

        queryBuilder.andWhere(
          'parcel.created_at BETWEEN :startDate AND :endDate',
          {
            startDate: parsedStartDate,
            endDate: parsedEndDate,
          },
        );
      } else if (days) {
        const daysEndDate = new Date();
        const daysStartDate = new Date(daysEndDate);

        daysStartDate.setDate(daysStartDate.getDate() - (days - 1));

        daysStartDate.setHours(0, 0, 0, 0);

        queryBuilder.andWhere(
          'parcel.created_at BETWEEN :startDate AND :endDate',
          {
            startDate: daysStartDate,
            endDate: daysEndDate,
          },
        );
      }

      this.applyParcelListFilters(queryBuilder, {
        search,
        merchantId,
        storeId,
        customerName,
        customerPhone,
        merchantName,
        area,
        minAmount,
        maxAmount,
        deliveryType,
        paymentStatus,
      });

      this.applyParcelListSorting(queryBuilder, sortBy, order);

      queryBuilder.skip((page - 1) * limit).take(limit);

      const [parcels, total] = await queryBuilder.getManyAndCount();

      const totalPages = Math.ceil(total / limit);

      const pagination: PaginationMeta = {
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      };

      const items = parcels;

      this.logger.log(`Retrieved ${items.length} parcels for hub ${hubId}`);

      return {
        items,
        pagination,
      };
    } catch (error: any) {
      if (error instanceof BadRequestException) {
        throw error;
      }

      this.logger.error(
        `[FIND PARCELS FOR HUB ERROR] ${error.message}`,
        error.stack,
      );

      throw new InternalServerErrorException(
        'Failed to retrieve parcels for hub. Please try again.',
      );
    }
  }

  async getTodayDashboardParcelsForHub(hubId: string): Promise<any[]> {
    try {
      const stores = await this.storeRepository.find({
        where: { hub_id: hubId },
        select: ['id'],
      });

      const storeIds = stores.map((store) => store.id);
      if (storeIds.length === 0) {
        return [];
      }

      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date();
      endOfDay.setHours(23, 59, 59, 999);

      const parcels = await this.parcelRepository
        .createQueryBuilder('parcel')
        .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
        .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
        .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
        .where('parcel.store_id IN (:...storeIds)', { storeIds })
        .andWhere('parcel.created_at BETWEEN :startOfDay AND :endOfDay', {
          startOfDay,
          endOfDay,
        })
        .andWhere('parcel.cod_cleared_at IS NULL')
        .orderBy('parcel.created_at', 'DESC')
        .getMany();

      return parcels.map((parcel) => ({
        id: parcel.id,
        tracking_number: parcel.tracking_number,
        status: parcel.status,
        rider_name: parcel.assignedRider?.user?.full_name ?? null,
        rider_photo: parcel.assignedRider?.photo ?? null,
        vehicle: parcel.assignedRider?.bike_type ?? null,
        parcel_destination: parcel.customer_address ?? null,
        delivery_area: parcel.delivery_area ?? null,
        destination_hub: parcel.destinationHub
          ? {
              id: parcel.destinationHub.id,
              branch_name: parcel.destinationHub.branch_name,
            }
          : null,
      }));
    } catch (error: any) {
      this.logger.error(
        `[TODAY DASHBOARD PARCELS ERROR] ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException(
        'Failed to retrieve today dashboard parcels. Please try again.',
      );
    }
  }

  async findInHubStatusesForHub(
    hubId: string,
    page: number = 1,
    limit: number = 20,
    sortBy: string = 'created_at',
    order: 'ASC' | 'DESC' = 'DESC',
    search?: string,
    merchantId?: string,
    storeId?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
  ): Promise<PaginatedResponse<Parcel>> {
    // Get all stores assigned to this hub
    const stores = await this.storeRepository.find({
      where: { hub_id: hubId },
      select: ['id'],
    });

    const storeIds = stores.map((store) => store.id);

    if (storeIds.length === 0) {
      return {
        items: [],
        pagination: {
          total: 0,
          page,
          limit,
          totalPages: 0,
          hasNext: false,
          hasPrev: false,
        },
      };
    }

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider')
      .where('parcel.store_id IN (:...storeIds)', { storeIds })
      .andWhere('parcel.status IN (:...statuses)', {
        statuses: [ParcelStatus.IN_HUB, ParcelStatus.RETURNED_TO_HUB],
      });

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    });

    this.applyParcelListSorting(queryBuilder, sortBy, order);
    queryBuilder.skip((page - 1) * limit).take(limit);

    const [items, total] = await queryBuilder.getManyAndCount();

    const totalPages = Math.ceil(total / limit);

    const pagination: PaginationMeta = {
      total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };

    return { items, pagination };
  }

  private async saveParcelReceipt(parcel: Parcel): Promise<void> {
    if (parcel.pickup_request_id) {
      await this.pickupRequestsService.saveLinkedParcelReceipt(parcel);
      return;
    }
    await this.parcelRepository.save(parcel);
  }

  /**
   * Mark a parcel awaiting receipt as IN_HUB.
   */
  async markAsReceived(parcelId: string, hubId: string): Promise<Parcel> {
    try {
      const parcel = await this.parcelRepository.findOne({
        where: { id: parcelId },
        relations: ['store'],
      });

      if (!parcel) {
        throw new NotFoundException('Parcel not found');
      }

      // Verify parcel belongs to a store assigned to this hub
      if (!parcel.store || parcel.store.hub_id !== hubId) {
        throw new ForbiddenException('This parcel does not belong to your hub');
      }

      if (!PARCEL_RECEIPT_STATUSES.includes(parcel.status)) {
        throw new BadRequestException(
          `Cannot mark parcel as received. Current status: ${parcel.status}`,
        );
      }

      parcel.status = ParcelStatus.IN_HUB;
      parcel.current_hub_id = hubId;
      parcel.picked_up_at = parcel.picked_up_at || new Date();
      parcel.received_at = new Date();

      // Set origin hub if not already set (first time receiving)
      if (!parcel.origin_hub_id) {
        parcel.origin_hub_id = hubId;
      }

      await this.saveParcelReceipt(parcel);

      this.logger.log(
        `[PARCEL RECEIVED] Parcel ${parcel.tracking_number} marked as received by hub ${hubId}`,
      );

      // Auto-assign to Carrybee if store is configured for auto-assignment
      if (parcel.store?.auto_assign_to_carrybee) {
        const useQueue = process.env.USE_CARRYBEE_QUEUE === 'true';
        this.logger.log(
          `[AUTO ASSIGN] Auto-assigning parcel ${parcel.tracking_number} to Carrybee from hub ${hubId} (queue=${useQueue})`,
        );

        if (useQueue) {
          try {
            const jobRepo = this.dataSource.getRepository(CarrybeeJob);
            const job = jobRepo.create({
              parcel_id: parcel.id,
              type: 'assign_parcel',
              payload: { hubId },
              status: 'pending',
              available_at: new Date(),
            });
            await jobRepo.save(job);
            this.logger.log(
              `[AUTO ASSIGN ENQUEUED] Parcel ${parcel.tracking_number} job ${job.id}`,
            );
          } catch (enqueueErr: any) {
            this.logger.warn(
              `[AUTO ASSIGN ENQUEUE FAILED] Parcel ${parcel.tracking_number}: ${enqueueErr?.message || enqueueErr}`,
            );
          }
        } else {
          try {
            await this.carrybeeService.assignParcelToCarrybee(
              parcel.id,
              {} as any,
              hubId,
            );
            this.logger.log(
              `[AUTO ASSIGN SUCCESS] Parcel ${parcel.tracking_number} assigned to Carrybee`,
            );
          } catch (assignErr: any) {
            this.logger.warn(
              `[AUTO ASSIGN FAILED] Parcel ${parcel.tracking_number}: ${assignErr?.message || assignErr}`,
            );
          }
        }
      }

      return parcel;
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      this.logger.error(
        `[MARK PARCEL RECEIVED ERROR] ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException(
        'Failed to mark parcel as received',
      );
    }
  }

  /**
   * Bulk mark parcels as received in hub
   * Returns success/failure for each parcel
   */
  async bulkMarkAsReceived(
    parcelIds: string[],
    hubId: string,
    weightUpdates: Array<{
      parcel_id: string;
      product_weight: number;
    }> = [],
  ): Promise<{
    success: number;
    failed: number;
    results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
      assignment_attempted?: boolean;
      carrybee_assigned?: boolean;
      carrybee_consignment_id?: string | null;
      carrybee_delivery_fee?: number | null;
      carrybee_cod_fee?: number | null;
      carrybee_error?: string | null;
      weight_changed?: boolean;
      product_weight?: number;
      weight_charge?: number;
      total_charge?: number;
      receivable_amount?: number;
    }>;
  }> {
    const parcelIdSet = new Set(parcelIds);
    const seenWeightUpdateIds = new Set<string>();
    for (const update of weightUpdates) {
      if (!parcelIdSet.has(update.parcel_id)) {
        throw new BadRequestException(
          `Weight update parcel ${update.parcel_id} is not included in parcel_ids`,
        );
      }
      if (seenWeightUpdateIds.has(update.parcel_id)) {
        throw new BadRequestException(
          `Duplicate weight update for parcel ${update.parcel_id}`,
        );
      }
      seenWeightUpdateIds.add(update.parcel_id);
    }

    const results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
      assignment_attempted?: boolean;
      carrybee_assigned?: boolean;
      carrybee_consignment_id?: string | null;
      carrybee_delivery_fee?: number | null;
      carrybee_cod_fee?: number | null;
      carrybee_error?: string | null;
      weight_changed?: boolean;
      product_weight?: number;
      weight_charge?: number;
      total_charge?: number;
      receivable_amount?: number;
    }> = [];
    let successCount = 0;
    let failedCount = 0;
    const weightUpdateMap = new Map(
      weightUpdates.map((item) => [item.parcel_id, item.product_weight]),
    );

    for (const parcelId of parcelIds) {
      try {
        const parcel = await this.parcelRepository.findOne({
          where: { id: parcelId },
          relations: ['store'],
        });

        if (!parcel) {
          results.push({
            parcel_id: parcelId,
            success: false,
            error: 'Parcel not found',
          });
          failedCount++;
          continue;
        }

        // Verify parcel belongs to a store assigned to this hub
        if (!parcel.store || parcel.store.hub_id !== hubId) {
          results.push({
            parcel_id: parcelId,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: false,
            error: 'Parcel does not belong to your hub',
          });
          failedCount++;
          continue;
        }

        if (!PARCEL_RECEIPT_STATUSES.includes(parcel.status)) {
          results.push({
            parcel_id: parcelId,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: false,
            error: `Invalid status: ${parcel.status}. Must be PENDING, OUT_FOR_PICKUP, or PICKED_UP`,
          });
          failedCount++;
          continue;
        }

        const confirmedWeight = weightUpdateMap.get(parcelId);
        const weightChanged =
          confirmedWeight !== undefined &&
          Math.abs(confirmedWeight - Number(parcel.product_weight || 0)) >
            0.009;

        if (weightChanged) {
          const recalculatedCharges = await this.calculateCharges(
            parcel.store_id || null,
            parcel.delivery_coverage_area_id || null,
            confirmedWeight,
            Number(parcel.cod_amount || 0) > 0,
            Number(parcel.cod_amount || 0),
          );

          parcel.product_weight = confirmedWeight;
          this.applyChargeComponentUpdate(parcel, {
            weightCharge: recalculatedCharges.weight_charge,
          });
        }

        // Mark as received
        parcel.status = ParcelStatus.IN_HUB;
        parcel.current_hub_id = hubId;
        parcel.picked_up_at = parcel.picked_up_at || new Date();
        parcel.received_at = new Date();

        // Set origin hub if not already set (first time receiving)
        if (!parcel.origin_hub_id) {
          parcel.origin_hub_id = hubId;
        }

        await this.saveParcelReceipt(parcel);

        // Attempt auto-assignment to Carrybee if configured
        let assignmentAttempted = false;
        let carrybeeAssigned = false;
        let carrybeeConsignmentId: string | null = null;
        let carrybeeDeliveryFee: number | null = null;
        let carrybeeCodFee: number | null = null;
        let carrybeeError: string | null = null;

        if (parcel.store?.auto_assign_to_carrybee) {
          assignmentAttempted = true;
          const useQueue = process.env.USE_CARRYBEE_QUEUE === 'true';
          this.logger.log(
            `[AUTO ASSIGN] Auto-assigning parcel ${parcel.tracking_number} to Carrybee from hub ${hubId} (queue=${useQueue})`,
          );

          if (useQueue) {
            try {
              const jobRepo = this.dataSource.getRepository(CarrybeeJob);
              const job = jobRepo.create({
                parcel_id: parcel.id,
                type: 'assign_parcel',
                payload: { hubId },
                status: 'pending',
                available_at: new Date(),
              });
              await jobRepo.save(job);
              this.logger.log(
                `[AUTO ASSIGN ENQUEUED] Parcel ${parcel.tracking_number} job ${job.id}`,
              );
            } catch (enqueueErr: any) {
              carrybeeError = enqueueErr?.message || String(enqueueErr);
              this.logger.warn(
                `[AUTO ASSIGN ENQUEUE FAILED] Parcel ${parcel.tracking_number}: ${carrybeeError}`,
              );
            }
          } else {
            try {
              const assignResult =
                await this.carrybeeService.assignParcelToCarrybee(
                  parcel.id,
                  {} as any,
                  hubId,
                );
              carrybeeAssigned = true;
              carrybeeConsignmentId =
                assignResult.carrybee_consignment_id || null;
              carrybeeDeliveryFee = assignResult.delivery_fee
                ? Number(assignResult.delivery_fee)
                : null;
              carrybeeCodFee = assignResult.cod_fee ?? null;
              this.logger.log(
                `[AUTO ASSIGN SUCCESS] Parcel ${parcel.tracking_number} assigned to Carrybee (${carrybeeConsignmentId})`,
              );
            } catch (assignErr: any) {
              carrybeeError = assignErr?.message || String(assignErr);
              this.logger.warn(
                `[AUTO ASSIGN FAILED] Parcel ${parcel.tracking_number}: ${carrybeeError}`,
              );
            }
          }
        }

        results.push({
          parcel_id: parcelId,
          parcel_tx_id: parcel.parcel_tx_id,
          tracking_number: parcel.tracking_number,
          success: true,
          assignment_attempted: assignmentAttempted,
          carrybee_assigned: carrybeeAssigned,
          carrybee_consignment_id: carrybeeConsignmentId,
          carrybee_delivery_fee: carrybeeDeliveryFee,
          carrybee_cod_fee: carrybeeCodFee,
          carrybee_error: carrybeeError,
          weight_changed: weightChanged,
          product_weight: Number(parcel.product_weight || 0),
          weight_charge: Number(parcel.weight_charge || 0),
          total_charge: Number(parcel.total_charge || 0),
          receivable_amount: Number(parcel.receivable_amount || 0),
        });
        successCount++;

        this.logger.log(
          `[PARCEL RECEIVED] Parcel ${parcel.tracking_number} marked as received by hub ${hubId}`,
        );
      } catch (error: any) {
        results.push({
          parcel_id: parcelId,
          success: false,
          error: error.message || 'Failed to mark as received',
        });
        failedCount++;
        this.logger.error(
          `[BULK RECEIVE ERROR] Parcel ${parcelId}: ${error.message}`,
        );
      }
    }

    this.logger.log(
      `[BULK RECEIVE COMPLETED] Hub ${hubId}: ${successCount} success, ${failedCount} failed`,
    );

    return {
      success: successCount,
      failed: failedCount,
      results,
    };
  }

  /**
   * Transfer all assigned parcels from one or more source riders to a target rider
   * - `dto.source_rider_ids`: array of rider UUIDs to transfer FROM
   * - `dto.target_rider_id`: rider UUID to transfer TO
   * - `dto.statuses` (optional): array of parcel statuses to include; defaults to activeParcelStatuses
   */
  async bulkTransferFromRiders(
    dto: {
      target_rider_id: string;
      source_rider_ids: string[];
      statuses?: string[];
      notes?: string;
    },
    hubId?: string,
    bypassHubCheck: boolean = false,
  ): Promise<{
    total: number;
    transferred: number;
    failed: number;
    results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
    }>;
  }> {
    const { target_rider_id, source_rider_ids, statuses } = dto;

    // Validate target rider
    const targetRider = await this.riderRepository.findOne({
      where: { id: target_rider_id },
      relations: ['hub', 'user'],
    });
    if (!targetRider) {
      throw new NotFoundException('Target rider not found');
    }
    if (!targetRider.is_active) {
      throw new BadRequestException('Target rider is not active');
    }
    if (!bypassHubCheck && targetRider.hub_id !== hubId) {
      throw new BadRequestException('Target rider must belong to your hub');
    }

    // Validate source riders
    const sourceRiders = await this.riderRepository.find({
      where: { id: In(source_rider_ids) },
      relations: ['hub', 'user'],
    });
    const foundIds = sourceRiders.map((r) => r.id);
    const missing = source_rider_ids.filter((id) => !foundIds.includes(id));
    if (missing.length > 0) {
      throw new NotFoundException(
        `Source rider(s) not found: ${missing.join(',')}`,
      );
    }
    if (!bypassHubCheck) {
      const wrongHub = sourceRiders.find((r) => r.hub_id !== hubId);
      if (wrongHub) {
        throw new BadRequestException(
          'One or more source riders do not belong to your hub',
        );
      }
    }

    // Rider-to-rider reassignment is valid only before a rider action.
    if (
      statuses?.length &&
      statuses.some((status) => status !== ParcelStatus.ASSIGNED_TO_RIDER)
    ) {
      throw new BadRequestException(
        'Only ASSIGNED_TO_RIDER parcels can be transferred between riders',
      );
    }
    const statusesToUse: any[] = [ParcelStatus.ASSIGNED_TO_RIDER];

    // Find parcels assigned to source riders with matching statuses
    const parcels = await this.parcelRepository.find({
      where: {
        assigned_rider_id: In(source_rider_ids),
        status: In(statusesToUse as any),
      },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
      order: { assigned_at: 'DESC' },
    });

    if (!parcels || parcels.length === 0) {
      return { total: 0, transferred: 0, failed: 0, results: [] };
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    const results: Array<any> = [];
    let transferred = 0;
    let failed = 0;

    const notifications: Parcel[] = [];
    try {
      const locked = new Map<string, Parcel>();
      for (const id of [...new Set(parcels.map(({ id }) => id))].sort()) {
        const parcel = await queryRunner.manager.findOne(Parcel, {
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        if (parcel) locked.set(id, parcel);
      }
      for (const candidate of parcels) {
        const parcel = locked.get(candidate.id);
        if (!parcel || parcel.status !== ParcelStatus.ASSIGNED_TO_RIDER ||
            !parcel.assigned_rider_id || !source_rider_ids.includes(parcel.assigned_rider_id) ||
            parcel.assigned_rider_id === targetRider.id) {
          results.push({
            parcel_id: candidate.id,
            parcel_tx_id: candidate.parcel_tx_id,
            tracking_number: candidate.tracking_number,
            success: false,
            error: 'Parcel is no longer eligible for rider transfer',
          });
          failed++;
          continue;
        }
        try {
          // Ensure parcel is in hub (for hub managers)
          if (!bypassHubCheck && parcel.current_hub_id !== hubId) {
            results.push({
              parcel_id: parcel.id,
              parcel_tx_id: parcel.parcel_tx_id,
              tracking_number: parcel.tracking_number,
              success: false,
              error: 'Parcel is not in your hub',
            });
            failed++;
            continue;
          }

          // Save the entity so the immutable tracking subscriber can preserve
          // both the previous and target rider in the parcel lifecycle.
          parcel.assigned_rider_id = targetRider.id;
          parcel.assignedRider = targetRider;
          parcel.assigned_at = new Date();
          await queryRunner.manager.save(Parcel, parcel);

          const updatedParcel = await queryRunner.manager.findOne(Parcel, {
            where: { id: parcel.id },
            relations: [
              'merchant',
              'merchant.user',
              'customer',
              'store',
              'store.hub',
              'store.merchant',
              'store.merchant.user',
              'assignedRider',
              'assignedRider.user',
              'assignedRider.hub',
              'delivery_coverage_area',
              'currentHub',
              'originHub',
              'destinationHub',
              'thirdPartyProvider',
            ],
          });

          if (updatedParcel?.assigned_rider_id !== targetRider.id) {
            throw new InternalServerErrorException(
              'Parcel rider assignment was not persisted',
            );
          }

          results.push({
            parcel_id: parcel.id,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: true,
          });
          transferred++;

          this.logger.log(
            `[BULK TRANSFER] Parcel: ${parcel.tracking_number}, From Riders: ${source_rider_ids.join(',')}, To: ${targetRider.user?.full_name || targetRider.id}`,
          );

          notifications.push(updatedParcel || parcel);
        } catch (err: any) {
          results.push({
            parcel_id: parcel.id,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: false,
            error: err.message || 'Unknown error',
          });
          failed++;
        }
      }

      await queryRunner.commitTransaction();
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }

    for (const parcel of notifications) {
      await this.sendAssignForRiderSms(parcel, targetRider);
    }

    return { total: parcels.length, transferred, failed, results };
  }

  async update(
    id: string,
    updateParcelDto: UpdateParcelDto,
    actor: {
      role: UserRole;
      merchantId?: string | null;
      hubId?: string | null;
    },
  ): Promise<Parcel> {
    try {
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(id))
        throw new BadRequestException('Invalid parcel ID format');
      const parcel = await this.parcelRepository.findOne({ where: { id } });
      if (!parcel)
        throw new NotFoundException(`Parcel with ID ${id} not found`);

      const merchantEditableStatuses = [ParcelStatus.PENDING];

      const completedParcelStatuses = [
        ParcelStatus.DELIVERED,
        ParcelStatus.EXCHANGE,
        ParcelStatus.PAID_RETURN,
        ParcelStatus.PARTIAL_DELIVERY,
      ];

      const hubManagerAllowedUpdateFields = [
        'customer_name',
        'customer_phone',
        'customer_address',
      ];

      if (actor.role === UserRole.MERCHANT) {
        if (!actor.merchantId || parcel.merchant_id !== actor.merchantId) {
          throw new ForbiddenException(
            'You do not have permission to update this parcel',
          );
        }

        if (!merchantEditableStatuses.includes(parcel.status)) {
          throw new BadRequestException(
            `Merchant can edit only pending parcels. Current status: ${parcel.status}`,
          );
        }
      } else if (actor.role === UserRole.HUB_MANAGER) {
        if (!actor.hubId) {
          throw new ForbiddenException('Hub ID is required');
        }

        const parcelWithStore = await this.parcelRepository.findOne({
          where: { id },
          relations: ['store'],
        });

        if (!parcelWithStore) {
          throw new NotFoundException(`Parcel with ID ${id} not found`);
        }

        const isPhysicallyAtHub =
          parcelWithStore.current_hub_id === actor.hubId;
        const belongsToHubStore =
          parcelWithStore.current_hub_id === null &&
          parcelWithStore.store?.hub_id === actor.hubId;

        if (!isPhysicallyAtHub && !belongsToHubStore) {
          throw new ForbiddenException(
            'This parcel does not belong to your hub',
          );
        }

        if (completedParcelStatuses.includes(parcelWithStore.status)) {
          throw new BadRequestException(
            `Hub manager cannot edit a completed parcel. Current status: ${parcelWithStore.status}`,
          );
        }

        const providedFields = Object.keys(updateParcelDto).filter(
          (key) => (updateParcelDto as any)[key] !== undefined,
        );

        if (providedFields.length === 0) {
          throw new BadRequestException('No fields provided for update');
        }

        const invalidFields = providedFields.filter(
          (field) => !hubManagerAllowedUpdateFields.includes(field),
        );

        if (invalidFields.length > 0) {
          throw new BadRequestException(
            `Hub manager cannot update these parcel fields: ${invalidFields.join(', ')}`,
          );
        }

      } else if (actor.role === UserRole.ADMIN) {
        if (completedParcelStatuses.includes(parcel.status)) {
          throw new BadRequestException(
            `Admin cannot edit a completed parcel. Current status: ${parcel.status}`,
          );
        }
      } else {
        throw new ForbiddenException(
          'You do not have permission to update this parcel',
        );
      }

      if (
        updateParcelDto.customer_address?.trim() &&
        updateParcelDto.customer_address.trim() !== parcel.customer_address &&
        !updateParcelDto.delivery_coverage_area_id
      ) {
        const prediction = await this.coverageAreasService.suggestArea({
          address: updateParcelDto.customer_address.trim(),
        });
        if (!prediction?.coverage_area_uuid) {
          throw new BadRequestException(
            'Could not determine city, zone and area from this address. Add more location detail.',
          );
        }
        updateParcelDto.delivery_coverage_area_id =
          prediction.coverage_area_uuid;
        updateParcelDto.delivery_area = [
          prediction.city,
          prediction.zone,
          prediction.area,
        ]
          .filter(Boolean)
          .join(' > ');
      }

      if (updateParcelDto.customer_phone) {
        const phoneRegex = /^01[0-9]{9}$/;
        if (!phoneRegex.test(updateParcelDto.customer_phone))
          throw new BadRequestException(
            'Invalid customer phone number. Must be in format: 01XXXXXXXXX',
          );
      }

      if (
        updateParcelDto.product_weight !== undefined &&
        updateParcelDto.product_weight < 0
      )
        throw new BadRequestException('Product weight cannot be negative.');
      if (updateParcelDto.store_id) {
        const targetMerchantId = actor.merchantId || parcel.merchant_id;
        // merchantId is the merchant entity ID, use it directly for store lookup
        const store = await this.storeRepository.findOne({
          where: {
            id: updateParcelDto.store_id,
            merchant_id: targetMerchantId,
          },
        });
        if (!store)
          throw new NotFoundException(
            'Store not found or does not belong to this merchant.',
          );

        if (
          actor.role === UserRole.HUB_MANAGER &&
          actor.hubId &&
          store.hub_id !== actor.hubId
        ) {
          throw new ForbiddenException('Store does not belong to your hub');
        }
      }
      if (updateParcelDto.delivery_coverage_area_id) {
        const deliveryArea = await this.coverageAreaRepository.findOne({
          where: { id: updateParcelDto.delivery_coverage_area_id },
        });
        if (!deliveryArea)
          throw new NotFoundException(
            'Delivery coverage area not found. Please select a valid delivery area.',
          );
      }
      // Capture previous product price before applying updates so we can detect changes
      const prevProductPrice = Number(parcel.product_price || 0);
      const previousCodAmount = Number(parcel.cod_amount || 0);
      Object.assign(parcel, updateParcelDto);

      parcel.tracking_context = {
        actor_type:
          actor.role === UserRole.HUB_MANAGER
            ? ParcelTrackingActorType.HUB
            : actor.role === UserRole.ADMIN
              ? ParcelTrackingActorType.ADMIN
              : ParcelTrackingActorType.MERCHANT,
        actor_id: actor.hubId || actor.merchantId || null,
        source: 'PARCEL_UPDATE',
      };

      // Auto-set is_cod and cod_amount based on product_price if it's being updated
      if (updateParcelDto.product_price !== undefined) {
        const newPrice = Number(updateParcelDto.product_price || 0);

        // If the new price differs from the previous product_price, mark price change
        if (Math.abs(newPrice - prevProductPrice) > 0.009) {
          // Record original price if this is the first time price is changed
          if (!parcel.original_product_price) {
            parcel.original_product_price = prevProductPrice || null;
          }
          parcel.is_price_changed = true;
          parcel.price_changed_at = new Date();
        }

        parcel.product_price = newPrice;
        parcel.cod_amount = newPrice;
        parcel.is_cod = newPrice > 0;

        // Collect amount is the only input that may change the COD charge.
        // Keep the entry-time delivery/weight charges and discount fixed.
        // Preserve the effective COD percentage captured at parcel entry. If
        // this parcel changes from non-COD to COD, there is no stored rate to
        // infer, so resolve it from the merchant's pricing configuration once.
        let newCodCharge: number;
        if (previousCodAmount > 0) {
          newCodCharge =
            Math.round(
              ((Number(parcel.cod_charge) || 0) / previousCodAmount) *
                newPrice *
                100,
            ) / 100;
        } else {
          const recalculatedCharges = await this.calculateCharges(
            parcel.store_id || null,
            parcel.delivery_coverage_area_id || null,
            Number(parcel.product_weight) || 0,
            parcel.is_cod,
            newPrice,
          );
          newCodCharge = recalculatedCharges.cod_charge;
        }
        this.applyChargeComponentUpdate(parcel, {
          codCharge: newCodCharge,
        });
      }

      if (updateParcelDto.delivery_coverage_area_id !== undefined) {
        const recalculatedCharges = await this.calculateCharges(
          parcel.store_id || null,
          parcel.delivery_coverage_area_id || null,
          Number(parcel.product_weight) || 0,
          Number(parcel.cod_amount) > 0,
          Number(parcel.cod_amount) || 0,
        );
        parcel.delivery_charge = recalculatedCharges.delivery_charge;
        parcel.weight_charge = recalculatedCharges.weight_charge;
        parcel.cod_charge = recalculatedCharges.cod_charge;
        parcel.total_charge = recalculatedCharges.total_charge;
        parcel.receivable_amount = recalculatedCharges.receivable_amount;
      } else if (updateParcelDto.product_weight !== undefined) {
        const recalculatedCharges = await this.calculateCharges(
          parcel.store_id || null,
          parcel.delivery_coverage_area_id || null,
          Number(parcel.product_weight) || 0,
          Number(parcel.cod_amount) > 0,
          Number(parcel.cod_amount) || 0,
        );
        this.applyChargeComponentUpdate(parcel, {
          weightCharge: recalculatedCharges.weight_charge,
        });
      }

      let updatedParcel;
      try {
        updatedParcel = await this.parcelRepository.save(parcel);
      } catch (error: any) {
        this.logger.error(
          `[PARCEL UPDATE ERROR] ${error.message}`,
          error.stack,
        );
        if (error.code === '23503')
          throw new BadRequestException(
            'Invalid reference data. Please check store ID and delivery area.',
          );
        throw new InternalServerErrorException(
          'Failed to update parcel. Please try again or contact support.',
        );
      }
      this.logger.log(
        `[PARCEL UPDATED] ID: ${id}, Role: ${actor.role}, Merchant: ${parcel.merchant_id}`,
      );
      return updatedParcel;
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException ||
        error instanceof InternalServerErrorException
      )
        throw error;
      this.logger.error(`[UPDATE PARCEL ERROR] ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        'An unexpected error occurred while updating the parcel. Please try again.',
      );
    }
  }

  async remove(
    id: string,
    actor: { role: UserRole; merchantId?: string | null; hubId?: string | null },
  ): Promise<{ message: string }> {
    try {
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(id))
        throw new BadRequestException('Invalid parcel ID format');
      const parcel = await this.parcelRepository.findOne({ where: { id } });
      if (!parcel)
        throw new NotFoundException(`Parcel with ID ${id} not found`);
      if (actor.role === UserRole.MERCHANT && parcel.merchant_id !== actor.merchantId)
        throw new ForbiddenException(
          'You do not have permission to delete this parcel',
        );
      if (actor.role === UserRole.HUB_MANAGER) {
        const store = parcel.store_id
          ? await this.storeRepository.findOne({ where: { id: parcel.store_id } })
          : null;
        if (!actor.hubId || (parcel.current_hub_id !== actor.hubId &&
          !(parcel.current_hub_id === null && store?.hub_id === actor.hubId))) {
          throw new ForbiddenException('This parcel does not belong to your hub');
        }
      }
      if (actor.role === UserRole.MERCHANT && parcel.status !== ParcelStatus.PENDING)
        throw new BadRequestException(
          `Merchant can delete only pending parcels. Current status: ${parcel.status}`,
        );
      if (![UserRole.MERCHANT, UserRole.HUB_MANAGER, UserRole.ADMIN].includes(actor.role))
        throw new ForbiddenException('You do not have permission to delete this parcel');
      if (
        parcel.status === ParcelStatus.DELIVERED ||
        parcel.status === ParcelStatus.EXCHANGE ||
        parcel.status === ParcelStatus.PAID_RETURN ||
        parcel.status === ParcelStatus.PARTIAL_DELIVERY
      )
        throw new BadRequestException(
          `Cannot delete parcel with status: ${parcel.status}. Please contact support.`,
        );
      try {
        await this.parcelRepository.remove(parcel);
      } catch (error: any) {
        this.logger.error(
          `[PARCEL DELETE ERROR] ${error.message}`,
          error.stack,
        );
        throw new InternalServerErrorException(
          'Failed to delete parcel. Please try again or contact support.',
        );
      }
      this.logger.log(
        `[PARCEL DELETED] ID: ${id}, Tracking: ${parcel.tracking_number}, Role: ${actor.role}`,
      );
      return {
        message: `Parcel ${parcel.tracking_number} has been successfully deleted`,
      };
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException ||
        error instanceof InternalServerErrorException
      )
        throw error;
      this.logger.error(`[DELETE PARCEL ERROR] ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        'An unexpected error occurred while deleting the parcel. Please try again.',
      );
    }
  }

  /**
   * Get parcels ready for rider assignment (status: IN_HUB)
   */
  async getParcelsForAssignment(
    hubId?: string,
    page: number = 1,
    limit: number = 20,
    search?: string,
    sortBy: string = 'created_at',
    order: 'ASC' | 'DESC' = 'DESC',
    merchantId?: string,
    storeId?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
    scan?: string,
  ) {
    const skip = (page - 1) * limit;

    // Get parcels that are IN_HUB status and not assigned to any rider.
    // current_hub_id is the source of truth for physical location.
    // Fallback to pickup/store hub only when current_hub_id is NULL (legacy rows).
    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.pickupRequest', 'pickupRequest')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .where('parcel.status = :status', { status: ParcelStatus.IN_HUB })
      .andWhere('parcel.assigned_rider_id IS NULL');
    // If hubId is provided, restrict to parcels located at that hub. Otherwise return system-wide parcels.
    if (hubId) {
      queryBuilder.andWhere(
        '((parcel.current_hub_id IS NOT NULL AND parcel.current_hub_id = :hubId) OR (parcel.current_hub_id IS NULL AND (pickupRequest.hub_id = :hubId OR store.hub_id = :hubId)))',
        { hubId },
      );
    }

    if (scan?.trim()) {
      queryBuilder.andWhere(
        '(parcel.id::text = LOWER(:scan) OR UPPER(parcel.tracking_number) = UPPER(:scan) OR UPPER(parcel.parcel_tx_id) = UPPER(:scan))',
        { scan: scan.trim() },
      );
    }
    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    });

    this.applyParcelListSorting(queryBuilder, sortBy, order);
    queryBuilder.skip(skip).take(limit);

    const [parcels, total] = await queryBuilder.getManyAndCount();

    return { parcels, total };
  }

  /**
   * Assign parcel to rider (Hub Manager only)
   */
  async assignToRider(
    parcelId: string,
    assignDto: AssignParcelToRiderDto,
    hubId?: string,
    bypassHubCheck: boolean = false,
  ) {
    // Find parcel - load all required fields to avoid null constraint issues
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found');
    }

    // Verify parcel has merchant_id (required field)
    if (!parcel.merchant_id) {
      throw new BadRequestException('Parcel has invalid merchant data');
    }

    // Verify parcel is in the hub manager's hub (check current_hub_id)
    if (!bypassHubCheck) {
      if (!parcel.current_hub_id || parcel.current_hub_id !== hubId) {
        throw new ForbiddenException(
          'You can only assign parcels from your hub',
        );
      }
    }

    // Verify parcel status is IN_HUB or DELIVERY_RESCHEDULED
    const assignableStatuses = [
      ParcelStatus.IN_HUB,
      ParcelStatus.DELIVERY_RESCHEDULED,
    ];
    if (!assignableStatuses.includes(parcel.status)) {
      throw new BadRequestException(
        `Parcel must be in IN_HUB or DELIVERY_RESCHEDULED status. Current status: ${parcel.status}`,
      );
    }

    // Verify parcel is not already assigned
    if (parcel.assigned_rider_id) {
      throw new ConflictException('Parcel is already assigned to a rider');
    }

    // Find rider
    const rider = await this.riderRepository.findOne({
      where: { id: assignDto.rider_id },
      relations: ['hub', 'user'],
    });

    if (!rider) {
      throw new NotFoundException('Rider not found');
    }

    // Verify rider is active
    if (!rider.is_active) {
      throw new BadRequestException('Rider is not active');
    }

    // Verify rider belongs to the same hub (skip for admin/bypass)
    if (!bypassHubCheck && rider.hub_id !== hubId) {
      throw new BadRequestException('Rider must belong to your hub');
    }
    if (parcel.is_return_parcel &&
        (!parcel.current_hub_id || parcel.current_hub_id !== rider.hub_id)) {
      throw new BadRequestException('Select a rider from the return parcel’s current hub');
    }

    // Assign parcel to rider. Reschedule attempts are counted by hub confirmation,
    // never by assignment or reassignment.
    const updateData: any = {
      assigned_rider_id: rider.id,
      assigned_at: new Date(),
      status: ParcelStatus.ASSIGNED_TO_RIDER,
    };

    Object.assign(parcel, updateData);
    await this.parcelRepository.save(parcel);

    // Reload parcel with updated data
    const updatedParcel = await this.parcelRepository.findOne({
      where: { id: parcelId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!updatedParcel) {
      throw new NotFoundException('Parcel not found after update');
    }

    this.logger.log(
      `[PARCEL ASSIGNED] Parcel: ${updatedParcel.tracking_number}, Rider: ${rider.user.full_name}, Hub: ${hubId || 'system'}`,
    );

    await this.sendAssignForRiderSms(updatedParcel, rider);

    return updatedParcel;
  }

  /**
   * Assign parcels to rider (Hub Manager only)
   * Supports both single parcel and bulk assignment
   *
   * Usage:
   * - Single: { rider_id: "...", parcel_id: "..." }
   * - Bulk:   { rider_id: "...", parcel_ids: ["...", "..."] }
   */
  async bulkAssignToRider(
    bulkAssignDto: BulkAssignParcelsToRiderDto,
    hubId?: string,
    bypassHubCheck: boolean = false,
  ): Promise<{
    success: number;
    failed: number;
    results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
    }>;
  }> {
    const { rider_id, parcel_id, parcel_ids: parcelIdsArray } = bulkAssignDto;

    // Normalize: support both single parcel_id and parcel_ids array
    let parcel_ids: string[];
    if (parcelIdsArray && parcelIdsArray.length > 0) {
      parcel_ids = parcelIdsArray;
    } else if (parcel_id) {
      parcel_ids = [parcel_id];
    } else {
      throw new BadRequestException(
        'Either parcel_id or parcel_ids must be provided',
      );
    }

    // Verify rider exists and is active
    const rider = await this.riderRepository.findOne({
      where: { id: rider_id },
      relations: ['hub', 'user'],
    });

    if (!rider) {
      throw new NotFoundException('Rider not found');
    }

    if (!rider.is_active) {
      throw new BadRequestException('Rider is not active');
    }

    // Verify rider belongs to the same hub (skip for admin/bypass)
    if (!bypassHubCheck && rider.hub_id !== hubId) {
      throw new BadRequestException('Rider must belong to your hub');
    }

    const results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
    }> = [];

    let successCount = 0;
    let failedCount = 0;

    // Process each parcel
    for (const parcelId of parcel_ids) {
      try {
        // Find parcel
        const parcel = await this.parcelRepository.findOne({
          where: { id: parcelId },
          relations: ['merchant', 'customer', 'store'],
        });

        if (!parcel) {
          results.push({
            parcel_id: parcelId,
            success: false,
            error: 'Parcel not found',
          });
          failedCount++;
          continue;
        }

        // Verify parcel has merchant_id (required field)
        if (!parcel.merchant_id) {
          results.push({
            parcel_id: parcelId,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: false,
            error: 'Parcel has invalid merchant data',
          });
          failedCount++;
          continue;
        }

        // Verify parcel is in the hub manager's hub (check current_hub_id)
        if (
          !bypassHubCheck &&
          (!parcel.current_hub_id || parcel.current_hub_id !== hubId)
        ) {
          results.push({
            parcel_id: parcelId,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: false,
            error: 'Parcel is not in your hub',
          });
          failedCount++;
          continue;
        }

        // Verify parcel status is IN_HUB or DELIVERY_RESCHEDULED
        if (parcel.is_return_parcel &&
            (!parcel.current_hub_id || parcel.current_hub_id !== rider.hub_id)) {
          results.push({
            parcel_id: parcelId,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: false,
            error: 'Select a rider from the return parcel’s current hub',
          });
          failedCount++;
          continue;
        }
        const assignableStatuses = [
          ParcelStatus.IN_HUB,
          ParcelStatus.DELIVERY_RESCHEDULED,
        ];
        if (!assignableStatuses.includes(parcel.status)) {
          results.push({
            parcel_id: parcelId,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: false,
            error: `Parcel must be in IN_HUB or DELIVERY_RESCHEDULED status. Current status: ${parcel.status}`,
          });
          failedCount++;
          continue;
        }

        // Verify parcel is not already assigned
        if (parcel.assigned_rider_id) {
          results.push({
            parcel_id: parcelId,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: false,
            error: 'Parcel is already assigned to a rider',
          });
          failedCount++;
          continue;
        }

        // Assign parcel to rider. Reassigning never increments reschedule_count.
        const updateData: any = {
          assigned_rider_id: rider.id,
          assigned_at: new Date(),
          status: ParcelStatus.ASSIGNED_TO_RIDER,
        };

        Object.assign(parcel, updateData);
        await this.parcelRepository.save(parcel);

        results.push({
          parcel_id: parcelId,
          parcel_tx_id: parcel.parcel_tx_id,
          tracking_number: parcel.tracking_number,
          success: true,
        });
        successCount++;

        this.logger.log(
          `[BULK ASSIGN] Parcel: ${parcel.tracking_number}, Rider: ${rider.user.full_name}`,
        );

        await this.sendAssignForRiderSms(parcel, rider);
      } catch (error: any) {
        results.push({
          parcel_id: parcelId,
          success: false,
          error: error.message || 'Unknown error',
        });
        failedCount++;
      }
    }

    this.logger.log(
      `[BULK ASSIGN COMPLETE] Rider: ${rider.user.full_name}, Success: ${successCount}, Failed: ${failedCount}, Hub: ${hubId || 'system'}`,
    );

    return {
      success: successCount,
      failed: failedCount,
      results,
    };
  }

  /**
   * Get rider's assigned parcels (for rider app)
   *
   * Rider App Sections:
   * - DELIVERY: pending (ASSIGNED_TO_RIDER, OUT_FOR_DELIVERY), completed (DELIVERED)
   * - RETURN: pending (FAILED_DELIVERY), completed (RETURNED_TO_HUB)
   *
   * @param riderId - Rider ID
   * @param status - Specific parcel status filter (overrides filter)
   * @param filter - Section filter: delivery_pending, delivery_completed, return_pending, return_completed, all
   */
  async getRiderParcels(
    riderId: string,
    status?: ParcelStatus,
    filter?: string,
  ) {
    const where: any = { assigned_rider_id: riderId };
    const completedDeliveryStatuses = [
      ParcelStatus.DELIVERED,
      ParcelStatus.PARTIAL_DELIVERY,
      ParcelStatus.EXCHANGE,
      ParcelStatus.PAID_RETURN,
    ];

    // If specific status is provided, use it (takes priority)
    if (status) {
      where.status = status;
      // Keep completed-delivery views clean after COD settlement
      if (completedDeliveryStatuses.includes(status)) {
        where.cod_cleared_at = IsNull();
      }
    } else if (filter) {
      switch (filter) {
        case 'pickup_pending':
          // Pickup section - Pending (assigned, needs to pick from hub)
          where.status = ParcelStatus.ASSIGNED_TO_RIDER;
          break;
        case 'delivery_pending':
          // Delivery section - Pending (rider has parcel, actively delivering)
          where.status = ParcelStatus.OUT_FOR_DELIVERY;
          break;
        case 'delivery_completed':
          // Delivery section - Completed
          where.status = ParcelStatus.DELIVERED;
          // Hide parcels after hub has collected COD from rider
          where.cod_cleared_at = IsNull();
          break;
        case 'return_pending':
          // Return section - Pending (failed, needs to return to hub)
          where.status = ParcelStatus.FAILED_DELIVERY;
          break;
        case 'return_completed':
          // Return section - Completed (returned to hub)
          where.status = ParcelStatus.RETURNED_TO_HUB;
          break;
        case 'all':
          // All parcels - no status filter
          break;
        default:
          // Default: show active parcels (pickup + delivery pending)
          where.status = In([
            ParcelStatus.ASSIGNED_TO_RIDER,
            ParcelStatus.OUT_FOR_DELIVERY,
          ]);
      }
    } else {
      // Default: show active parcels (pickup + delivery pending)
      where.status = In([
        ParcelStatus.ASSIGNED_TO_RIDER,
        ParcelStatus.OUT_FOR_DELIVERY,
      ]);
    }

    const parcels = await this.parcelRepository.find({
      where,
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
      order: { assigned_at: 'DESC' },
    });

    return parcels;
  }

  /**
   * Get rider's deliveries - organized by tab
   * Pending: ASSIGNED_TO_RIDER (assigned by hub, ready to deliver)
   * Completed: DELIVERED, PARTIAL_DELIVERY, EXCHANGE, PAID_RETURN
   */
  async getRiderDeliveries(riderId: string, tab: 'pending' | 'completed') {
    const { start: todayStart, end: todayEnd } = getDhakaTodayRange();
    const where: any = {};

    if (tab === 'pending') {
      // Unattempted assignments stay with their rider across calendar days.
      where.assigned_rider_id = riderId;
      where.status = In([ParcelStatus.ASSIGNED_TO_RIDER, ParcelStatus.OUT_FOR_DELIVERY]);
      where.is_return_parcel = false;
    } else {
      // Every rider action completed today appears here immediately and leaves
      // once the hub has collected its cash.
      where.cod_cleared_at = IsNull();
      where.rider_action_rider_id = riderId;
      where.rider_action_at = Between(todayStart, todayEnd);
      where.rider_action_status = In([
        ParcelStatus.DELIVERED,
        ParcelStatus.PARTIAL_DELIVERY,
        ParcelStatus.EXCHANGE,
        ParcelStatus.PAID_RETURN,
        ParcelStatus.RETURNED,
        ParcelStatus.RETURN_TO_MERCHANT,
        ParcelStatus.DELIVERY_RESCHEDULED,
      ]);
    }

    return this.parcelRepository.find({
      where,
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
      order: { updated_at: 'DESC' },
    });
  }

  /**
   * Get rider's returns - organized by tab
   * Pending: RETURNED, DELIVERY_RESCHEDULED (need to return to hub or reattempt)
   * Completed: RETURNED_TO_HUB, RETURN_TO_MERCHANT
   */
  async getRiderReturns(riderId: string, tab: 'pending' | 'completed') {
    const { start: todayStart, end: todayEnd } = getDhakaTodayRange();
    const where: any = {};

    if (tab === 'pending') {
      // Return journeys stay pending until the assigned rider hands them over.
      where.assigned_rider_id = riderId;
      where.status = ParcelStatus.ASSIGNED_TO_RIDER;
      where.is_return_parcel = true;
    } else {
      where.cod_cleared_at = IsNull();
      where.rider_action_rider_id = riderId;
      where.rider_action_at = Between(todayStart, todayEnd);
      where.rider_action_status = In([
        ParcelStatus.RETURNED,
        ParcelStatus.PAID_RETURN,
        ParcelStatus.RETURNED_TO_HUB,
        ParcelStatus.RETURN_TO_MERCHANT,
      ]);
    }

    return this.parcelRepository.find({
      where,
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
      order: { updated_at: 'DESC' },
    });
  }

  /**
   * Rider return work grouped by merchant for the Return task cards.
   */
  async getRiderReturnTasks(
    riderId: string,
    tab: 'pending' | 'completed' = 'pending',
  ) {
    const parcels = await this.findRiderReturnTaskParcels(riderId, tab);
    const merchantStores = await this.getMerchantStoresMap(parcels);
    return this.groupRiderReturnTasks(parcels, merchantStores);
  }

  /**
   * One merchant return task with the original customer parcel information.
   */
  async getRiderReturnTaskDetail(
    merchantId: string,
    riderId: string,
    tab: 'pending' | 'completed' | 'all' = 'pending',
  ) {
    const tabs: Array<'pending' | 'completed'> =
      tab === 'all' ? ['pending', 'completed'] : [tab];
    const parcelGroups = await Promise.all(
      tabs.map((selectedTab) =>
        this.findRiderReturnTaskParcels(riderId, selectedTab, merchantId),
      ),
    );
    const parcels = parcelGroups.flat();

    if (parcels.length === 0) {
      throw new NotFoundException(
        'Return task not found or not assigned to you',
      );
    }

    const merchantStores = await this.getMerchantStoresMap(parcels);
    return this.groupRiderReturnTasks(parcels, merchantStores)[0];
  }

  /**
   * Complete every pending return parcel assigned to this rider for a merchant.
   */
  async completeRiderReturnTask(merchantId: string, riderId: string) {
    return this.completeRiderReturns(riderId, { merchantId });
  }

  async completeRiderReturnParcel(parcelId: string, riderId: string) {
    return this.completeRiderReturns(riderId, { parcelId });
  }

  private async completeRiderReturns(
    riderId: string,
    selection: { merchantId: string } | { parcelId: string },
  ) {
    return this.dataSource.transaction(async (manager) => {
      const query = manager
        .getRepository(Parcel)
        .createQueryBuilder('parcel')
        .setLock('pessimistic_write')
        .where('parcel.assigned_rider_id = :riderId', { riderId })
        .andWhere('parcel.is_return_parcel = true')
        .andWhere('parcel.status = :status', {
          status: ParcelStatus.ASSIGNED_TO_RIDER,
        });

      if ('parcelId' in selection) {
        query.andWhere('parcel.id = :parcelId', selection)
          .andWhere('parcel.original_parcel_id IS NOT NULL');
      } else {
        query.andWhere('parcel.merchant_id = :merchantId', selection);
      }
      const parcels = await query.getMany();

      if (parcels.length === 0) {
        throw new NotFoundException(
          'No pending return parcels found for this merchant',
        );
      }

      const completedAt = new Date();
      for (const parcel of parcels) {
        parcel.status = ParcelStatus.RETURN_TO_MERCHANT;
        parcel.rider_action_status = ParcelStatus.RETURN_TO_MERCHANT;
        parcel.rider_action_rider_id = riderId;
        parcel.rider_action_at = completedAt;
        parcel.completed_at = completedAt;
        parcel.delivered_at = completedAt;
        parcel.tracking_context = {
          actor_type: ParcelTrackingActorType.RIDER,
          actor_id: riderId,
          source: 'RIDER_RETURN_TASK',
          event_type: ParcelTrackingEventType.RETURN_TO_MERCHANT,
          title: 'Returned to merchant',
          description: 'The rider handed the return parcel to the merchant.',
        };
      }

      await manager.save(Parcel, parcels);

      return {
        merchant_id: parcels[0].merchant_id,
        completed_at: completedAt,
        parcel_count: parcels.length,
        parcels: parcels.map((parcel) => ({
          id: parcel.id,
          parcel_id: parcel.parcel_tx_id || parcel.tracking_number,
          status: parcel.status,
        })),
      };
    });
  }

  private async findRiderReturnTaskParcels(
    riderId: string,
    tab: 'pending' | 'completed',
    merchantId?: string,
  ): Promise<Parcel[]> {
    const { start: todayStart, end: todayEnd } = getDhakaTodayRange();
    const where: FindOptionsWhere<Parcel> = {
      assigned_rider_id: riderId,
      is_return_parcel: true,
    };

    if (merchantId) {
      where.merchant_id = merchantId;
    }

    if (tab === 'pending') {
      where.status = ParcelStatus.ASSIGNED_TO_RIDER;
      where.assigned_at = Between(todayStart, todayEnd);
    } else {
      where.rider_action_rider_id = riderId;
      where.rider_action_at = Between(todayStart, todayEnd);
      where.rider_action_status = ParcelStatus.RETURN_TO_MERCHANT;
    }

    return this.parcelRepository.find({
      where,
      relations: [
        'merchant',
        'merchant.user',
        'merchant.merchant_profile',
        'store',
        'store.merchant',
        'store.merchant.user',
        'originalParcel',
      ],
      order: { assigned_at: 'DESC', updated_at: 'DESC' },
    });
  }

  private groupRiderReturnTasks(
    parcels: Parcel[],
    merchantStoresMap: Map<string, MerchantStoreWithCoverage[]>,
  ) {
    const grouped = new Map<string, Parcel[]>();

    for (const parcel of parcels) {
      const merchantId = parcel.merchant?.id || parcel.merchant_id;
      const merchantParcels = grouped.get(merchantId) || [];
      merchantParcels.push(parcel);
      grouped.set(merchantId, merchantParcels);
    }

    return Array.from(grouped.entries()).map(([merchantId, returnParcels]) => {
      const first = returnParcels[0];
      const merchant = first.merchant || first.store?.merchant;
      const stores =
        merchantStoresMap.get(merchantId) ||
        (first.store ? [first.store as MerchantStoreWithCoverage] : []);
      const defaultStore =
        stores.find((store) => store.is_default) ||
        (first.store as MerchantStoreWithCoverage | null) ||
        stores[0] ||
        null;

      return {
        id: merchantId,
        merchant_id: merchantId,
        name: defaultStore?.business_name || merchant?.user?.full_name || 'N/A',
        address:
          defaultStore?.business_address || merchant?.full_address || 'N/A',
        phone: defaultStore?.phone_number || merchant?.user?.phone || 'N/A',
        image: merchant?.merchant_profile?.profile_img_url || null,
        number_of_parcels: returnParcels.length,
        parcels: returnParcels.map((returnParcel) => {
          const originalParcel = returnParcel.originalParcel;
          return {
            id: returnParcel.id,
            return_parcel_id:
              returnParcel.parcel_tx_id || returnParcel.tracking_number,
            original_parcel_uuid: originalParcel?.id || null,
            parcel_id:
              originalParcel?.parcel_tx_id ||
              originalParcel?.tracking_number ||
              returnParcel.parcel_tx_id ||
              returnParcel.tracking_number,
            customer_name:
              originalParcel?.customer_name || returnParcel.customer_name,
            customer_phone:
              originalParcel?.customer_phone || returnParcel.customer_phone,
            status: returnParcel.status,
          };
        }),
      };
    });
  }

  /**
   * Get finance summary parcel detail for rider (status-agnostic lookup).
   */
  async getFinanceSummaryParcelDetail(parcelId: string, riderId: string) {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    return parcel;
  }

  /**
   * Get single delivery details for rider by tab context.
   */
  async getRiderDeliveryDetail(
    parcelId: string,
    riderId: string,
    tab: 'pending' | 'completed' | 'all' = 'all',
  ): Promise<Parcel> {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    const pendingStatuses = [ParcelStatus.ASSIGNED_TO_RIDER];
    const completedStatuses = [
      ParcelStatus.DELIVERED,
      ParcelStatus.PARTIAL_DELIVERY,
      ParcelStatus.EXCHANGE,
      ParcelStatus.PAID_RETURN,
      ParcelStatus.RETURNED,
      ParcelStatus.RETURN_TO_MERCHANT,
      ParcelStatus.DELIVERY_RESCHEDULED,
    ];

    const visibleStatus =
      tab === 'completed' ? parcel.rider_action_status : parcel.status;

    const allowedStatuses =
      tab === 'pending'
        ? pendingStatuses
        : tab === 'completed'
          ? completedStatuses
          : [...pendingStatuses, ...completedStatuses];

    if (!visibleStatus || !allowedStatuses.includes(visibleStatus)) {
      throw new BadRequestException(
        `Parcel status ${parcel.status} is not available in ${tab} delivery tab`,
      );
    }

    return parcel;
  }

  /**
   * Get single return details for rider by tab context.
   */
  async getRiderReturnDetail(
    parcelId: string,
    riderId: string,
    tab: 'pending' | 'completed' | 'all' = 'all',
  ): Promise<Parcel> {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    const pendingStatuses = [ParcelStatus.ASSIGNED_TO_RIDER];
    const completedStatuses = [
      ParcelStatus.RETURNED,
      ParcelStatus.PAID_RETURN,
      ParcelStatus.RETURNED_TO_HUB,
      ParcelStatus.RETURN_TO_MERCHANT,
    ];

    const visibleStatus =
      tab === 'completed' ? parcel.rider_action_status : parcel.status;

    const allowedStatuses =
      tab === 'pending'
        ? pendingStatuses
        : tab === 'completed'
          ? completedStatuses
          : [...pendingStatuses, ...completedStatuses];

    if (!visibleStatus || !allowedStatuses.includes(visibleStatus)) {
      throw new BadRequestException(
        `Parcel status ${parcel.status} is not available in ${tab} return tab`,
      );
    }

    return parcel;
  }

  /**
   * Rider accepts parcel assignment and starts the last-mile leg.
   * This remains optional: a rider can initiate delivery verification directly.
   */
  async riderAcceptParcel(parcelId: string, riderId: string) {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    if (parcel.status !== ParcelStatus.ASSIGNED_TO_RIDER) {
      throw new BadRequestException(
        `Cannot accept parcel with status: ${parcel.status}`,
      );
    }

    if (parcel.rider_accepted_at) {
      throw new BadRequestException('Parcel already accepted');
    }

    // Accepting means the rider has taken custody from the hub and started the
    // last-mile leg. Direct delivery initiation still works without this step.
    parcel.rider_accepted_at = new Date();
    parcel.out_for_delivery_at = parcel.rider_accepted_at;
    parcel.status = ParcelStatus.OUT_FOR_DELIVERY;

    await this.parcelRepository.save(parcel);

    this.logger.log(
      `[PARCEL ACCEPTED] Parcel: ${parcel.tracking_number}, Rider: ${riderId}`,
    );

    return parcel;
  }

  /**
   * Get parcel info for delivery (shows COD amount to rider)
   */
  async getParcelForDelivery(parcelId: string, riderId: string) {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    if (parcel.status !== ParcelStatus.OUT_FOR_DELIVERY) {
      throw new BadRequestException(
        `Parcel is not out for delivery. Current status: ${parcel.status}`,
      );
    }

    return parcel;
  }

  /**
   * Rider delivers parcel (DEPRECATED - use delivery-verifications flow)
   */
  async riderDeliverParcel(
    parcelId: string,
    riderId: string,
    deliveryProof?: string,
    signature?: string,
  ) {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    if (parcel.status !== ParcelStatus.OUT_FOR_DELIVERY) {
      throw new BadRequestException(
        `Cannot deliver parcel with status: ${parcel.status}`,
      );
    }

    parcel.status = ParcelStatus.DELIVERED;
    parcel.delivered_at = new Date();
    parcel.payment_status = PaymentStatus.PAID;

    await this.parcelRepository.save(parcel);

    this.logger.log(
      `[PARCEL DELIVERED] Parcel: ${parcel.tracking_number}, Rider: ${riderId}`,
    );

    return parcel;
  }

  /**
   * Rider marks delivery as failed
   */
  async riderFailedDelivery(
    parcelId: string,
    riderId: string,
    reason: string,
    rescheduleDate?: Date,
  ) {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    if (parcel.status !== ParcelStatus.OUT_FOR_DELIVERY) {
      throw new BadRequestException(
        `Cannot mark failed for parcel with status: ${parcel.status}`,
      );
    }

    parcel.status = ParcelStatus.FAILED_DELIVERY;
    parcel.return_reason = reason;

    await this.parcelRepository.save(parcel);

    this.logger.log(
      `[DELIVERY FAILED] Parcel: ${parcel.tracking_number}, Rider: ${riderId}, Reason: ${reason}`,
    );

    return parcel;
  }

  /**
   * Rider returns parcel to hub
   * Called after OTP verification marks parcel as RETURNED or PAID_RETURN
   */
  async riderReturnParcel(
    parcelId: string,
    riderId: string,
    returnReason: string,
  ) {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    // Only allow return for OTP-verified return statuses
    const allowedStatuses = [ParcelStatus.RETURNED, ParcelStatus.PAID_RETURN];

    if (!allowedStatuses.includes(parcel.status)) {
      throw new BadRequestException(
        `Cannot return parcel with status: ${parcel.status}. ` +
          `Use delivery verification to mark as RETURNED or PAID_RETURN first.`,
      );
    }

    parcel.status = ParcelStatus.RETURNED_TO_HUB;
    parcel.return_reason = returnReason;
    parcel.assigned_rider_id = null as any;
    parcel.assigned_at = null as any;
    parcel.rider_accepted_at = null as any;
    parcel.out_for_delivery_at = null as any;

    await this.parcelRepository.save(parcel);

    this.logger.log(
      `[PARCEL RETURNED TO HUB] Parcel: ${parcel.tracking_number}, Rider: ${riderId}`,
    );

    return parcel;
  }

  /**
   * Rider reports delivery issue to hub manager/admin queue
   */
  async riderReportIssue(
    parcelId: string,
    riderId: string,
    issueType: ParcelIssueType,
    note: string,
  ) {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: [
        'merchant',
        'merchant.user',
        'customer',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'currentHub',
        'originHub',
        'destinationHub',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }

    const blockedStatuses = [
      ParcelStatus.RETURNED_TO_HUB,
      ParcelStatus.RETURN_TO_MERCHANT,
      ParcelStatus.CANCELLED,
    ];

    if (blockedStatuses.includes(parcel.status)) {
      throw new BadRequestException(
        `Cannot report issue for parcel with status: ${parcel.status}`,
      );
    }

    const normalizedNote = note.trim();
    if (!normalizedNote) {
      throw new BadRequestException('Issue note is required');
    }

    parcel.issue_type = issueType;
    parcel.issue_description = normalizedNote;
    parcel.issue_reported_by_id = riderId;
    parcel.issue_reported_at = new Date();
    parcel.is_issue_resolved = false;

    await this.parcelRepository.save(parcel);

    this.logger.log(
      `[DELIVERY ISSUE REPORTED] Parcel: ${parcel.tracking_number}, Rider: ${riderId}, Type: ${issueType}`,
    );

    return parcel;
  }

  /**
   * Get all hubs (for hub managers to see transfer destinations)
   */
  async getAllHubs(currentHubId?: string) {
    const hubs = await this.hubRepository.find({
      select: [
        'id',
        'hub_code',
        'branch_name',
        'area',
        'address',
        'manager_name',
        'manager_phone',
      ],
      order: { branch_name: 'ASC' },
    });

    // Exclude current hub if provided
    if (currentHubId) {
      return hubs.filter((hub) => hub.id !== currentHubId);
    }

    return hubs;
  }

  /**
   * Transfer parcel to another hub (Hub Manager)
   */
  async transferParcelToHub(
    parcelId: string,
    transferDto: TransferParcelDto,
    currentHubId: string,
  ): Promise<Parcel> {
    // Find parcel
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId },
      relations: ['currentHub', 'store', 'customer'],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found');
    }

    // Verify parcel is in current hub
    const belongsToHubStore = parcel.current_hub_id == null && parcel.store?.hub_id === currentHubId;
    const isPhysicallyAtHub = parcel.current_hub_id === currentHubId;

    if (!isPhysicallyAtHub && !belongsToHubStore) {
      throw new ForbiddenException('This parcel does not belong to your hub');
    }

    // Verify parcel status allows transfer
    const allowedStatuses = [ParcelStatus.IN_HUB, ParcelStatus.RETURNED_TO_HUB];
    if (!allowedStatuses.includes(parcel.status)) {
      throw new BadRequestException(
        `Cannot transfer parcel with status: ${parcel.status}. Parcel must be IN_HUB or RETURNED_TO_HUB`,
      );
    }

    // Verify destination hub exists and is active
    const destinationHub = await this.hubRepository.findOne({
      where: { id: transferDto.destination_hub_id },
    });

    if (!destinationHub) {
      throw new NotFoundException('Destination hub not found');
    }
    if (!destinationHub.is_active) {
      throw new BadRequestException('Destination hub is not active');
    }

    // Cannot transfer to same hub
    if (transferDto.destination_hub_id === currentHubId) {
      throw new BadRequestException('Cannot transfer parcel to the same hub');
    }

    // Set origin hub if not already set
    if (!parcel.origin_hub_id) {
      parcel.origin_hub_id = currentHubId;
    }

    // Update parcel for transfer
    parcel.current_hub_id = null as any; // In transit
    parcel.destination_hub_id = transferDto.destination_hub_id;
    parcel.is_inter_hub_transfer = true;
    parcel.transferred_at = new Date();
    // A parcel can travel through more than two hubs. Reset the receipt marker
    // for every new leg or the next destination would treat it as already received.
    parcel.received_at_destination_hub = null;
    parcel.transfer_notes = transferDto.transfer_notes || null;
    parcel.status = ParcelStatus.IN_TRANSIT;

    // Clear rider assignment if any
    parcel.assigned_rider_id = null as any;
    parcel.assigned_at = null as any;
    parcel.rider_accepted_at = null as any;

    await this.parcelRepository.save(parcel);

    this.logger.log(
      `[HUB TRANSFER] Parcel: ${parcel.tracking_number}, From Hub: ${currentHubId}, To Hub: ${transferDto.destination_hub_id}`,
    );

    return parcel;
  }

  /**
   * Bulk Transfer parcels to another hub
   */
  async transferParcelsBulk(
    dto: BulkTransferDto,
    currentHubId: string,
  ): Promise<{ transferred_count: number; errors: any[] }> {
    const { parcel_ids, destination_hub_id, transfer_notes } = dto;

    // FIX 1: Explicitly type the errors array
    const errors: { id: string; tracking_number?: string; error: string }[] =
      [];

    // FIX 2: Explicitly type the successIds array
    const successIds: string[] = [];

    // 1. Validate Destination Hub
    if (destination_hub_id === currentHubId) {
      throw new BadRequestException('Cannot transfer parcels to the same hub');
    }

    const destinationHub = await this.hubRepository.findOne({
      where: { id: destination_hub_id },
    });

    if (!destinationHub) {
      throw new NotFoundException('Destination hub not found');
    }

    if (!destinationHub.is_active) {
      throw new BadRequestException('Destination hub is not active');
    }

    // 2. Fetch all requested parcels
    const parcels = await this.parcelRepository.find({
      where: { id: In(parcel_ids) },
      relations: ['store'],
    });

    // 3. Process each parcel
    const allowedStatuses = [ParcelStatus.IN_HUB, ParcelStatus.RETURNED_TO_HUB];

    // FIX 3: Explicitly type the promises array
    const updatePromises: Promise<Parcel>[] = [];

    for (const id of new Set(parcel_ids)) {
      const parcel = parcels.find((p) => p.id === id);

      // --- Validation Checks ---
      if (!parcel) {
        errors.push({ id, error: 'Parcel not found' });
        continue;
      }

      const isPhysicallyAtHub = parcel.current_hub_id === currentHubId;
      const belongsToHubStore = parcel.current_hub_id == null && parcel.store?.hub_id === currentHubId;

      if (!isPhysicallyAtHub && !belongsToHubStore) {
        errors.push({
          id,
          tracking_number: parcel.tracking_number,
          error: 'Parcel does not belong to your hub',
        });
        continue;
      }

      if (!allowedStatuses.includes(parcel.status)) {
        errors.push({
          id,
          tracking_number: parcel.tracking_number,
          error: `Invalid status: ${parcel.status}. Must be IN_HUB or RETURNED_TO_HUB`,
        });
        continue;
      }

      // --- Prepare Update ---
      // Set origin hub if not already set
      if (!parcel.origin_hub_id) {
        parcel.origin_hub_id = currentHubId;
      }

      parcel.current_hub_id = null; // In transit
      parcel.destination_hub_id = destination_hub_id;
      parcel.is_inter_hub_transfer = true;
      parcel.transferred_at = new Date();
      parcel.received_at_destination_hub = null;
      parcel.transfer_notes = transfer_notes || null;
      parcel.status = ParcelStatus.IN_TRANSIT;

      // Clear rider assignment
      parcel.assigned_rider_id = null;
      parcel.assigned_at = null;
      parcel.rider_accepted_at = null;

      successIds.push(parcel.id);
      updatePromises.push(this.parcelRepository.save(parcel));
    }

    // 4. Execute all valid updates
    if (updatePromises.length > 0) {
      await Promise.all(updatePromises);
    }

    this.logger.log(
      `[BULK TRANSFER] Transferred ${successIds.length} parcels from Hub ${currentHubId} to Hub ${destination_hub_id}`,
    );

    return {
      transferred_count: successIds.length,
      errors,
    };
  }

  /**
   * Get parcels in transit to this hub (Hub Manager)
   */
  async getIncomingParcels(
    hubId: string,
    page: number = 1,
    limit: number = 20,
    search?: string,
    sortBy: string = 'transferred_at',
    order: 'ASC' | 'DESC' = 'DESC',
    merchantId?: string,
    storeId?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
    returnOnly = false,
  ) {
    const skip = (page - 1) * limit;

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider')
      .where('parcel.destination_hub_id = :hubId', { hubId })
      .andWhere('parcel.status = :status', { status: ParcelStatus.IN_TRANSIT })
      .andWhere('parcel.received_at_destination_hub IS NULL');

    if (returnOnly) {
      queryBuilder
        .andWhere('parcel.is_inter_hub_transfer = true')
        .andWhere('parcel.is_return_parcel = true')
        .andWhere('parcel.original_parcel_id IS NOT NULL');
    }

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    });

    this.applyParcelListSorting(
      queryBuilder,
      sortBy,
      order,
      'parcel.transferred_at',
    );
    if (returnOnly) queryBuilder.addOrderBy('parcel.id', 'ASC');
    queryBuilder.skip(skip).take(limit);

    const [parcels, total] = await queryBuilder.getManyAndCount();

    return {
      parcels,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Accept incoming parcel at destination hub (Hub Manager)
   */
  async acceptIncomingParcel(parcelId: string, hubId: string): Promise<Parcel> {
    // Find parcel
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId },
      relations: [
        'merchant',
        'merchant.user',
        'originHub',
        'destinationHub',
        'currentHub',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'customer',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'delivery_coverage_area',
        'thirdPartyProvider',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found');
    }

    // Verify parcel is destined for this hub
    if (parcel.destination_hub_id !== hubId) {
      throw new ForbiddenException('This parcel is not destined for your hub');
    }

    // Verify parcel is in transit
    if (parcel.status !== ParcelStatus.IN_TRANSIT) {
      throw new BadRequestException(
        `Cannot accept parcel with status: ${parcel.status}. Parcel must be IN_TRANSIT`,
      );
    }

    // Verify not already received
    if (parcel.received_at_destination_hub) {
      throw new ConflictException('Parcel has already been received');
    }

    // Accept parcel
    parcel.current_hub_id = hubId;
    parcel.destination_hub_id = null as any;
    parcel.received_at_destination_hub = new Date();
    parcel.status = ParcelStatus.IN_HUB;

    await this.parcelRepository.save(parcel);

    this.logger.log(
      `[HUB RECEIVE] Parcel: ${parcel.tracking_number}, Received at Hub: ${hubId}`,
    );

    return parcel;
  }

  /**
   * Bulk Accept incoming parcels at destination hub
   */
  async acceptIncomingParcelsBulk(
    dto: BulkAcceptDto,
    currentHubId: string,
  ): Promise<{ accepted_count: number; errors: any[] }> {
    const { parcel_ids } = dto;

    // Explicit types for arrays
    const errors: { id: string; tracking_number?: string; error: string }[] =
      [];
    const successIds: string[] = [];
    const updatePromises: Promise<Parcel>[] = [];

    // 1. Fetch all requested parcels
    const parcels = await this.parcelRepository.find({
      where: { id: In(parcel_ids) },
    });

    // 2. Process each parcel
    for (const id of new Set(parcel_ids)) {
      const parcel = parcels.find((p) => p.id === id);

      // --- Validation Checks ---
      if (!parcel) {
        errors.push({ id, error: 'Parcel not found' });
        continue;
      }

      // Verify parcel is destined for this hub
      if (parcel.destination_hub_id !== currentHubId) {
        errors.push({
          id,
          tracking_number: parcel.tracking_number,
          error: 'This parcel is not destined for your hub',
        });
        continue;
      }

      // Verify parcel is in transit
      if (parcel.status !== ParcelStatus.IN_TRANSIT) {
        errors.push({
          id,
          tracking_number: parcel.tracking_number,
          error: `Invalid status: ${parcel.status}. Parcel must be IN_TRANSIT`,
        });
        continue;
      }

      // Verify not already received
      if (parcel.received_at_destination_hub) {
        errors.push({
          id,
          tracking_number: parcel.tracking_number,
          error: 'Parcel has already been received',
        });
        continue;
      }

      // --- Prepare Update ---
      parcel.current_hub_id = currentHubId;
      parcel.destination_hub_id = null; // Clear destination as it arrived
      parcel.received_at_destination_hub = new Date();
      parcel.status = ParcelStatus.IN_HUB;

      // We assume is_inter_hub_transfer stays true to track history,
      // or you can set it to false if the journey ends here.
      // Usually, we keep it true or clear it depending on business logic.
      // For now, leaving it as is.

      successIds.push(parcel.id);
      updatePromises.push(this.parcelRepository.save(parcel));
    }

    // 3. Execute all valid updates
    if (updatePromises.length > 0) {
      await Promise.all(updatePromises);
    }

    this.logger.log(
      `[BULK RECEIVE] Hub ${currentHubId} received ${successIds.length} parcels`,
    );

    return {
      accepted_count: successIds.length,
      errors,
    };
  }

  /**
   * Get parcels transferred from this hub (Hub Manager)
   */
  async getOutgoingParcels(
    hubId: string,
    page: number = 1,
    limit: number = 20,
    search?: string,
    sortBy: string = 'transferred_at',
    order: 'ASC' | 'DESC' = 'DESC',
    merchantId?: string,
    storeId?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
    returnOnly?: boolean,
  ) {
    const skip = (page - 1) * limit;

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider')
      .where('parcel.is_inter_hub_transfer = :isTransfer', {
        isTransfer: true,
      })
      // This is the active assigned-transfer list, not transfer history.
      // A parcel that was transferred in the past may still retain the transfer
      // marker, so require the fields that describe a currently active hub leg.
      .andWhere('parcel.status = :inTransitStatus', {
        inTransitStatus: ParcelStatus.IN_TRANSIT,
      })
      .andWhere('parcel.destination_hub_id IS NOT NULL')
      .andWhere('parcel.received_at_destination_hub IS NULL');

    if (returnOnly) {
      // The origin stays fixed across Hub transfers. The departure event
      // identifies the sender of the current leg.
      const transferSource = queryBuilder.subQuery()
        .select('departure.from_hub_id')
        .from(ParcelTrackingEvent, 'departure')
        .where('departure.parcel_id = parcel.id')
        .andWhere('departure.event_type = :departureType')
        .andWhere('departure.to_hub_id = parcel.destination_hub_id')
        .orderBy('departure.occurred_at', 'DESC')
        .addOrderBy('departure.id', 'DESC')
        .limit(1)
        .getQuery();
      queryBuilder
        .andWhere('parcel.is_return_parcel = true')
        .andWhere('parcel.original_parcel_id IS NOT NULL')
        .andWhere(`COALESCE(${transferSource}, parcel.origin_hub_id) = :hubId`, {
          hubId,
          departureType: ParcelTrackingEventType.HUB_TRANSFER_STARTED,
        });
    } else {
      queryBuilder.andWhere('parcel.origin_hub_id = :hubId', { hubId });
      if (returnOnly === false) {
        queryBuilder.andWhere('parcel.is_return_parcel IS NOT TRUE');
      }
    }

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    });

    this.applyParcelListSorting(
      queryBuilder,
      sortBy,
      order,
      'parcel.transferred_at',
    );
    if (returnOnly !== undefined) queryBuilder.addOrderBy('parcel.id', 'ASC');
    queryBuilder.skip(skip).take(limit);

    const [parcels, total] = await queryBuilder.getManyAndCount();

    return {
      parcels,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Get delivery outcomes for Hub Manager
   * Shows parcels with: DELIVERED, PARTIAL_DELIVERY, EXCHANGE, PAID_RETURN, RETURNED
   * AFTER COD has been collected from the rider (cod_cleared_at IS NOT NULL)
   *
   * WHY: Hub managers need to track completed deliveries that have been settled
   * - Track cleared deliveries for record keeping
   * - Monitor completed transactions
   * - View settled parcels that no longer need collection
   */
  async getDeliveryOutcomes(
    hubId: string | null,
    options: {
      status?: ParcelStatus;
      zone?: string;
      merchantId?: string;
      page?: number;
      limit?: number;
      search?: string;
      sortBy?: string;
      order?: 'ASC' | 'DESC';
      customerName?: string;
      customerPhone?: string;
      merchantName?: string;
      minAmount?: number;
      maxAmount?: number;
      deliveryType?: DeliveryType;
      includeStatusOptions?: boolean;
    } = {},
  ) {
    const {
      status,
      zone,
      merchantId,
      page = 1,
      limit = 10,
      search,
      sortBy = 'updated_at',
      order = 'DESC',
      customerName,
      customerPhone,
      merchantName,
      minAmount,
      maxAmount,
      deliveryType,
      includeStatusOptions = false,
    } = options;
    const skip = (page - 1) * limit;

    const completedStatuses = UNPROCESSED_DELIVERY_OUTCOMES;

    // Build query
    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('merchant.merchant_profile', 'merchantProfile')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect(
        'storeMerchant.merchant_profile',
        'storeMerchantProfile',
      )
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider');

    // Hub filter: if hubId provided, scope to hub; otherwise system-wide (admin)
    if (hubId) {
      queryBuilder.where('parcel.current_hub_id = :hubId', { hubId });
    } else {
      queryBuilder.where('1=1');
    }
    queryBuilder.andWhere('parcel.cod_cleared_at IS NOT NULL'); // Only show parcels AFTER COD collection
    queryBuilder
      .andWhere('parcel.is_return_parcel = false')
      .andWhere(`NOT EXISTS (
        SELECT 1 FROM parcels "processedReturn"
        WHERE "processedReturn".original_parcel_id = parcel.id
          AND "processedReturn".is_return_parcel = true
      )`);

    queryBuilder.andWhere('parcel.status IN (:...statuses)', {
      statuses: completedStatuses,
    });

    // Filter by zone (using coverage area zone or area field)
    if (zone) {
      queryBuilder.andWhere(
        '(coverageArea.zone ILIKE :zone OR coverageArea.area ILIKE :zone)',
        { zone: `%${zone}%` },
      );
    }

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      customerName,
      customerPhone,
      merchantName,
      minAmount,
      maxAmount,
      deliveryType,
      includeOutcomeDetailsInSearch: true,
    });

    const availableStatuses = includeStatusOptions
      ? await this.findAvailableStatuses(queryBuilder)
      : undefined;
    if (status && completedStatuses.includes(status)) {
      queryBuilder.andWhere('parcel.status = :status', { status });
    }

    this.applyParcelListSorting(
      queryBuilder,
      sortBy,
      order,
      'parcel.updated_at',
    );

    // Get total count for pagination
    const total = await queryBuilder.getCount();
    // Calculate total collectable amount (COD collected from completed deliveries)
    const successfulStatuses = [
      ParcelStatus.PARTIAL_DELIVERY,
      ParcelStatus.EXCHANGE,
    ];

    const collectableQuery = this.parcelRepository
      .createQueryBuilder('parcel')
      .select('SUM(parcel.cod_collected_amount)', 'total');

    if (hubId) {
      collectableQuery.where('parcel.current_hub_id = :hubId', { hubId });
    } else {
      collectableQuery.where('1=1');
    }
    collectableQuery
      .andWhere('parcel.status IN (:...statuses)', {
        statuses: successfulStatuses,
      })
      .andWhere('parcel.cod_cleared_at IS NOT NULL'); // Only already-cleared parcels
    collectableQuery
      .andWhere('parcel.is_return_parcel = false')
      .andWhere(`NOT EXISTS (
        SELECT 1 FROM parcels "processedReturn"
        WHERE "processedReturn".original_parcel_id = parcel.id
          AND "processedReturn".is_return_parcel = true
      )`);

    if (merchantId) {
      collectableQuery.andWhere('parcel.merchant_id = :merchantId', {
        merchantId,
      });
    }

    const collectableResult = await collectableQuery.getRawOne();
    const totalCollectableAmount = Number(collectableResult?.total || 0);

    // Apply pagination
    queryBuilder.skip(skip).take(limit);

    const parcels = await queryBuilder.getMany();

    // Transform parcels to response format
    const merchantStores = await this.getMerchantStoresMap(parcels);
    const items = parcels.map((parcel) =>
      this.toDeliveryOutcomeItem(parcel, merchantStores),
    );

    return {
      parcels: items,
      ...(availableStatuses && { available_statuses: availableStatuses }),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      summary: {
        total_collectable_amount: totalCollectableAmount,
      },
    };
  }

  /**
   * Get COD pending parcels for a rider
   * Shows parcels BEFORE rider has cleared COD with hub manager (cod_cleared_at IS NULL)
   * Returns total collectable amount from completed deliveries awaiting collection
   */
  async getRiderClearedParcels(
    hubId: string,
    riderId: string,
    options: {
      page?: number;
      limit?: number;
      search?: string;
      sortBy?: string;
      order?: 'ASC' | 'DESC';
      merchantId?: string;
      storeId?: string;
      customerName?: string;
      customerPhone?: string;
      merchantName?: string;
      area?: string;
      minAmount?: number;
      maxAmount?: number;
      deliveryType?: DeliveryType;
      status?: ParcelStatus | 'ACTIVE';
      codStatus?: string;
      confirmableOnly?: boolean;
    } = {},
  ) {
    const {
      page = 1,
      limit = 10,
      search,
      sortBy = 'delivered_at',
      order = 'DESC',
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
      status,
      codStatus,
      confirmableOnly = false,
    } = options;
    const skip = (page - 1) * limit;

    // Status filters use the rider action while it is awaiting hub confirmation.
    // After confirmation, the operational parcel status is used again.
    const statuses = status
      ? status === 'ACTIVE'
        ? riderCashStatuses
        : [status]
      : null;

    // Build query for parcels assigned to rider (by default: ALL assigned parcels)
    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .where('parcel.current_hub_id = :hubId', { hubId })
      .andWhere('parcel.assigned_rider_id = :riderId', { riderId });

    const confirmationCondition = riderCashConfirmationCondition(queryBuilder);
    queryBuilder.andWhere(
      confirmableOnly
        ? confirmationCondition
        : `(parcel.status = :assignedStatus OR ${confirmationCondition})`,
      { assignedStatus: ParcelStatus.ASSIGNED_TO_RIDER },
    );

    if (codStatus) {
      queryBuilder.andWhere('parcel.cod_status = :codStatus', { codStatus });
    }

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    });

    const outcome = `CASE
      WHEN parcel.hub_confirmation_status = 'PENDING'
        THEN COALESCE(parcel.rider_action_status, parcel.status::text)
      ELSE parcel.status::text END`;
    const availableStatuses = confirmableOnly
      ? await queryBuilder.clone().select(outcome, 'status').distinct(true)
        .orderBy('status', 'ASC').getRawMany<{ status: ParcelStatus }>()
      : undefined;
    if (statuses?.length) {
      queryBuilder.andWhere(`${outcome} IN (:...statuses)`, { statuses });
    }

    this.applyParcelListSorting(
      queryBuilder,
      sortBy,
      order,
      'parcel.delivered_at',
    );

    // Get total count for pagination
    const total = await queryBuilder.getCount();
    const totalPendingConfirmation = await queryBuilder
      .clone()
      .andWhere('parcel.hub_confirmation_status = :pendingConfirmation', {
        pendingConfirmation: 'PENDING',
      })
      .getCount();

    const collectableQuery = queryBuilder.clone()
      .select('SUM(parcel.cod_collected_amount)', 'total')
      .orderBy()
      .andWhere(confirmationCondition)
      .andWhere('parcel.cod_status IS DISTINCT FROM :refundedCod', {
        refundedCod: CodStatus.REFUNDED,
      })
      .andWhere(
        `CASE WHEN parcel.hub_confirmation_status = :pendingCashConfirmation
          THEN COALESCE(parcel.rider_action_status, parcel.status::text)
          ELSE parcel.status::text END IN (:...cashActions)`,
        {
          cashActions: riderCashStatuses,
        },
      );

    const collectableResult = await collectableQuery.getRawOne();
    const totalCollectableAmount = Number(collectableResult?.total || 0);

    // Apply pagination
    queryBuilder.skip(skip).take(limit);

    const parcels = await queryBuilder.getMany();

    // Transform parcels to response format
    const items = parcels.map((parcel) => this.toDeliveryOutcomeItem(parcel));

    return {
      parcels: items,
      ...(availableStatuses && { available_statuses: availableStatuses.map(({ status }) => status) }),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      summary: {
        total_collectable_amount: totalCollectableAmount,
        total_cleared_parcels: total,
        total_pending_confirmation: totalPendingConfirmation,
      },
    };
  }

  /**
   * Get COD pending parcels for Carrybee (third-party provider)
   * Shows parcels BEFORE hub has cleared COD with Carrybee (cod_cleared_at IS NULL)
   * Returns total collectable amount from completed deliveries awaiting collection
   */
  async getCarrybeeClearedParcels(
    hubId: string,
    providerId: string,
    options: {
      page?: number;
      limit?: number;
      search?: string;
      sortBy?: string;
      order?: 'ASC' | 'DESC';
      merchantId?: string;
      storeId?: string;
      customerName?: string;
      customerPhone?: string;
      merchantName?: string;
      area?: string;
      minAmount?: number;
      maxAmount?: number;
      deliveryType?: DeliveryType;
    } = {},
  ) {
    const {
      page = 1,
      limit = 10,
      search,
      sortBy = 'delivered_at',
      order = 'DESC',
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    } = options;
    const skip = (page - 1) * limit;

    // Successful delivery statuses (completed deliveries with COD)
    const successfulStatuses = [
      ParcelStatus.DELIVERED,
      ParcelStatus.PARTIAL_DELIVERY,
      ParcelStatus.EXCHANGE,
      ParcelStatus.PAID_RETURN,
    ];

    // Build query for cleared parcels from Carrybee
    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'provider')
      .where('parcel.current_hub_id = :hubId', { hubId })
      .andWhere('parcel.delivery_provider = :deliveryProvider', {
        deliveryProvider: DeliveryProvider.CARRYBEE,
      })
      .andWhere('parcel.third_party_provider_id = :providerId', { providerId })
      .andWhere('parcel.cod_cleared_at IS NULL') // Only not-yet-cleared parcels
      .andWhere('parcel.payment_status = :paymentStatus', {
        paymentStatus: PaymentStatus.COD_COLLECTED,
      })
      .andWhere('parcel.status IN (:...statuses)', {
        statuses: successfulStatuses,
      });

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    });

    this.applyParcelListSorting(
      queryBuilder,
      sortBy,
      order,
      'parcel.delivered_at',
    );

    // Get total count for pagination
    const total = await queryBuilder.getCount();

    // Calculate total collectable amount
    const collectableQuery = this.parcelRepository
      .createQueryBuilder('parcel')
      .select('SUM(parcel.cod_collected_amount)', 'total')
      .where('parcel.current_hub_id = :hubId', { hubId })
      .andWhere('parcel.delivery_provider = :deliveryProvider', {
        deliveryProvider: DeliveryProvider.CARRYBEE,
      })
      .andWhere('parcel.third_party_provider_id = :providerId', { providerId })
      .andWhere('parcel.cod_cleared_at IS NULL')
      .andWhere('parcel.payment_status = :paymentStatus', {
        paymentStatus: PaymentStatus.COD_COLLECTED,
      })
      .andWhere('parcel.status IN (:...statuses)', {
        statuses: successfulStatuses,
      });

    const collectableResult = await collectableQuery.getRawOne();
    const totalCollectableAmount = Number(collectableResult?.total || 0);

    // Apply pagination
    queryBuilder.skip(skip).take(limit);

    const parcels = await queryBuilder.getMany();

    // Transform parcels to response format
    const items = parcels.map((parcel) => this.toDeliveryOutcomeItem(parcel));

    return {
      parcels: items,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      summary: {
        total_collectable_amount: totalCollectableAmount,
        total_cleared_parcels: total,
        provider_name:
          parcels[0]?.thirdPartyProvider?.provider_name || 'Carrybee',
      },
    };
  }

  /**
   * Get rescheduled deliveries for Hub Manager
   * These parcels need to be re-assigned to a rider for redelivery
   */
  async getRescheduledDeliveries(
    hubId: string | null,
    page: number = 1,
    limit: number = 10,
    search?: string,
    sortBy: string = 'updated_at',
    order: 'ASC' | 'DESC' = 'DESC',
    merchantId?: string,
    storeId?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
  ) {
    const skip = (page - 1) * limit;

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('merchant.merchant_profile', 'merchantProfile')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect(
        'storeMerchant.merchant_profile',
        'storeMerchantProfile',
      )
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.assignedRider', 'rider')
      .leftJoinAndSelect('rider.user', 'riderUser')
      .leftJoinAndSelect('rider.hub', 'riderHub')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider');

    // Hub filter: if hubId provided, scope to hub; otherwise system-wide (admin)
    if (hubId) {
      queryBuilder.where('parcel.current_hub_id = :hubId', { hubId });
    } else {
      queryBuilder.where('1=1');
    }
    queryBuilder.andWhere('parcel.status = :status', {
      status: ParcelStatus.DELIVERY_RESCHEDULED,
    });
    queryBuilder.andWhere('parcel.assigned_rider_id IS NULL');
    queryBuilder.andWhere('parcel.hub_confirmation_status IS DISTINCT FROM :pending', {
      pending: HubConfirmationStatus.PENDING,
    });

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    });

    this.applyParcelListSorting(
      queryBuilder,
      sortBy,
      order,
      'parcel.updated_at',
    );

    const total = await queryBuilder.getCount();
    queryBuilder.skip(skip).take(limit);
    const parcels = await queryBuilder.getMany();

    // Add reschedule_count only for rescheduled deliveries endpoint
    const merchantStores = await this.getMerchantStoresMap(parcels);
    const items = parcels.map((parcel) => ({
      ...this.toDeliveryOutcomeItem(parcel, merchantStores),
      attempt: Number(parcel.reschedule_count) || 0,
      reschedule_count: parcel.reschedule_count || 0,
    }));

    return {
      parcels: items,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Get return to merchant parcels for Hub Manager
   * These are original parcels marked for return to merchant
   * Also includes the linked return parcel information
   */
  async getReturnToMerchantParcels(
    hubId: string | null,
    page: number = 1,
    limit: number = 10,
    search?: string,
    sortBy: string = 'updated_at',
    order: 'ASC' | 'DESC' = 'DESC',
    merchantId?: string,
    storeId?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
  ) {
    const skip = (page - 1) * limit;

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('merchant.merchant_profile', 'merchantProfile')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect(
        'storeMerchant.merchant_profile',
        'storeMerchantProfile',
      )
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider');

    const latestReturn = queryBuilder.subQuery()
      .select('latestReturn.id')
      .from(Parcel, 'latestReturn')
      .where('latestReturn.original_parcel_id = parcel.id')
      .andWhere('latestReturn.is_return_parcel = true')
      .orderBy('latestReturn.created_at', 'DESC')
      .addOrderBy('latestReturn.id', 'DESC')
      .limit(1)
      .getQuery();
    queryBuilder
      .innerJoinAndMapMany(
        'parcel.returnParcels',
        Parcel,
        'linkedReturn',
        `linkedReturn.id = ${latestReturn}`,
      )
      .leftJoinAndSelect('linkedReturn.currentHub', 'returnHub')
      .leftJoinAndSelect('linkedReturn.assignedRider', 'returnRider')
      .leftJoinAndSelect('returnRider.user', 'returnRiderUser')
      .where('parcel.is_return_parcel = false');

    if (hubId) {
      queryBuilder.andWhere('linkedReturn.current_hub_id = :hubId', { hubId });
    }

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
      includeLinkedReturnInSearch: true,
    });

    if (sortBy === 'updated_at' || sortBy === 'created_at') {
      queryBuilder.orderBy(`linkedReturn.${sortBy}`, order);
    } else {
      this.applyParcelListSorting(queryBuilder, sortBy, order);
    }
    queryBuilder.addOrderBy('parcel.id', 'ASC');

    const total = await queryBuilder.getCount();
    queryBuilder.skip(skip).take(limit);
    const parcels = await queryBuilder.getMany();

    const merchantStores = await this.getMerchantStoresMap(parcels);

    // Transform parcels with return parcel info
    const items = parcels.map((parcel) => {
      const baseItem = this.toDeliveryOutcomeItem(
        parcel,
        merchantStores,
        'MERCHANT',
      );
      const returnParcel = parcel.returnParcels?.[0];

      return {
        ...baseItem,
        original_parcel_id: parcel.parcel_tx_id || parcel.tracking_number,
        original_status: parcel.status,
        new_parcel_id:
          returnParcel?.parcel_tx_id || returnParcel?.tracking_number || null,
        return_parcel: returnParcel
          ? {
              ...this.toDeliveryOutcomeItem(returnParcel, merchantStores, 'MERCHANT'),
              destination: returnParcel.customer_address,
            }
          : null,
      };
    });

    return {
      parcels: items,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Get Parcel History (Admin & Hub Manager)
   * Admin sees all parcels. Hub manager sees parcels related to their hub.
   */
  async getParcelHistory(
    hubId: string | null,
    page: number = 1,
    limit: number = 20,
    search?: string,
    sortBy: string = 'updated_at',
    order: 'ASC' | 'DESC' = 'DESC',
    status?: ParcelStatus,
    merchantId?: string,
    storeId?: string,
    customerName?: string,
    customerPhone?: string,
    merchantName?: string,
    area?: string,
    minAmount?: number,
    maxAmount?: number,
    deliveryType?: DeliveryType,
    includeStatusOptions = false,
  ) {
    const skip = (page - 1) * limit;

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('assignedRider.hub', 'assignedRiderHub')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .leftJoinAndSelect('parcel.thirdPartyProvider', 'thirdPartyProvider');

    // Hub filter: if hubId provided, scope to hub; otherwise system-wide (admin)
    if (hubId) {
      queryBuilder.where(
        '(parcel.current_hub_id = :hubId OR store.hub_id = :hubId)',
        { hubId },
      );
    } else {
      // For admin: filter to delivery-completed statuses
      queryBuilder.where('parcel.status IN (:...deliveredStatuses)', {
        deliveredStatuses: [
          ParcelStatus.DELIVERED,
          ParcelStatus.PARTIAL_DELIVERY,
          ParcelStatus.EXCHANGE,
          ParcelStatus.PAID_RETURN,
          ParcelStatus.RETURNED,
        ],
      });
    }

    this.applyParcelListFilters(queryBuilder, {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
    });

    const availableStatuses = includeStatusOptions
      ? await this.findAvailableStatuses(queryBuilder)
      : undefined;
    if (status) {
      queryBuilder.andWhere('parcel.status = :status', { status });
    }

    this.applyParcelListSorting(
      queryBuilder,
      sortBy,
      order,
      'parcel.updated_at',
    );

    const total = await queryBuilder.getCount();
    queryBuilder.skip(skip).take(limit);
    const parcels = await queryBuilder.getMany();

    const items = parcels.map((parcel) => this.toDeliveryOutcomeItem(parcel));

    return {
      parcels: items,
      ...(availableStatuses && { available_statuses: availableStatuses }),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Create one linked return journey while retaining the original outcome.
   */
  async markReturnToMerchant(
    parcelId: string,
    hubId: string | null,
    notes?: string,
  ) {
    return this.dataSource.transaction(async (manager) => {
      // Lock the original without joining nullable relations. This serializes
      // return creation even though the original status stays unchanged.
      const locked = await manager.findOne(Parcel, {
        where: { id: parcelId, ...(hubId ? { current_hub_id: hubId } : {}) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) {
        throw new NotFoundException(hubId ? 'Parcel not found in your hub' : 'Parcel not found');
      }
      if (locked.is_return_parcel) {
        throw new BadRequestException('A return parcel already represents the return journey');
      }
      const existing = await manager.findOne(Parcel, {
        where: { original_parcel_id: parcelId, is_return_parcel: true },
        select: ['id', 'parcel_tx_id', 'tracking_number'],
      });
      if (existing) {
        throw new ConflictException(
          `Return parcel ${existing.parcel_tx_id || existing.tracking_number} already exists.`,
        );
      }
      if (!RETURN_TO_MERCHANT_SOURCE_STATUSES.includes(locked.status)) {
        throw new BadRequestException(
          `Cannot create a return parcel from status ${locked.status}`,
        );
      }
      if (
        UNPROCESSED_DELIVERY_OUTCOMES.includes(locked.status) &&
        !locked.cod_cleared_at
      ) {
        throw new BadRequestException('Confirm cash collection before creating a return parcel');
      }
      const sourceHubId = locked.current_hub_id;
      if (!sourceHubId) {
        throw new BadRequestException('The original parcel must have a current Hub');
      }
      const originalParcel = await manager.findOneOrFail(Parcel, {
        where: { id: parcelId },
        relations: ['store', 'merchant', 'merchant.user'],
      });
      const merchantId = originalParcel.merchant_id || originalParcel.store?.merchant_id;
      if (!merchantId) {
        throw new BadRequestException('Cannot create return parcel: No merchant found for this parcel');
      }

      const actorType = hubId ? ParcelTrackingActorType.HUB : ParcelTrackingActorType.ADMIN;
      const returnParcel = manager.create(Parcel, {
        tracking_number: await this.generateReturnTrackingNumber(originalParcel.tracking_number),
        parcel_tx_id: await this.generateParcelTxId('MR'),
        merchant_order_id: originalParcel.merchant_order_id,
        original_parcel_id: parcelId,
        is_return_parcel: true,
        merchant_id: merchantId,
        store_id: originalParcel.store_id,
        recipient_carrybee_city_id: originalParcel.store?.carrybee_city_id || null,
        recipient_carrybee_zone_id: originalParcel.store?.carrybee_zone_id || null,
        delivery_area: originalParcel.store?.area || originalParcel.delivery_area,
        customer_address: originalParcel.store?.business_address ||
          originalParcel.merchant?.full_address || originalParcel.delivery_area,
        customer_name: originalParcel.store?.business_name ||
          originalParcel.merchant?.user?.full_name || 'Merchant',
        customer_phone: originalParcel.store?.phone_number ||
          originalParcel.merchant?.user?.phone || '',
        product_description: `RETURN: ${originalParcel.product_description || 'N/A'}`,
        product_price: originalParcel.product_price,
        product_weight: originalParcel.product_weight,
        parcel_type: originalParcel.parcel_type,
        is_cod: false,
        cod_amount: 0,
        delivery_charge: 0,
        weight_charge: 0,
        cod_charge: 0,
        total_charge: 0,
        status: ParcelStatus.IN_HUB,
        payment_status: PaymentStatus.UNPAID,
        current_hub_id: sourceHubId,
        origin_hub_id: sourceHubId,
        return_reason: notes || originalParcel.return_reason || 'Return to merchant',
      });
      returnParcel.tracking_context = {
        actor_type: actorType,
        actor_id: hubId,
        source: 'RETURN_TO_MERCHANT',
      };
      await this.parcelTrackingService.ensurePersistedBaseline(
        originalParcel,
        manager,
      );

      await manager.save(Parcel, returnParcel);
      await this.parcelTrackingService.record(
        originalParcel.id,
        {
          event_type: ParcelTrackingEventType.RETURN_TO_MERCHANT,
          title: 'Return parcel created',
          description: `A return journey was created as ${returnParcel.tracking_number}.`,
          from_status: originalParcel.status,
          to_status: originalParcel.status,
          actor_type: actorType,
          actor_id: hubId,
          source: 'RETURN_TO_MERCHANT',
          hub_id: sourceHubId,
          related_parcel_id: returnParcel.id,
          related_tracking_number: returnParcel.tracking_number,
          metadata: notes ? { notes } : null,
        },
        manager,
      );
      return { original_parcel: originalParcel, return_parcel: returnParcel };
    });
  }

  /**
   * Bulk create linked return parcels
   * Creates return parcels for each original parcel
   */
  async bulkMarkReturnToMerchant(
    parcelIds: string[],
    hubId: string | null,
  ): Promise<{
    success: number;
    failed: number;
    results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
      return_parcel?: {
        id: string;
        parcel_tx_id: string | null;
        tracking_number: string;
      };
    }>;
  }> {
    const results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
      return_parcel?: {
        id: string;
        parcel_tx_id: string | null;
        tracking_number: string;
      };
    }> = [];
    let successCount = 0;
    let failedCount = 0;

    for (const parcelId of parcelIds) {
      try {
        const result = await this.markReturnToMerchant(parcelId, hubId);

        results.push({
          parcel_id: parcelId,
          parcel_tx_id: result.original_parcel.parcel_tx_id,
          tracking_number: result.original_parcel.tracking_number,
          success: true,
          return_parcel: {
            id: result.return_parcel.id,
            parcel_tx_id: result.return_parcel.parcel_tx_id,
            tracking_number: result.return_parcel.tracking_number,
          },
        });
        successCount++;
      } catch (error: any) {
        results.push({
          parcel_id: parcelId,
          success: false,
          error: error.message || 'Unknown error',
        });
        failedCount++;
      }
    }

    this.logger.log(
      `[BULK RETURN TO MERCHANT] Hub: ${hubId}, Success: ${successCount}, Failed: ${failedCount}`,
    );

    return {
      success: successCount,
      failed: failedCount,
      results,
    };
  }

  /**
   * Hub Manager marks parcel as DELIVERY_RESCHEDULED
   * Used to reschedule delivery from delivery outcomes list
   *
   * Allowed from: RETURNED, PAID_RETURN, PARTIAL_DELIVERY, EXCHANGE, RETURNED_TO_HUB, IN_HUB
   */
  async markAsRescheduled(parcelId: string, hubId: string | null, fromReport = false) {
    return this.dataSource.transaction(async (manager) => {
      const parcel = await manager.findOne(Parcel, {
        where: { id: parcelId, ...(hubId ? { current_hub_id: hubId } : {}) },
        lock: { mode: 'pessimistic_write' },
      });

      if (!parcel) {
        throw new NotFoundException(
          hubId ? 'Parcel not found in your hub' : 'Parcel not found',
        );
      }

      const isDeliveryOutcome = UNPROCESSED_DELIVERY_OUTCOMES.includes(parcel.status);
      if (
        parcel.hub_confirmation_status === HubConfirmationStatus.PENDING ||
        (isDeliveryOutcome && !parcel.cod_cleared_at)
      ) {
        throw new BadRequestException(
          'Confirm the rider action before rescheduling the parcel',
        );
      }

      const canReschedule = isDeliveryOutcome ||
        parcel.status === ParcelStatus.RETURNED_TO_HUB ||
        parcel.status === ParcelStatus.IN_HUB ||
        (fromReport && parcel.status !== ParcelStatus.DELIVERED);
      if (!canReschedule) {
        throw new BadRequestException(
          `Cannot reschedule parcel. Current status: ${parcel.status}`,
        );
      }

      if (parcel.is_return_parcel || parcel.invoice_id || await manager.existsBy(Parcel, {
        original_parcel_id: parcel.id,
        is_return_parcel: true,
      })) {
        throw new BadRequestException('A parcel with a return journey or invoice cannot be rescheduled');
      }

      // Cash confirmation counts the rider's reschedule attempt.
      parcel.status = ParcelStatus.DELIVERY_RESCHEDULED;
      parcel.assigned_rider_id = null;
      parcel.assigned_at = null;
      parcel.rider_accepted_at = null;
      parcel.out_for_delivery_at = null;

      await manager.save(Parcel, parcel);

      this.logger.log(
        `[RESCHEDULE DELIVERY] Parcel: ${parcel.tracking_number}, Hub: ${hubId}`,
      );

      return parcel;
    });
  }

  /**
   * Bulk mark parcels as DELIVERY_RESCHEDULED
   */
  async bulkMarkAsRescheduled(
    parcelIds: string[],
    hubId: string | null,
  ): Promise<{
    success: number;
    failed: number;
    results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
    }>;
  }> {
    const results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
    }> = [];
    let successCount = 0;
    let failedCount = 0;

    for (const parcelId of parcelIds) {
      try {
        const parcel = await this.markAsRescheduled(parcelId, hubId);

        results.push({
          parcel_id: parcelId,
          parcel_tx_id: parcel.parcel_tx_id,
          tracking_number: parcel.tracking_number,
          success: true,
        });
        successCount++;
      } catch (error: any) {
        results.push({
          parcel_id: parcelId,
          success: false,
          error: error.message || 'Unknown error',
        });
        failedCount++;
      }
    }

    this.logger.log(
      `[BULK RESCHEDULE DELIVERY] Hub: ${hubId}, Success: ${successCount}, Failed: ${failedCount}`,
    );

    return {
      success: successCount,
      failed: failedCount,
      results,
    };
  }

  /**
   * Generate tracking number for return parcel
   * Format: RTN-{original_tracking}-{sequence}
   */
  private async generateReturnTrackingNumber(
    originalTracking: string,
  ): Promise<string> {
    if (originalTracking.startsWith('RTN-')) {
      const sequenceMatch = originalTracking.match(/-R(\d+)$/);
      const currentSequence = sequenceMatch ? Number(sequenceMatch[1]) : 1;
      const baseTracking = sequenceMatch
        ? originalTracking.slice(0, -sequenceMatch[0].length)
        : originalTracking;
      const suffix = `-R${currentSequence + 1}`;
      return this.fitReturnTrackingNumber(`${baseTracking}${suffix}`, suffix);
    }

    return this.fitReturnTrackingNumber(`RTN-${originalTracking}`);
  }

  private fitReturnTrackingNumber(value: string, suffix = ''): string {
    if (value.length <= 50) return value;

    const hash = createHash('sha256').update(value).digest('hex').slice(0, 8);
    const valueWithoutSuffix = suffix ? value.slice(0, -suffix.length) : value;
    const prefixLength = 50 - hash.length - suffix.length - 1;
    return `${valueWithoutSuffix.slice(0, prefixLength)}-${hash}${suffix}`;
  }

  /**
   * Hub Manager prepares rescheduled parcel for redelivery
   * Resets parcel to IN_HUB so it can be assigned to rider again
   */
  async prepareForRedelivery(parcelId: string, hubId: string) {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId, current_hub_id: hubId },
    });

    if (!parcel) {
      throw new NotFoundException('Parcel not found in your hub');
    }
    if (parcel.hub_confirmation_status === HubConfirmationStatus.PENDING) {
      throw new BadRequestException(
        'Confirm the rider action before preparing redelivery',
      );
    }

    if (parcel.status !== ParcelStatus.DELIVERY_RESCHEDULED) {
      throw new BadRequestException(
        `Parcel is not rescheduled. Current status: ${parcel.status}`,
      );
    }

    // Reset to IN_HUB for reassignment
    parcel.status = ParcelStatus.IN_HUB;
    parcel.assigned_rider_id = null;
    parcel.assigned_at = null;
    parcel.rider_accepted_at = null;
    parcel.out_for_delivery_at = null;
    parcel.tracking_context = {
      actor_type: ParcelTrackingActorType.HUB,
      actor_id: hubId,
      source: 'REDELIVERY',
      event_type: ParcelTrackingEventType.REDELIVERY_PREPARED,
      title: 'Prepared for redelivery',
      description:
        'The parcel returned to the hub queue for another delivery attempt.',
    };

    await this.parcelRepository.save(parcel);

    this.logger.log(
      `[PREPARE REDELIVERY] Parcel: ${parcel.tracking_number}, Hub: ${hubId}`,
    );

    return parcel;
  }

  private async findAvailableStatuses(query: SelectQueryBuilder<Parcel>) {
    const rows = await query.clone().select('parcel.status', 'status').distinct(true)
      .orderBy('status', 'ASC').getRawMany<{ status: ParcelStatus }>();
    return rows.map(({ status }) => status);
  }

  private applyParcelListFilters(
    queryBuilder: SelectQueryBuilder<Parcel>,
    filters: ParcelListFilterOptions,
  ) {
    const {
      search,
      merchantId,
      storeId,
      customerName,
      customerPhone,
      merchantName,
      area,
      minAmount,
      maxAmount,
      deliveryType,
      paymentStatus,
      includeLinkedReturnInSearch,
      includeOutcomeDetailsInSearch,
    } = filters;

    if (merchantId) {
      queryBuilder.andWhere('parcel.merchant_id = :merchantId', { merchantId });
    }

    if (storeId) {
      queryBuilder.andWhere('parcel.store_id = :storeId', { storeId });
    }

    if (customerName?.trim()) {
      queryBuilder.andWhere('parcel.customer_name ILIKE :customerName', {
        customerName: `%${customerName.trim()}%`,
      });
    }

    if (customerPhone?.trim()) {
      queryBuilder.andWhere('parcel.customer_phone ILIKE :customerPhone', {
        customerPhone: `%${customerPhone.trim()}%`,
      });
    }

    if (merchantName?.trim()) {
      queryBuilder.andWhere('merchantUser.full_name ILIKE :merchantName', {
        merchantName: `%${merchantName.trim()}%`,
      });
    }

    if (area?.trim()) {
      queryBuilder.andWhere(
        `(coverageArea.area ILIKE :area OR coverageArea.zone ILIKE :area OR coverageArea.city ILIKE :area OR parcel.delivery_area ILIKE :area)`,
        {
          area: `%${area.trim()}%`,
        },
      );
    }

    if (minAmount !== undefined) {
      queryBuilder.andWhere(
        'COALESCE(parcel.cod_amount, parcel.product_price, parcel.total_charge, 0) >= :minAmount',
        { minAmount },
      );
    }

    if (maxAmount !== undefined) {
      queryBuilder.andWhere(
        'COALESCE(parcel.cod_amount, parcel.product_price, parcel.total_charge, 0) <= :maxAmount',
        { maxAmount },
      );
    }

    if (deliveryType !== undefined) {
      queryBuilder.andWhere('parcel.delivery_type = :deliveryType', {
        deliveryType,
      });
    }

    if (paymentStatus) {
      queryBuilder.andWhere('parcel.payment_status = :paymentStatus', {
        paymentStatus,
      });
    }

    if (search?.trim()) {
      const keyword = `%${search.trim()}%`;
      queryBuilder.andWhere(
        `(
          CAST(parcel.id AS TEXT) ILIKE :keyword OR
          parcel.tracking_number ILIKE :keyword OR
          parcel.parcel_tx_id ILIKE :keyword OR
          parcel.merchant_order_id ILIKE :keyword OR
          parcel.customer_name ILIKE :keyword OR
          parcel.customer_phone ILIKE :keyword OR
          merchantUser.full_name ILIKE :keyword OR
          store.business_name ILIKE :keyword OR
          coverageArea.area ILIKE :keyword OR
          coverageArea.zone ILIKE :keyword OR
          coverageArea.city ILIKE :keyword OR
          parcel.delivery_area ILIKE :keyword
          ${includeOutcomeDetailsInSearch ? `
          OR parcel.customer_address ILIKE :keyword
          OR parcel.return_reason ILIKE :keyword
          OR merchantUser.phone ILIKE :keyword
          OR storeMerchantUser.full_name ILIKE :keyword
          OR storeMerchantUser.phone ILIKE :keyword
          ` : ''}
          ${includeLinkedReturnInSearch ? `
          OR linkedReturn.tracking_number ILIKE :keyword
          OR linkedReturn.parcel_tx_id ILIKE :keyword
          ` : ''}
        )`,
        { keyword },
      );
    }
  }

  private applyParcelListSorting(
    queryBuilder: SelectQueryBuilder<Parcel>,
    sortBy: string = 'created_at',
    order: 'ASC' | 'DESC' = 'DESC',
    fallbackSort: string = 'parcel.created_at',
  ) {
    const sortFieldMap: Record<string, string> = {
      created_at: 'parcel.created_at',
      updated_at: 'parcel.updated_at',
      transferred_at: 'parcel.transferred_at',
      delivered_at: 'parcel.delivered_at',
      tracking_number: 'parcel.tracking_number',
      tracking: 'parcel.tracking_number',
      parcel_tx_id: 'parcel.parcel_tx_id',
      customer_name: 'parcel.customer_name',
      customer: 'parcel.customer_name',
      customer_phone: 'parcel.customer_phone',
      merchant_name: 'merchantUser.full_name',
      merchant: 'merchantUser.full_name',
      store_name: 'store.business_name',
      area: 'COALESCE(coverageArea.area, parcel.delivery_area)',
      zone: 'coverageArea.zone',
      city: 'coverageArea.city',
      status: 'parcel.status',
      cod_amount: 'parcel.cod_amount',
      product_price: 'parcel.product_price',
      total_charge: 'parcel.total_charge',
      charge: 'parcel.total_charge',
      price: 'COALESCE(parcel.cod_amount, parcel.product_price, 0)',
      merchant_price: 'COALESCE(parcel.cod_amount, parcel.product_price, 0)',
    };

    const normalizedSortBy = (sortBy || '').trim().toLowerCase();
    const safeSortBy =
      sortFieldMap[normalizedSortBy] ||
      sortFieldMap['created_at'] ||
      fallbackSort;
    const safeOrder: 'ASC' | 'DESC' = order === 'ASC' ? 'ASC' : 'DESC';

    queryBuilder.orderBy(safeSortBy, safeOrder);
  }

  /**
   * Helper: Calculate age display string
   * Converts time difference to human-readable format: "2 days 3h 15m"
   */
  private calculateAge(date: Date): string {
    const now = new Date();
    const diff = now.getTime() - new Date(date).getTime();

    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));

    const parts: string[] = [];
    if (days > 0) parts.push(`${days} day${days > 1 ? 's' : ''}`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0 || parts.length === 0) parts.push(`${minutes}m`);

    return parts.join(' ');
  }

  /**
   * Helper: Transform parcel to delivery outcome item format
   */
  private async getMerchantStoresMap(
    parcels: Parcel[],
  ): Promise<Map<string, MerchantStoreWithCoverage[]>> {
    const merchantIds = Array.from(
      new Set(
        parcels
          .map(
            (parcel) =>
              parcel.merchant?.id ||
              parcel.store?.merchant_id ||
              parcel.merchant_id,
          )
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (merchantIds.length === 0) {
      return new Map();
    }

    const stores: MerchantStoreWithCoverage[] = await this.storeRepository.find(
      {
        where: { merchant_id: In(merchantIds) },
        order: { is_default: 'DESC', created_at: 'ASC' },
      },
    );
    const coverageWhere = stores
      .filter(
        (store) =>
          store.carrybee_city_id !== null &&
          store.carrybee_zone_id !== null &&
          store.carrybee_area_id !== null,
      )
      .map((store) => ({
        city_id: store.carrybee_city_id as number,
        zone_id: store.carrybee_zone_id as number,
        area_id: store.carrybee_area_id as number,
      }));
    const coverageAreas =
      coverageWhere.length > 0
        ? await this.coverageAreaRepository.find({ where: coverageWhere })
        : [];
    const coverageByLocation = new Map(
      coverageAreas.map((coverage) => [
        `${coverage.city_id}:${coverage.zone_id}:${coverage.area_id}`,
        coverage,
      ]),
    );
    const storesByMerchant = new Map<string, MerchantStoreWithCoverage[]>();

    for (const store of stores) {
      store.merchant_coverage_area = coverageByLocation.get(
        `${store.carrybee_city_id}:${store.carrybee_zone_id}:${store.carrybee_area_id}`,
      );
      const merchantStores = storesByMerchant.get(store.merchant_id) || [];
      merchantStores.push(store);
      storesByMerchant.set(store.merchant_id, merchantStores);
    }

    return storesByMerchant;
  }

  private toDeliveryOutcomeItem(
    parcel: Parcel,
    merchantStoresMap: Map<string, MerchantStoreWithCoverage[]> = new Map(),
    destinationType: 'CUSTOMER' | 'MERCHANT' = 'CUSTOMER',
  ) {
    const merchant = parcel.merchant || parcel.store?.merchant;
    const merchantId =
      merchant?.id || parcel.store?.merchant_id || parcel.merchant_id;
    const merchantStores: MerchantStoreWithCoverage[] =
      merchantStoresMap.get(merchantId) ||
      (parcel.store ? [parcel.store as MerchantStoreWithCoverage] : []);
    const defaultStore =
      merchantStores.find((store) => store.is_default) ||
      (parcel.store as MerchantStoreWithCoverage | null) ||
      merchantStores[0] ||
      null;
    const merchantCoverageArea = defaultStore?.merchant_coverage_area;
    const coverageArea = parcel.delivery_coverage_area;
    const customerZone = coverageArea
      ? {
          id: coverageArea.zone_id,
          name: coverageArea.zone,
          area_id: coverageArea.area_id,
          area_name: coverageArea.area,
          city_id: coverageArea.city_id,
          city_name: coverageArea.city,
          pricing_zone: this.determinePricingZone(coverageArea),
        }
      : null;
    const merchantZone = defaultStore
      ? {
          id: defaultStore.carrybee_zone_id,
          name:
            merchantCoverageArea?.zone ||
            defaultStore.area ||
            defaultStore.thana ||
            null,
          area_id: defaultStore.carrybee_area_id,
          area_name: merchantCoverageArea?.area || defaultStore.area,
          city_id: defaultStore.carrybee_city_id,
          city_name: merchantCoverageArea?.city || defaultStore.district,
          pricing_zone: null,
        }
      : null;
    const zone = destinationType === 'MERCHANT' ? merchantZone : customerZone;
    const destination =
      destinationType === 'MERCHANT'
        ? defaultStore?.business_address || merchant?.full_address || null
        : parcel.customer_address;
    const merchantName =
      defaultStore?.business_name || merchant?.user?.full_name || 'N/A';
    const merchantPhone =
      defaultStore?.phone_number || merchant?.user?.phone || 'N/A';
    const merchantImage = merchant?.merchant_profile?.profile_img_url || null;
    const deliveryCharge = Number(parcel.delivery_charge) || 0;
    const codCharge = Number(parcel.cod_charge) || 0;
    const weightCharge = Number(parcel.weight_charge) || 0;
    const totalCharge = Number(parcel.total_charge) || 0;
    const discount = Math.max(
      0,
      Math.round(
        (deliveryCharge + codCharge + weightCharge - totalCharge) * 100,
      ) / 100,
    );

    const actionStatus = riderCashAction(parcel);
    const canConfirm = canConfirmRiderCash(parcel);

    return {
      ...toParcelListItem(parcel),
      parcel_id: parcel.id,
      parcel_tx_id: parcel.parcel_tx_id || null,
      tracking_number: parcel.tracking_number,
      status: parcel.status,
      action_status: actionStatus,
      can_confirm: canConfirm,
      collectable_amount: canConfirm ? expectedRiderCash(parcel) : 0,
      merchant_amount_status:
        riderCashStatuses.includes(actionStatus) ? 'PENDING' : 'NOT_APPLICABLE',
      reason: parcel.return_reason || null,

      destination,
      zone,
      zone_display: zone
        ? [zone.area_name, zone.name].filter(Boolean).join(', ')
        : null,
      merchant_name: merchantName,
      merchant_phone: merchantPhone,
      merchant_image: merchantImage,
      merchant: {
        id: merchantId,
        name: merchantName,
        phone: merchantPhone,
        image: merchantImage,
        stores: merchantStores.map((store) => ({
          id: store.id,
          name: store.business_name,
          phone: store.phone_number,
          address: store.business_address,
          is_default: store.is_default,
          zone: {
            id: store.carrybee_zone_id,
            name:
              store.merchant_coverage_area?.zone ||
              store.area ||
              store.thana ||
              null,
            area_id: store.carrybee_area_id,
            area_name: store.merchant_coverage_area?.area || store.area,
            city_id: store.carrybee_city_id,
            city_name: store.merchant_coverage_area?.city || store.district,
          },
        })),
      },

      store: {
        id: defaultStore?.id || null,
        name: merchantName,
        phone: merchantPhone,
        address: defaultStore?.business_address || null,
        is_default: defaultStore?.is_default || false,
      },

      charges: {
        cod_amount: Number(parcel.cod_amount) || 0,
        delivery_charge: deliveryCharge,
        cod_charge: codCharge,
        weight_charge: weightCharge,
        discount,
        return_charge: Number(parcel.return_charge) || 0,
        total_charge: totalCharge,
      },
      cod_breakdown: {
        cod_amount: Number(parcel.cod_amount) || 0,
        cod_collected_amount: Number(parcel.cod_collected_amount) || 0,
        delivery_charge: deliveryCharge,
        cod_charge: codCharge,
        weight_charge: weightCharge,
        discount,
        return_charge: Number(parcel.return_charge) || 0,
        total_charge: totalCharge,
      },

      age: {
        display: this.calculateAge(parcel.created_at),
        total_age: this.calculateAge(parcel.created_at),
        created_at: parcel.created_at,
        updated_at: parcel.updated_at,
      },
      last_updated: parcel.updated_at,
    };
  }

  async getBulkSuggestions(
    items: BulkOrderItemDto[],
    merchantId: string,
  ): Promise<SuggestionResult[]> {
    const storeIds = Array.from(
      new Set(
        items
          .map((item) => item.store_id)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const stores =
      storeIds.length === 0
        ? []
        : await this.storeRepository.find({
            where: { id: In(storeIds), merchant_id: merchantId },
          });
    const storesById = new Map(stores.map((store) => [store.id, store]));

    const confirmedCoverageIds = Array.from(
      new Set(
        items
          .map((item) => item.delivery_coverage_area_id)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const confirmedCoverageAreas =
      confirmedCoverageIds.length === 0
        ? []
        : await this.coverageAreaRepository.find({
            where: { id: In(confirmedCoverageIds) },
          });
    const confirmedCoverageById = new Map(
      confirmedCoverageAreas.map((area) => [area.id, area]),
    );

    const addressInputs: SuggestAddressDto[] = items.map((item) => ({
      address: item.address?.trim() || item.customer_address,
      fixedAddress: item.fixedAddress,
      addressStatus: item.addressStatus,
      confidence: item.confidence,
      barikoiScore: item.barikoiScore,
      city: item.city,
      area: item.area,
      subArea: item.subArea,
      thana: item.thana,
    }));
    const predictions =
      await this.coverageAreasService.suggestAreas(addressInputs);

    const results: SuggestionResult[] = [];
    const pricingConcurrency = 20;

    for (let offset = 0; offset < items.length; offset += pricingConcurrency) {
      const chunk = items.slice(offset, offset + pricingConcurrency);
      const chunkResults = await Promise.all(
        chunk.map(async (item, chunkIndex): Promise<SuggestionResult> => {
          const index = offset + chunkIndex;
          const result: SuggestionResult = {
            original_row: item,
            row_id: item.row_id,
            status: 'FAILED',
          };

          try {
            if (
              !item.customer_phone ||
              !item.customer_name ||
              !item.customer_address
            ) {
              throw new Error(
                'Missing mandatory fields (phone, name, delivery address).',
              );
            }

            if (!/^01[0-9]{9}$/.test(item.customer_phone)) {
              throw new Error(
                'Customer phone must be a valid Bangladesh number (01XXXXXXXXX).',
              );
            }

            const store = item.store_id
              ? storesById.get(item.store_id) || null
              : null;
            if (item.store_id && !store) {
              throw new Error(
                'Store not found or does not belong to this merchant.',
              );
            }
            if (store && store.status !== StoreStatus.APPROVED) {
              throw new Error(
                `Store must be APPROVED to create parcels. Current status: ${store.status}`,
              );
            }
            if (
              !item.delivery_area?.trim() &&
              !store?.business_address?.trim()
            ) {
              throw new Error(
                'Pickup address is required when no store address is available.',
              );
            }

            let prediction: AddressPrediction | null = predictions[index];
            if (item.delivery_coverage_area_id) {
              const confirmedArea = confirmedCoverageById.get(
                item.delivery_coverage_area_id,
              );
              if (!confirmedArea) {
                throw new Error(
                  'The supplied delivery coverage area was not found.',
                );
              }
              prediction = {
                division: confirmedArea.division,
                city: confirmedArea.city,
                city_id: confirmedArea.city_id,
                zone: confirmedArea.zone,
                zone_id: confirmedArea.zone_id,
                area: confirmedArea.area,
                area_id: confirmedArea.area_id,
                coverage_area_uuid: confirmedArea.id,
                inside_dhaka_flag: confirmedArea.inside_dhaka_flag,
                match_level: 'AREA',
                confidence: 1,
              };
            }

            if (!prediction) {
              throw new Error(
                'No suitable coverage area found from customer address.',
              );
            }

            result.suggested_division = prediction.division;
            result.suggested_city = prediction.city;
            result.suggested_city_id = prediction.city_id;
            result.suggested_zone = prediction.zone;
            result.suggested_zone_id = prediction.zone_id;
            result.suggested_area = prediction.area;
            result.suggested_carrybee_area_id = prediction.area_id;
            result.suggested_area_id =
              prediction.coverage_area_uuid ?? undefined;
            result.coverage_area_uuid = prediction.coverage_area_uuid;
            result.inside_dhaka_flag = prediction.inside_dhaka_flag;
            result.match_level = prediction.match_level;
            result.confidence = prediction.confidence;

            if (!prediction.coverage_area_uuid) {
              result.status = 'RESOLVED';
              result.error = `Address matched only to ${prediction.match_level}. Select a recipient area before confirming.`;
              return result;
            }

            const weight = this.parseRawNumeric(item.product_weight_raw);
            const price = this.parseRawNumeric(item.product_price_raw);
            // Match the normal parcel-entry rule: any positive collect amount is COD.
            const isCod = price > 0;
            const codAmount = isCod ? price : 0;
            const charges = await this.calculateCharges(
              item.store_id || null,
              prediction.coverage_area_uuid,
              weight,
              isCod,
              codAmount,
            );

            result.total_charge = charges.total_charge;
            result.delivery_charge = charges.delivery_charge;
            result.weight_charge = charges.weight_charge;
            result.cod_charge = charges.cod_charge;
            result.discount = charges.discount;
            result.receivable_amount = charges.receivable_amount;
            result.status = 'SUCCESS';
          } catch (error: any) {
            if (!result.error) {
              result.error = `Processing Error: ${error.message || 'Unknown error'}`;
            }
            result.status = 'FAILED';
          }

          return result;
        }),
      );
      results.push(...chunkResults);
    }

    return results;
  }

  /**
   * Resolve spreadsheet rows and create every valid parcel through the normal
   * single-parcel creation path. Invalid rows are reported without preventing
   * other rows in the same file from being created.
   */
  getApprovedBulkOrderStores(merchantId: string) {
    return this.storeRepository.find({
      where: { merchant_id: merchantId, status: StoreStatus.APPROVED },
      select: { id: true, business_name: true },
      order: { business_name: 'ASC', id: 'ASC' },
    });
  }

  async bulkImportRows(
    rows: ParsedBulkImportRow[],
    userId: string,
    merchantId: string,
  ): Promise<{
    summary: { total: number; success: number; failed: number };
    results: BulkImportRowResult[];
  }> {
    const items = rows.map((row) => ({ ...row.item }));
    const storeIds = Array.from(
      new Set(
        items
          .map((item) => item.store_id)
          .filter((storeId): storeId is string => Boolean(storeId)),
      ),
    );

    if (storeIds.length > 0) {
      const stores = await this.storeRepository.find({
        where: { id: In(storeIds), merchant_id: merchantId },
      });
      const storesById = new Map(stores.map((store) => [store.id, store]));

      for (const item of items) {
        if (!item.delivery_area && item.store_id) {
          item.delivery_area =
            storesById.get(item.store_id)?.business_address || '';
        }
      }
    }

    const suggestions = await this.getBulkSuggestions(items, merchantId);
    const results = new Array<BulkImportRowResult | undefined>(rows.length);
    const readyItems: BulkOrderItemDto[] = [];
    const readyIndexes: number[] = [];

    suggestions.forEach((suggestion, index) => {
      if (suggestion.status !== 'SUCCESS' || !suggestion.suggested_area_id) {
        results[index] = {
          row_number: rows[index].row_number,
          merchant_order_id: items[index].merchant_order_id,
          success: false,
          error:
            suggestion.error ||
            'The row could not be resolved to a delivery coverage area.',
        };
        return;
      }

      readyItems.push({
        ...items[index],
        delivery_coverage_area_id: suggestion.suggested_area_id,
      });
      readyIndexes.push(index);
    });

    if (readyItems.length > 0) {
      const creation = await this.bulkCreateConfirmedBatch(
        readyItems,
        userId,
        merchantId,
      );

      creation.results.forEach((creationResult, readyIndex) => {
        const originalIndex = readyIndexes[readyIndex];
        results[originalIndex] = {
          row_number: rows[originalIndex].row_number,
          merchant_order_id: items[originalIndex].merchant_order_id,
          ...creationResult,
        };
      });
    }

    const finalizedResults = results.filter(
      (result): result is BulkImportRowResult => Boolean(result),
    );
    const success = finalizedResults.filter((result) => result.success).length;

    return {
      summary: {
        total: rows.length,
        success,
        failed: rows.length - success,
      },
      results: finalizedResults,
    };
  }

  /**
   * Creates parcels from user-confirmed data (called by /bulk-create).
   */
  async bulkCreateConfirmedBatch(
    items: BulkOrderItemDto[],
    userId: string,
    merchantId: string,
  ): Promise<{
    summary: { total: number; success: number; failed: number };
    results: ParcelCreationResult[];
  }> {
    const creationResults: ParcelCreationResult[] = [];
    let successCount = 0;
    const totalRows = items.length;

    const storeIds = Array.from(
      new Set(
        items
          .map((item) => item.store_id)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const stores =
      storeIds.length === 0
        ? []
        : await this.storeRepository.find({
            where: { id: In(storeIds), merchant_id: merchantId },
          });
    const storesById = new Map(stores.map((store) => [store.id, store]));

    for (const item of items) {
      try {
        // 1. Final Validation & Mapping
        if (!item.delivery_coverage_area_id) {
          throw new Error('Missing confirmed delivery_coverage_area_id.');
        }

        const weight = this.parseRawNumeric(item.product_weight_raw);
        const price = this.parseRawNumeric(item.product_price_raw);
        const isCod = price > 0;
        const isExchange = item.is_exchange_raw?.toUpperCase() === 'TRUE';
        const codAmount = isCod ? price : 0;
        const parcelType = item.parcel_type_raw
          ? parseInt(item.parcel_type_raw, 10)
          : undefined;
        const deliveryType = item.delivery_type_raw
          ? parseInt(item.delivery_type_raw, 10)
          : undefined;
        const store = item.store_id
          ? storesById.get(item.store_id) || null
          : null;

        if (item.store_id && !store) {
          throw new Error(
            'Store not found or does not belong to this merchant.',
          );
        }

        if (parcelType !== undefined && ![1, 2, 3].includes(parcelType)) {
          throw new Error('Parcel type must be 1, 2, or 3.');
        }
        if (deliveryType !== undefined && ![1, 2, 3].includes(deliveryType)) {
          throw new Error('Delivery type must be 1, 2, or 3.');
        }

        // 2. Map to CreateParcelDto
        const createDto: CreateParcelDto = {
          // Required fields
          delivery_coverage_area_id: item.delivery_coverage_area_id,
          customer_name: item.customer_name,
          customer_phone: item.customer_phone,
          customer_secondary_phone: item.customer_secondary_phone || undefined,
          customer_address: item.customer_address,
          delivery_area:
            item.delivery_area?.trim() || store?.business_address?.trim() || '',

          // Numerics
          product_weight: weight,
          product_price: price,
          is_cod: isCod,
          cod_amount: codAmount,

          // Optional fields (Mapping null/empty string to undefined)
          store_id: item.store_id ?? undefined,
          merchant_order_id: item.merchant_order_id ?? undefined,
          product_description: item.product_description || undefined,
          parcel_type: parcelType,
          delivery_type: deliveryType,
          is_exchange: isExchange,
          special_instructions: item.special_instructions ?? undefined,
        } as CreateParcelDto;

        // 3. Create the parcel using the existing core logic
        // userId is the user ID from users table, merchantId is the merchant entity ID
        const newParcel = await this.create(createDto, userId, merchantId);
        successCount++;

        creationResults.push({
          success: true,
          row_id: item.row_id,
          tracking: newParcel.tracking_number,
        });
      } catch (error: any) {
        // Failsafe: Catch any validation or DB errors during final creation
        creationResults.push({
          success: false,
          row_id: item.row_id,
          error: `Creation failed: ${error.message}`,
        });
      }
    }

    return {
      summary: {
        total: totalRows,
        success: successCount,
        failed: totalRows - successCount,
      },
      results: creationResults,
    };
  }

  /**
   * Get Parcel Reports with filters
   */
  async getParcelReports(
    hubId: string | null,
    query: ParcelReportQueryDto,
  ): Promise<{ data: any[]; total: number }> {
    const { search, issue_type, page = '1', limit = '10' } = query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const qb = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant') // merchant is User entity
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.store', 'store') // Join Store for business_name
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.assignedRider', 'rider')
      .leftJoinAndSelect('rider.user', 'riderUser')
      .where('parcel.issue_type IS NOT NULL') // Only fetch parcels with issues
      .andWhere('parcel.is_issue_resolved = :resolved', { resolved: false });

    if (hubId) {
      qb.andWhere('parcel.current_hub_id = :hubId', { hubId });
    }

    // 1. Search by Parcel ID or Customer Name
    if (search) {
      qb.andWhere(
        '(parcel.tracking_number ILIKE :search OR parcel.customer_name ILIKE :search OR merchantUser.full_name ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    // 2. Filter by Report Type
    if (issue_type) {
      qb.andWhere('parcel.issue_type = :issueType', { issueType: issue_type });
    }

    qb.orderBy('parcel.issue_reported_at', 'DESC')
      .skip(skip)
      .take(parseInt(limit));

    const [parcels, total] = await qb.getManyAndCount();

    // Map to the format shown in screenshot
    const data = parcels.map((p) => ({
      id: p.id,
      parcel_tx_id: p.parcel_tx_id,
      tracking_number: p.tracking_number,
      customer: {
        name: p.customer_name,
        phone: p.customer_phone,
        address: p.customer_address,
      },
      merchant: {
        name: p.merchant?.user?.full_name,
        company: p.store?.business_name,
        phone: p.merchant?.user?.phone,
      },
      zone: p.delivery_area || 'N/A',
      reported_by: {
        name: p.assignedRider?.user?.full_name || 'Unknown',
        phone: p.assignedRider?.user?.phone || null,
        photo: p.assignedRider?.photo || null,
      },
      report: {
        type: p.issue_type,
        reason: p.issue_description,
        reported_at: p.issue_reported_at,
        updated_at: p.updated_at,
      },
    }));

    return { data, total };
  }

  /**
   * Get Single Parcel Report by ID
   */
  async getParcelReportById(hubId: string | null, parcelId: string) {
    const where: any = { id: parcelId };
    if (hubId) {
      where.current_hub_id = hubId;
    }

    const parcel = await this.parcelRepository.findOne({
      where,
      relations: [
        'merchant', // User entity
        'merchant.user',
        'store', // Store entity (for business name)
        'customer',
        'assignedRider',
        'assignedRider.user',
      ],
    });

    if (!parcel) {
      throw new NotFoundException('Parcel report not found');
    }

    // Return the consistent report structure
    return {
      id: parcel.id,
      parcel_tx_id: parcel.parcel_tx_id,
      tracking_number: parcel.tracking_number,
      status: parcel.status, // Included status
      customer: {
        name: parcel.customer_name,
        phone: parcel.customer_phone,
        address: parcel.customer_address,
      },
      merchant: {
        name: parcel.merchant?.user?.full_name,
        company: parcel.store?.business_name,
        phone: parcel.merchant?.user?.phone,
      },
      zone: parcel.delivery_area || 'N/A',
      reported_by: {
        name: parcel.assignedRider?.user?.full_name || 'Unknown',
        phone: parcel.assignedRider?.user?.phone || null,
        photo: parcel.assignedRider?.photo || null,
      },
      report: {
        type: parcel.issue_type,
        reason: parcel.issue_description,
        reported_at: parcel.issue_reported_at,
        updated_at: parcel.updated_at,
        is_resolved: parcel.is_issue_resolved,
      },
    };
  }

  /**
   * Resolve a single report
   */
  async resolveReport(
    parcelId: string,
    dto: ResolveReportDto,
    hubId: string | null,
  ) {
    const where: any = { id: parcelId };
    if (hubId) {
      where.current_hub_id = hubId;
    }

    const parcel = await this.parcelRepository.findOne({
      where,
    });
    if (!parcel) throw new NotFoundException('Parcel not found');

    if (parcel.is_issue_resolved) {
      throw new BadRequestException('This parcel report is already resolved');
    }

    if (dto.action_status === ParcelStatus.RETURN_TO_MERCHANT) {
      await this.markReturnToMerchant(parcel.id, hubId);
      await this.parcelRepository.update(parcel.id, { is_issue_resolved: true });
      return { ...parcel, is_issue_resolved: true };
    } else if (dto.action_status === ParcelStatus.DELIVERY_RESCHEDULED) {
      if (parcel.hub_confirmation_status === HubConfirmationStatus.PENDING) {
        throw new BadRequestException(
          'Confirm the rider action before rescheduling the parcel',
        );
      }
      await this.markAsRescheduled(parcel.id, hubId, true);
    } else {
      parcel.status = dto.action_status;
      await this.parcelRepository.save(parcel);
    }

    // Finalize report resolution
    const updatedParcel = await this.parcelRepository.findOne({
      where: { id: parcelId },
    });
    if (updatedParcel) {
      updatedParcel.is_issue_resolved = true;
      return await this.parcelRepository.save(updatedParcel);
    }
    return parcel;
  }

  /**
   * Bulk Resolve
   */
  async bulkResolveReports(dto: BulkResolveReportDto, hubId: string | null) {
    const results: Array<{
      parcel_id: string;
      success: boolean;
      message: string;
    }> = [];

    // Fetch all requested parcels to check their state
    const where: any = {
      id: In(dto.parcel_ids),
    };

    if (hubId) {
      where.current_hub_id = hubId;
    }

    const parcels = await this.parcelRepository.find({
      where,
    });

    for (const id of dto.parcel_ids) {
      const parcel = parcels.find((p) => p.id === id);

      if (!parcel) {
        results.push({
          parcel_id: id,
          success: false,
          message: 'Parcel not found in your hub',
        });
        continue;
      }

      if (parcel.is_issue_resolved) {
        results.push({
          parcel_id: id,
          success: false,
          message: 'Report is already resolved',
        });
        continue;
      }

      try {
        if (dto.action_status === ParcelStatus.RETURN_TO_MERCHANT) {
          await this.markReturnToMerchant(parcel.id, hubId);
          await this.parcelRepository.update(parcel.id, { is_issue_resolved: true });
        } else if (dto.action_status === ParcelStatus.DELIVERY_RESCHEDULED) {
          if (parcel.hub_confirmation_status === HubConfirmationStatus.PENDING) {
            throw new BadRequestException(
              'Confirm the rider action before rescheduling the parcel',
            );
          }
          await this.markAsRescheduled(parcel.id, hubId, true);
        } else {
          parcel.status = dto.action_status;
          await this.parcelRepository.save(parcel);
        }

        // Finalize report resolution
        if (dto.action_status !== ParcelStatus.RETURN_TO_MERCHANT) {
          parcel.is_issue_resolved = true;
          await this.parcelRepository.save(parcel);
        }

        results.push({
          parcel_id: id,
          success: true,
          message: 'Resolved successfully',
        });
      } catch (e: any) {
        results.push({
          parcel_id: id,
          success: false,
          message: e.message || 'Unknown error',
        });
      }
    }

    const successCount = results.filter((r) => r.success).length;
    return {
      results,
      success_count: successCount,
      failed_count: dto.parcel_ids.length - successCount,
    };
  }

  /**
   * Delete (Clear) a resolved report from a parcel
   */
  async deleteResolvedReport(parcelId: string, hubId: string | null) {
    const where: any = { id: parcelId };
    if (hubId) {
      where.current_hub_id = hubId;
    }

    const parcel = await this.parcelRepository.findOne({ where });
    if (!parcel) {
      throw new NotFoundException('Parcel not found');
    }

    if (!parcel.is_issue_resolved) {
      throw new BadRequestException(
        'Cannot delete an unresolved report. Please resolve it first.',
      );
    }

    // Clear the issue fields to effectively 'delete' the report from the parcel
    parcel.issue_type = null as any; // Typeorm accepts null if nullable, assuming it is nullable
    parcel.issue_description = null;
    parcel.issue_reported_at = null;
    parcel.is_issue_resolved = false; // Reset to false since there's no issue anymore
    parcel.admin_notes = null;

    return await this.parcelRepository.save(parcel);
  }

  /**
   * Recalculate parcel charges from the actual received weight.
   * Hub managers use this while the parcel is in their receipt queue.
   * The current store-specific pricing (or admin defaults) is reapplied to the
   * delivery, weight, COD, discount, total, and receivable amounts.
   */
  async updateHubCharges(
    parcelId: string,
    dto: UpdateParcelChargesDto,
    role: UserRole,
    hubId: string | null,
  ): Promise<Parcel> {
    const parcel = await this.parcelRepository.findOne({
      where: { id: parcelId },
      relations: ['store'],
    });

    if (!parcel) {
      throw new NotFoundException(`Parcel with ID ${parcelId} not found`);
    }

    // Hub Manager Ownership Check
    if (role !== UserRole.ADMIN) {
      // Allow if:
      // 1. Physically at this hub (current_hub_id)
      // 2. Logically belongs to this hub (store.hub_id)
      const isPhysicallyAtHub = parcel.current_hub_id === hubId;
      const belongsToHubStore = parcel.store?.hub_id === hubId;

      if (!isPhysicallyAtHub && !belongsToHubStore) {
        throw new ForbiddenException(`This parcel does not belong to your hub`);
      }
    }

    // Status rule for Hub Manager:
    // editable only before parcel is received in hub
    const hubManagerAllowedStatuses = [
      ParcelStatus.PENDING,
      ParcelStatus.PICKED_UP,
      ParcelStatus.OUT_FOR_PICKUP,
      ParcelStatus.IN_TRANSIT,
    ];

    // Status rule for Admin:
    // editable only until rider starts delivery
    const adminAllowedStatuses = [
      ParcelStatus.PENDING,
      ParcelStatus.PICKED_UP,
      ParcelStatus.OUT_FOR_PICKUP,
      ParcelStatus.IN_TRANSIT,
      ParcelStatus.IN_HUB,
      ParcelStatus.ASSIGNED_TO_RIDER,
      ParcelStatus.ASSIGNED_TO_THIRD_PARTY,
    ];

    const allowedStatuses =
      role === UserRole.ADMIN
        ? adminAllowedStatuses
        : hubManagerAllowedStatuses;

    if (!allowedStatuses.includes(parcel.status)) {
      throw new BadRequestException(
        role === UserRole.ADMIN
          ? `Hub/Admin can edit only before rider starts delivery. Current status: ${parcel.status}`
          : `Hub manager can confirm actual weight only before parcel is received. Current status: ${parcel.status}`,
      );
    }

    if (dto.product_weight === undefined) {
      throw new BadRequestException(
        'product_weight is required to recalculate the weight charge',
      );
    }

    // Do not accept stage-specific charge calculations from the UI. The
    // actual weight is the source of truth and uses the same backend pricing
    // rule as merchant entry. An unchanged weight must be a financial no-op.
    const hasWeightChanged =
      Math.abs(dto.product_weight - Number(parcel.product_weight || 0)) > 0.009;
    if (hasWeightChanged) {
      const recalculatedCharges = await this.calculateCharges(
        parcel.store_id || null,
        parcel.delivery_coverage_area_id || null,
        dto.product_weight,
        Number(parcel.cod_amount || 0) > 0,
        Number(parcel.cod_amount || 0),
      );

      parcel.product_weight = dto.product_weight;
      parcel.delivery_charge = recalculatedCharges.delivery_charge;
      parcel.weight_charge = recalculatedCharges.weight_charge;
      parcel.cod_charge = recalculatedCharges.cod_charge;
      parcel.total_charge = recalculatedCharges.total_charge;
      parcel.receivable_amount = recalculatedCharges.receivable_amount;
    }
    parcel.tracking_context = {
      actor_type:
        role === UserRole.ADMIN
          ? ParcelTrackingActorType.ADMIN
          : ParcelTrackingActorType.HUB,
      actor_id: hubId,
      source: 'HUB_CHARGE_UPDATE',
    };

    const updated = await this.parcelRepository.save(parcel);

    this.logger.log(
      `[RECEIVED WEIGHT CONFIRMED] Parcel: ${parcelId}, ` +
        `Delivery: ${updated.delivery_charge}, Weight: ${updated.weight_charge}, ` +
        `COD: ${updated.cod_charge}, Total: ${updated.total_charge}, Receivable: ${updated.receivable_amount}`,
    );

    return updated;
  }

  // ===== RIDER TRANSFER METHODS =====

  /**
   * Get a rider's assigned parcels for the Rider Transfer page (Hub Manager only)
   *
   * Returns parcels with the exact response shape the UI needs:
   * parcel_id, parcel_tx_id, customer_info, additional_notes, area,
   * merchant info, amount breakdown, parcel_age, created_at, last_updated
   */
  async getRiderAssignedParcelsForTransfer(
    riderId: string,
    hubId: string,
    options: {
      page?: number;
      limit?: number;
      search?: string;
      sortBy?: string;
      order?: 'ASC' | 'DESC';
      area?: string;
      merchantId?: string;
      merchantName?: string;
      deliveryType?: any;
      minAmount?: number;
      maxAmount?: number;
      status?: string;
    } = {},
  ): Promise<{
    parcels: any[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    rider: any;
  }> {
    // Validate rider exists and belongs to hub
    const rider = await this.riderRepository.findOne({
      where: { id: riderId },
      relations: ['user', 'hub'],
    });

    if (!rider) {
      throw new NotFoundException('Rider not found');
    }

    if (rider.hub_id !== hubId) {
      throw new BadRequestException('Rider does not belong to your hub');
    }

    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);
    const offset = (page - 1) * limit;
    const sortBy = options.sortBy || 'assigned_at';
    const order = options.order || 'DESC';

    // Active assigned statuses — parcels that are currently "with" the rider
    const activeAssignedStatuses = [ParcelStatus.ASSIGNED_TO_RIDER];

    const queryBuilder = this.parcelRepository
      .createQueryBuilder('parcel')
      .leftJoinAndSelect('parcel.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('parcel.customer', 'customer')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.hub', 'storeHub')
      .leftJoinAndSelect('store.merchant', 'storeMerchant')
      .leftJoinAndSelect('storeMerchant.user', 'storeMerchantUser')
      .leftJoinAndSelect('parcel.assignedRider', 'assignedRider')
      .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
      .leftJoinAndSelect('parcel.delivery_coverage_area', 'coverageArea')
      .leftJoinAndSelect('parcel.currentHub', 'currentHub')
      .leftJoinAndSelect('parcel.originHub', 'originHub')
      .leftJoinAndSelect('parcel.destinationHub', 'destinationHub')
      .where('parcel.assigned_rider_id = :riderId', { riderId });

    // Status filter
    if (options.status) {
      queryBuilder.andWhere('parcel.status = :status', {
        status: options.status,
      });
    } else {
      queryBuilder.andWhere('parcel.status IN (:...statuses)', {
        statuses: activeAssignedStatuses,
      });
    }

    // Search filter
    if (options.search && options.search.trim()) {
      const search = `%${options.search.trim()}%`;
      queryBuilder.andWhere(
        '(parcel.tracking_number ILIKE :search OR parcel.parcel_tx_id ILIKE :search OR parcel.customer_name ILIKE :search OR parcel.customer_phone ILIKE :search OR merchantUser.full_name ILIKE :search)',
        { search },
      );
    }

    // Area filter
    if (options.area && options.area.trim()) {
      queryBuilder.andWhere(
        '(parcel.delivery_area ILIKE :area OR coverageArea.area ILIKE :area OR coverageArea.zone ILIKE :area)',
        { area: `%${options.area.trim()}%` },
      );
    }

    // Merchant filters
    if (options.merchantId) {
      queryBuilder.andWhere('parcel.merchant_id = :merchantId', {
        merchantId: options.merchantId,
      });
    }
    if (options.merchantName && options.merchantName.trim()) {
      queryBuilder.andWhere('merchantUser.full_name ILIKE :merchantName', {
        merchantName: `%${options.merchantName.trim()}%`,
      });
    }

    // Delivery type filter
    if (options.deliveryType !== undefined) {
      queryBuilder.andWhere('parcel.delivery_type = :deliveryType', {
        deliveryType: options.deliveryType,
      });
    }

    // Amount range filters
    if (options.minAmount !== undefined) {
      queryBuilder.andWhere('parcel.cod_amount >= :minAmount', {
        minAmount: options.minAmount,
      });
    }
    if (options.maxAmount !== undefined) {
      queryBuilder.andWhere('parcel.cod_amount <= :maxAmount', {
        maxAmount: options.maxAmount,
      });
    }

    // Sorting
    const allowedSortFields: Record<string, string> = {
      created_at: 'parcel.created_at',
      assigned_at: 'parcel.assigned_at',
      updated_at: 'parcel.updated_at',
      cod_amount: 'parcel.cod_amount',
      customer_name: 'parcel.customer_name',
    };
    const sortField = allowedSortFields[sortBy] || 'parcel.assigned_at';
    queryBuilder.orderBy(sortField, order);

    // Pagination
    queryBuilder.skip(offset).take(limit);

    const [parcels, total] = await queryBuilder.getManyAndCount();
    const totalPages = Math.ceil(total / limit);

    // Transform to the UI response shape
    const now = new Date();
    const transformedParcels = parcels.map((parcel) => {
      const deliveryCharge = Number(parcel.delivery_charge ?? 0);
      const weightCharge = Number(parcel.weight_charge ?? 0);
      const codCharge = Number(parcel.cod_charge ?? 0);
      const totalCharge = Number(parcel.total_charge ?? 0);
      const discount = Math.max(
        0,
        Math.round(
          (deliveryCharge + weightCharge + codCharge - totalCharge) * 100,
        ) / 100,
      );

      // Parcel age in days
      const createdAt = parcel.created_at ? new Date(parcel.created_at) : null;
      const ageDays = createdAt
        ? Math.floor(
            (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24),
          )
        : null;
      const parcelAge =
        ageDays !== null ? `${ageDays} Day${ageDays !== 1 ? 's' : ''}` : null;

      // Merchant info
      const merchantUser = parcel.merchant?.user;
      const merchantName = merchantUser?.full_name || 'N/A';
      const merchantPhone = merchantUser?.phone || 'N/A';
      // Merchant photo from store merchant or null
      const merchantPhoto = parcel.store?.merchant?.user?.phone
        ? null // merchants don't have a photo field in user entity
        : null;

      // Delivery area text
      const areaText = parcel.delivery_coverage_area
        ? `Area Of: ${parcel.delivery_coverage_area.area || parcel.delivery_coverage_area.zone || ''}`
        : parcel.delivery_area || null;

      return {
        id: parcel.id,
        parcel_id: parcel.id,
        parcel_tx_id: parcel.parcel_tx_id || null,
        tracking_number: parcel.tracking_number,
        status: parcel.status,
        customer_info: {
          name: parcel.customer_name,
          phone: parcel.customer_phone,
          secondary_phone: parcel.customer_secondary_phone || null,
          full_address: parcel.customer_address,
        },
        additional_notes: parcel.special_instructions || null,
        area: areaText,
        delivery_area: parcel.delivery_coverage_area
          ? {
              id: parcel.delivery_coverage_area.id,
              area: parcel.delivery_coverage_area.area,
              zone: parcel.delivery_coverage_area.zone,
              city: (parcel.delivery_coverage_area as any).city || null,
              division: (parcel.delivery_coverage_area as any).division || null,
            }
          : null,
        merchant: {
          id: parcel.merchant?.id || null,
          name: merchantName,
          phone: merchantPhone,
          photo: merchantPhoto,
        },
        amount: {
          total_amount: totalCharge,
          delivery_charge: deliveryCharge,
          cod_charge: codCharge,
          weight_charge: weightCharge,
          discount: discount,
          cod_amount: Number(parcel.cod_amount ?? 0),
          receivable_amount: Number(parcel.receivable_amount ?? 0),
        },
        parcel_age: parcelAge,
        age_days: ageDays,
        delivery_type: parcel.delivery_type ?? null,
        is_cod: !!parcel.is_cod,
        created_at: parcel.created_at,
        last_updated: parcel.updated_at,
        assigned_at: parcel.assigned_at,
      };
    });

    // Rider summary
    const riderSummary = {
      id: rider.id,
      rider_code: rider.rider_code ?? null,
      full_name: rider.user?.full_name || 'N/A',
      phone: rider.user?.phone || 'N/A',
      photo: rider.photo ?? null,
      hub: rider.hub
        ? {
            id: rider.hub.id,
            branch_name: (rider.hub as any).branch_name ?? null,
          }
        : null,
    };

    this.logger.log(
      `[RIDER TRANSFER] Retrieved ${transformedParcels.length} parcels for rider ${riderId} (total: ${total})`,
    );

    return {
      parcels: transformedParcels,
      total,
      page,
      limit,
      totalPages,
      rider: riderSummary,
    };
  }

  /**
   * Transfer SELECTED parcels to a target rider (Hub Manager only)
   *
   * Unlike bulkTransferFromRiders which transfers ALL parcels from source riders,
   * this method transfers specific parcel IDs chosen by the hub manager.
   */
  async transferSelectedParcels(
    dto: { target_rider_id: string; parcel_ids: string[]; notes?: string },
    hubId: string,
  ): Promise<{
    total: number;
    transferred: number;
    failed: number;
    results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
    }>;
  }> {
    const { target_rider_id, parcel_ids } = dto;

    // Validate target rider
    const targetRider = await this.riderRepository.findOne({
      where: { id: target_rider_id },
      relations: ['hub', 'user'],
    });

    if (!targetRider) {
      throw new NotFoundException('Target rider not found');
    }
    if (!targetRider.is_active) {
      throw new BadRequestException('Target rider is not active');
    }
    if (targetRider.hub_id !== hubId) {
      throw new BadRequestException('Target rider must belong to your hub');
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    const results: Array<{
      parcel_id: string;
      parcel_tx_id?: string | null;
      tracking_number?: string;
      success: boolean;
      error?: string;
    }> = [];
    let transferred = 0;
    let failed = 0;

    const notifications: Parcel[] = [];
    try {
      const locked = new Map<string, Parcel>();
      for (const id of [...new Set(parcel_ids)].sort()) {
        const parcel = await queryRunner.manager.findOne(Parcel, {
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        if (parcel) locked.set(id, parcel);
      }
      for (const parcelId of parcel_ids) {
        try {
          const parcel = locked.get(parcelId);

          if (!parcel) {
            results.push({
              parcel_id: parcelId,
              success: false,
              error: 'Parcel not found',
            });
            failed++;
            continue;
          }

          // Verify parcel is currently assigned to a rider
          if (!parcel.assigned_rider_id) {
            results.push({
              parcel_id: parcelId,
              parcel_tx_id: parcel.parcel_tx_id,
              tracking_number: parcel.tracking_number,
              success: false,
              error: 'Parcel is not assigned to any rider',
            });
            failed++;
            continue;
          }

          if (parcel.status !== ParcelStatus.ASSIGNED_TO_RIDER) {
            results.push({
              parcel_id: parcelId,
              parcel_tx_id: parcel.parcel_tx_id,
              tracking_number: parcel.tracking_number,
              success: false,
              error: `Only ASSIGNED_TO_RIDER parcels can be transferred. Current status: ${parcel.status}`,
            });
            failed++;
            continue;
          }

          // Prevent transferring to the same rider
          if (parcel.assigned_rider_id === target_rider_id) {
            results.push({
              parcel_id: parcelId,
              parcel_tx_id: parcel.parcel_tx_id,
              tracking_number: parcel.tracking_number,
              success: false,
              error: 'Parcel is already assigned to the target rider',
            });
            failed++;
            continue;
          }

          // Verify parcel belongs to this hub
          if (parcel.current_hub_id !== hubId) {
            // Store ownership cannot override custody at another hub.
            const storeHubId = parcel.current_hub_id == null
              ? (await queryRunner.manager.findOne(Parcel, {
                  where: { id: parcel.id },
                  relations: ['store'],
                }))?.store?.hub_id
              : null;
            if (parcel.current_hub_id != null || storeHubId !== hubId) {
              results.push({
                parcel_id: parcelId,
                parcel_tx_id: parcel.parcel_tx_id,
                tracking_number: parcel.tracking_number,
                success: false,
                error: 'Parcel is not in your hub',
              });
              failed++;
              continue;
            }
          }

          // Store previous rider info for logging
          const previousRiderId = parcel.assigned_rider_id;

          // Save the loaded entity so the rider-to-rider handoff is retained
          // as a distinct lifecycle event.
          parcel.assigned_rider_id = targetRider.id;
          parcel.assignedRider = targetRider;
          parcel.assigned_at = new Date();
          await queryRunner.manager.save(Parcel, parcel);

          // Reload parcel for SMS
          const updatedParcel = await queryRunner.manager.findOne(Parcel, {
            where: { id: parcel.id },
            relations: [
              'merchant',
              'merchant.user',
              'customer',
              'store',
              'store.hub',
              'store.merchant',
              'store.merchant.user',
              'assignedRider',
              'assignedRider.user',
              'assignedRider.hub',
              'delivery_coverage_area',
              'currentHub',
              'originHub',
              'destinationHub',
              'thirdPartyProvider',
            ],
          });

          if (updatedParcel?.assigned_rider_id !== targetRider.id) {
            throw new InternalServerErrorException(
              'Parcel rider assignment was not persisted',
            );
          }

          results.push({
            parcel_id: parcel.id,
            parcel_tx_id: parcel.parcel_tx_id,
            tracking_number: parcel.tracking_number,
            success: true,
          });
          transferred++;

          this.logger.log(
            `[RIDER TRANSFER] Parcel: ${parcel.tracking_number}, From: ${previousRiderId}, To: ${targetRider.user?.full_name || targetRider.id}`,
          );

          notifications.push(updatedParcel || parcel);
        } catch (err: any) {
          results.push({
            parcel_id: parcelId,
            success: false,
            error: err.message || 'Unknown error',
          });
          failed++;
        }
      }

      await queryRunner.commitTransaction();
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }

    for (const parcel of notifications) {
      await this.sendAssignForRiderSms(parcel, targetRider);
    }

    this.logger.log(
      `[RIDER TRANSFER COMPLETE] Hub: ${hubId}, Transferred: ${transferred}, Failed: ${failed}`,
    );

    return { total: parcel_ids.length, transferred, failed, results };
  }
}
