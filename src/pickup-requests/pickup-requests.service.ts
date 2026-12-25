import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, FindOptionsWhere, Between, IsNull, In } from 'typeorm';
import { PickupRequest } from './entities/pickup-request.entity';
import { CreatePickupRequestDto } from './dto/create-pickup-request.dto';
import { UpdatePickupRequestDto } from './dto/update-pickup-request.dto';
import { PickupRequestStatus } from '../common/enums/pickup-request-status.enum';
import { Store, StoreStatus } from '../stores/entities/store.entity';
import { Merchant } from '../merchant/entities/merchant.entity';
import { Rider } from '../riders/entities/rider.entity';
import { Parcel, ParcelStatus } from '../parcels/entities/parcel.entity';
import { PARCEL_RECEIPT_STATUSES } from '../parcels/parcel-receipt-statuses';
import { ParcelTrackingActorType } from '../parcels/parcel-tracking.types';
import {
  PaginatedResponse,
  PaginationMeta,
} from '../common/dto/pagination.dto';

@Injectable()
export class PickupRequestsService {
  private readonly logger = new Logger(PickupRequestsService.name);

  constructor(
    @InjectRepository(PickupRequest)
    private readonly pickupRequestRepository: Repository<PickupRequest>,
    @InjectRepository(Store)
    private readonly storeRepository: Repository<Store>,
    @InjectRepository(Merchant)
    private readonly merchantRepository: Repository<Merchant>,
    @InjectRepository(Rider)
    private readonly riderRepository: Repository<Rider>,
    @InjectRepository(Parcel)
    private readonly parcelRepository: Repository<Parcel>,
  ) {}

  private async updateParcelPickupLifecycle(
    pickupRequestId: string,
    status:
      | ParcelStatus.PENDING
      | ParcelStatus.OUT_FOR_PICKUP
      | ParcelStatus.PICKED_UP,
    actorType: ParcelTrackingActorType,
    actorId: string,
    parcelIds?: string[],
    targetPickupRequestId?: string,
    parcelRepository: Repository<Parcel> = this.parcelRepository,
  ): Promise<number> {
    if (parcelIds && parcelIds.length === 0) return 0;

    const where: FindOptionsWhere<Parcel> = {
      pickup_request_id: pickupRequestId,
    };
    if (parcelIds) where.id = In(parcelIds);

    const parcels = await parcelRepository.find({ where });
    if (parcelIds && parcels.length !== parcelIds.length) {
      throw new BadRequestException(
        'One or more selected parcels do not belong to this pickup request',
      );
    }

    const eligible = parcels.filter((parcel) =>
      status === ParcelStatus.OUT_FOR_PICKUP
        ? parcel.status === ParcelStatus.PENDING
        : status === ParcelStatus.PENDING
          ? parcel.status === ParcelStatus.OUT_FOR_PICKUP
        : [
            ParcelStatus.PENDING,
            ParcelStatus.OUT_FOR_PICKUP,
          ].includes(parcel.status),
    );
    if (parcelIds && eligible.length !== parcelIds.length) {
      throw new BadRequestException(
        'One or more selected parcels are no longer available for pickup',
      );
    }
    const occurredAt = new Date();

    for (const parcel of eligible) {
      parcel.status = status;
      if (status === ParcelStatus.PICKED_UP) {
        parcel.picked_up_at = occurredAt;
      }
      if (targetPickupRequestId) {
        parcel.pickup_request_id = targetPickupRequestId;
      }
      parcel.tracking_context = {
        actor_type: actorType,
        actor_id: actorId,
        source: 'PICKUP_REQUEST',
        metadata: {
          pickup_request_id: targetPickupRequestId || pickupRequestId,
        },
      };
      await parcelRepository.save(parcel);
    }

    return eligible.length;
  }

  /**
   * Generate unique request code in format: REQ-2001, REQ-2002, etc.
   * Starts from 2001 and increments
   */
  private async generateRequestCode(
    repository: Repository<PickupRequest> = this.pickupRequestRepository,
  ): Promise<string> {
    const maxRetries = 5;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      // Get the highest existing request code
      const lastRequest = await repository
        .createQueryBuilder('pickup')
        .where('pickup.request_code IS NOT NULL')
        .orderBy('pickup.request_code', 'DESC')
        .getOne();

      let nextNumber = 2001; // Start from 2001

      if (lastRequest?.request_code) {
        // Extract number from code like "REQ-2005"
        const match = lastRequest.request_code.match(/REQ-(\d+)/);
        if (match) {
          nextNumber = parseInt(match[1], 10) + 1;
        }
      }

      const newCode = `REQ-${nextNumber}`;

      // Check if this code already exists (race condition protection)
      const existing = await repository.findOne({
        where: { request_code: newCode },
      });

      if (!existing) {
        return newCode;
      }

      this.logger.warn(`Request code ${newCode} already exists, retrying...`);
    }

    // Fallback: use timestamp-based code
    const timestamp = Date.now().toString().slice(-6);
    return `REQ-${timestamp}`;
  }

  /**
   * Create or update pickup request manually (by merchant)
   * - If PENDING pickup request exists for today → INCREMENT pickup_count
   * - Otherwise create new pickup request
   */
  async create(
    merchantId: string,
    createDto: CreatePickupRequestDto,
  ): Promise<PickupRequest> {
    // Verify store belongs to merchant
    const store = await this.storeRepository.findOne({
      where: { id: createDto.store_id, merchant_id: merchantId },
    });

    if (!store) {
      throw new NotFoundException(
        'Store not found or does not belong to this merchant',
      );
    }

    if (store.status !== StoreStatus.APPROVED) {
      throw new BadRequestException(
        'Pickup requests are unavailable because this store is not active',
      );
    }

    // Verify store has hub assigned
    if (!store.hub_id) {
      throw new BadRequestException(
        'Store must be assigned to a hub before creating pickup request',
      );
    }

    // Check if there's already a pickup request for this store TODAY (using UTC for consistency)
    const now = new Date();
    const today = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        0,
        0,
        0,
        0,
      ),
    );
    const tomorrow = new Date(today);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);

    const existingToday = await this.pickupRequestRepository.findOne({
      where: {
        store_id: createDto.store_id,
        status: PickupRequestStatus.PENDING,
        created_at: Between(today, tomorrow),
      },
    });

    // If existing pickup request found, INCREMENT pickup_count
    if (existingToday) {
      // INCREMENT pickup_count by the specified amount (default 1)
      const incrementBy = createDto.estimated_parcels || 1;
      existingToday.estimated_parcels += incrementBy;

      this.logger.log(
        `[create] Incremented pickup_count to ${existingToday.estimated_parcels} for request: ${existingToday.id}`,
      );

      // Update comment if provided
      if (createDto.comment) {
        existingToday.comment = existingToday.comment
          ? `${existingToday.comment}\n${createDto.comment}`
          : createDto.comment;
      }

      return await this.pickupRequestRepository.save(existingToday);
    }

    // Create new pickup request with auto-generated request_code
    const requestCode = await this.generateRequestCode();

    const pickupRequest = this.pickupRequestRepository.create({
      merchant_id: merchantId,
      store_id: createDto.store_id,
      hub_id: store.hub_id,
      request_code: requestCode,
      estimated_parcels: createDto.estimated_parcels || 1,
      comment: createDto.comment || null,
      status: PickupRequestStatus.PENDING,
      requested_at: new Date(),
    });

    const saved = await this.pickupRequestRepository.save(pickupRequest);
    this.logger.log(
      `Created pickup request ${requestCode} for store ${createDto.store_id}`,
    );

    return saved;
  }

  /**
   * Find or create active pickup request for a store (for auto-linking parcels)
   * - If PENDING pickup request exists for today → increment pickup_count by 1
   * - Otherwise create new pickup request with pickup_count = 1
   */
  async findOrCreateActiveForStore(
    merchantId: string,
    storeId: string,
  ): Promise<PickupRequest> {
    this.logger.log(
      `[findOrCreateActiveForStore] Starting for store: ${storeId}, merchant: ${merchantId}`,
    );

    // Validate availability before incrementing an existing request. This prevents
    // an inactive store from creating or adding parcels to pickup work.
    const store = await this.storeRepository.findOne({
      where: { id: storeId, merchant_id: merchantId },
    });

    this.logger.log(
      `[findOrCreateActiveForStore] Store lookup result: ${store ? `found (hub_id: ${store.hub_id})` : 'NOT FOUND'}`,
    );

    if (!store) {
      throw new BadRequestException(
        `Store not found for id: ${storeId} and merchant: ${merchantId}`,
      );
    }

    if (store.status !== StoreStatus.APPROVED) {
      throw new BadRequestException(
        'Pickup requests are unavailable because this store is not active',
      );
    }

    if (!store.hub_id) {
      throw new BadRequestException(
        `Store ${store.business_name} is not assigned to a hub`,
      );
    }

    // Check for existing pickup request TODAY (using UTC for consistency)
    const now = new Date();
    const today = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        0,
        0,
        0,
        0,
      ),
    );
    const tomorrow = new Date(today);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);

    const existingToday = await this.pickupRequestRepository.findOne({
      where: {
        store_id: storeId,
        status: PickupRequestStatus.PENDING,
        created_at: Between(today, tomorrow),
      },
    });

    if (existingToday) {
      // INCREMENT pickup_count (estimated_parcels) by 1
      existingToday.estimated_parcels += 1;
      const updated = await this.pickupRequestRepository.save(existingToday);
      this.logger.log(
        `[findOrCreateActiveForStore] Incremented pickup_count to ${updated.estimated_parcels} for request: ${existingToday.id}`,
      );
      return updated;
    }

    // Create new pickup request with pickup_count = 1 and auto-generated request_code
    const requestCode = await this.generateRequestCode();

    const pickupRequest = this.pickupRequestRepository.create({
      merchant_id: merchantId,
      store_id: storeId,
      hub_id: store.hub_id,
      request_code: requestCode,
      estimated_parcels: 1, // First parcel = pickup_count starts at 1
      status: PickupRequestStatus.PENDING,
      requested_at: new Date(),
    });

    const saved = await this.pickupRequestRepository.save(pickupRequest);
    this.logger.log(
      `[findOrCreateActiveForStore] Created pickup request ${requestCode} with pickup_count=1 for hub: ${store.hub_id}`,
    );

    return saved;
  }

  /**
   * Link orphaned parcels (parcels without pickup_request_id) to pickup requests
   * This fixes parcels that were created when the pickup request creation failed silently
   */
  async linkOrphanedParcels(
    hubId: string,
  ): Promise<{ linked: number; errors: string[] }> {
    this.logger.log(`[linkOrphanedParcels] Starting for hub: ${hubId}`);

    const errors: string[] = [];
    let linkedCount = 0;

    // Get all stores for this hub
    const stores = await this.storeRepository.find({
      where: { hub_id: hubId },
    });

    for (const store of stores) {
      // Skip stores without hub_id
      if (!store.hub_id) {
        this.logger.warn(
          `[linkOrphanedParcels] Store ${store.business_name} has no hub_id, skipping`,
        );
        continue;
      }

      // Find orphaned parcels for this store (parcels without pickup_request_id)
      const orphanedParcels = await this.parcelRepository.find({
        where: {
          store_id: store.id,
          pickup_request_id: IsNull(),
        },
      });

      if (orphanedParcels.length === 0) continue;

      this.logger.log(
        `[linkOrphanedParcels] Found ${orphanedParcels.length} orphaned parcels for store ${store.business_name}`,
      );

      // Group parcels by date
      const parcelsByDate = new Map<string, typeof orphanedParcels>();
      for (const parcel of orphanedParcels) {
        const dateKey = parcel.created_at.toISOString().split('T')[0];
        if (!parcelsByDate.has(dateKey)) {
          parcelsByDate.set(dateKey, []);
        }
        parcelsByDate.get(dateKey)!.push(parcel);
      }

      // Create/find pickup request for each date and link parcels
      for (const [dateKey, parcels] of parcelsByDate) {
        try {
          // Find or create pickup request for this date
          const date = new Date(dateKey);
          const nextDay = new Date(date);
          nextDay.setDate(nextDay.getDate() + 1);

          let pickupRequest = await this.pickupRequestRepository.findOne({
            where: {
              store_id: store.id,
              created_at: Between(date, nextDay),
            },
          });

          if (!pickupRequest) {
            // Create new pickup request for this date with auto-generated request_code
            const requestCode = await this.generateRequestCode();

            pickupRequest = this.pickupRequestRepository.create({
              merchant_id: store.merchant_id,
              store_id: store.id,
              hub_id: store.hub_id, // Non-null assertion - verified at start of loop
              request_code: requestCode,
              estimated_parcels: parcels.length,
              actual_parcels: parcels.length,
              status: PickupRequestStatus.PENDING,
              requested_at: date,
            });
            pickupRequest =
              await this.pickupRequestRepository.save(pickupRequest);
            this.logger.log(
              `[linkOrphanedParcels] Created pickup request ${requestCode} for date ${dateKey}`,
            );
          }

          // Link parcels to pickup request
          for (const parcel of parcels) {
            parcel.pickup_request_id = pickupRequest.id;
            await this.parcelRepository.save(parcel);
            linkedCount++;
          }

          // Update actual parcels count
          await this.updateActualParcelsCount(pickupRequest.id);
        } catch (error) {
          const errorMsg = `Failed to link parcels for store ${store.business_name} on ${dateKey}: ${error.message}`;
          this.logger.error(errorMsg);
          errors.push(errorMsg);
        }
      }
    }

    this.logger.log(
      `[linkOrphanedParcels] Completed. Linked ${linkedCount} parcels`,
    );
    return { linked: linkedCount, errors };
  }

  /**
   * Get all pickup requests for a merchant (with pagination)
   *
   * pickup_count = number of parcels to pick up
   */
  async findAllForMerchant(
    merchantId: string,
    page: number = 1,
    limit: number = 20,
    status?: PickupRequestStatus,
    sortBy: string = 'created_at',
    order: 'ASC' | 'DESC' = 'DESC',
    search?: string,
  ): Promise<PaginatedResponse<any>> {
    try {
      const queryBuilder = this.pickupRequestRepository
        .createQueryBuilder('pickup')
        .leftJoinAndSelect('pickup.store', 'store')
        .leftJoinAndSelect('pickup.hub', 'hub')
        .where('pickup.merchant_id = :merchantId', { merchantId });
      if (status) {
        queryBuilder.andWhere('pickup.status = :status', { status });
      }

      if (search?.trim()) {
        queryBuilder.andWhere(
          `(LOWER(COALESCE(pickup.request_code, '')) LIKE :search
            OR LOWER(COALESCE(store.business_name, '')) LIKE :search
            OR LOWER(COALESCE(store.phone_number, '')) LIKE :search
            OR LOWER(COALESCE(store.business_address, '')) LIKE :search
            OR LOWER(COALESCE(hub.branch_name, '')) LIKE :search
            OR LOWER(COALESCE(pickup.comment, '')) LIKE :search)`,
          { search: `%${search.trim().toLowerCase()}%` },
        );
      }

      const allowedSortFields: Record<string, string> = {
        created_at: 'pickup.created_at',
        requested_at: 'pickup.requested_at',
        updated_at: 'pickup.updated_at',
        request_code: 'pickup.request_code',
      };
      const [pickupRequests, total] = await queryBuilder
        .orderBy(allowedSortFields[sortBy] || 'pickup.created_at', order)
        .skip((page - 1) * limit)
        .take(limit)
        .getManyAndCount();

      const totalPages = Math.ceil(total / limit);

      const pagination: PaginationMeta = {
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      };

      // Return simplified data with pickup_count and request_code
      const items = pickupRequests.map((pr) => ({
        id: pr.id,
        request_code: pr.request_code, // Unique code: REQ-2001
        store_name: pr.store?.business_name || 'Unknown Store',
        pickup_location: pr.store?.business_address || 'N/A',
        hub_name: pr.hub?.branch_name || 'Not Assigned',
        comment: pr.comment,
        pickup_count: pr.estimated_parcels, // Single field: how many to pick up
        status: pr.status,
        created_at: pr.created_at,
      }));

      this.logger.log(
        `Retrieved ${items.length} pickup requests for merchant ${merchantId}`,
      );

      return { items, pagination };
    } catch (error) {
      this.logger.error(
        `Failed to retrieve pickup requests: ${error.message}`,
        error.stack,
      );
      throw new BadRequestException('Failed to retrieve pickup requests');
    }
  }

  /**
   * Get PENDING pickup requests for a hub (with pagination)
   * Returns minimal data optimized for hub managers
   *
   * Only shows PENDING status by default (pickups ready for assignment)
   */
  async findAllForHub(
    hubId: string | null,
    page: number = 1,
    limit: number = 20,
    status?: PickupRequestStatus,
    sortBy: string = 'created_at',
    order: 'ASC' | 'DESC' = 'DESC',
    search?: string,
  ): Promise<PaginatedResponse<any>> {
    try {
      const queryBuilder = this.pickupRequestRepository
        .createQueryBuilder('pickup')
        .leftJoinAndSelect('pickup.store', 'store')
        .leftJoinAndSelect('pickup.merchant', 'merchant')
        .leftJoinAndSelect('merchant.user', 'merchantUser')
        .leftJoinAndSelect('pickup.assignedRider', 'assignedRider')
        .leftJoinAndSelect('assignedRider.user', 'riderUser')
        .where('pickup.status = :status', {
          status: status || PickupRequestStatus.PENDING,
        });

      if (hubId) {
        queryBuilder.andWhere('pickup.hub_id = :hubId', { hubId });
      }

      if (search?.trim()) {
        queryBuilder.andWhere(
          `(LOWER(COALESCE(pickup.request_code, '')) LIKE :search
            OR LOWER(COALESCE(store.business_name, '')) LIKE :search
            OR LOWER(COALESCE(store.phone_number, '')) LIKE :search
            OR LOWER(COALESCE(store.business_address, '')) LIKE :search
            OR LOWER(COALESCE(merchantUser.full_name, '')) LIKE :search
            OR LOWER(COALESCE(merchantUser.phone, '')) LIKE :search
            OR LOWER(COALESCE(riderUser.full_name, '')) LIKE :search
            OR LOWER(COALESCE(riderUser.phone, '')) LIKE :search
            OR LOWER(COALESCE(pickup.comment, '')) LIKE :search)`,
          { search: `%${search.trim().toLowerCase()}%` },
        );
      }

      const allowedSortFields: Record<string, string> = {
        created_at: 'pickup.created_at',
        requested_at: 'pickup.requested_at',
        updated_at: 'pickup.updated_at',
        request_code: 'pickup.request_code',
      };
      queryBuilder
        .orderBy(allowedSortFields[sortBy] || 'pickup.created_at', order)
        .skip((page - 1) * limit)
        .take(limit);

      const [pickupRequests, total] = await queryBuilder.getManyAndCount();

      const totalPages = Math.ceil(total / limit);

      const pagination: PaginationMeta = {
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      };

      // Return simplified data with pickup_count and request_code
      const items = pickupRequests.map((pr) => ({
        id: pr.id,
        request_code: pr.request_code, // Unique code: REQ-2001
        pickup_location: pr.store?.business_address || 'N/A',
        store_name: pr.store?.business_name || 'Unknown Store',
        store_phone: pr.store?.phone_number || 'N/A',
        comment: pr.comment,
        pickup_count: pr.estimated_parcels, // Single field: how many to pick up
        status: pr.status,
        assigned_rider_id: pr.assigned_rider_id,
      }));

      this.logger.log(
        `Retrieved ${items.length} pickup requests for hub ${hubId}`,
      );

      return { items, pagination };
    } catch (error) {
      this.logger.error(
        `Failed to retrieve pickup requests for hub: ${error.message}`,
        error.stack,
      );
      throw new BadRequestException('Failed to retrieve pickup requests');
    }
  }

  /**
   * Get completed pickups for hub: PICKED_UP requests, plus pickups the rider
   * has reported that stay CONFIRMED until the hub receives the parcels.
   * Groups by store+date - same store on same day shows combined pickup_count
   *
   * Shows pickups that riders have completed with rider info
   */
  async getConfirmedPickupsForHub(
    hubId: string | null,
    page: number = 1,
    limit: number = 20,
    search?: string,
  ): Promise<PaginatedResponse<any>> {
    try {
      const queryBuilder = this.pickupRequestRepository
        .createQueryBuilder('pickup')
        .leftJoinAndSelect('pickup.store', 'store')
        .leftJoinAndSelect('pickup.completedByRider', 'completedByRider')
        .leftJoinAndSelect('completedByRider.user', 'completedRiderUser')
        .leftJoinAndSelect('pickup.assignedRider', 'assignedRider')
        .leftJoinAndSelect('assignedRider.user', 'assignedRiderUser')
        .where(
          '(pickup.status = :status OR (pickup.status = :reportedStatus AND pickup.picked_up_count > 0))',
          {
            status: PickupRequestStatus.PICKED_UP,
            reportedStatus: PickupRequestStatus.CONFIRMED,
          },
        );
      if (hubId) {
        queryBuilder.andWhere('pickup.hub_id = :hubId', { hubId });
      }

      if (search?.trim()) {
        queryBuilder.andWhere(
          `(LOWER(COALESCE(pickup.request_code, '')) LIKE :search
            OR LOWER(COALESCE(store.business_name, '')) LIKE :search
            OR LOWER(COALESCE(store.phone_number, '')) LIKE :search
            OR LOWER(COALESCE(store.business_address, '')) LIKE :search
            OR LOWER(COALESCE(completedRiderUser.full_name, '')) LIKE :search
            OR LOWER(COALESCE(completedRiderUser.phone, '')) LIKE :search
            OR LOWER(COALESCE(assignedRiderUser.full_name, '')) LIKE :search
            OR LOWER(COALESCE(assignedRiderUser.phone, '')) LIKE :search
            OR LOWER(COALESCE(pickup.comment, '')) LIKE :search)`,
          { search: `%${search.trim().toLowerCase()}%` },
        );
      }

      const pickupRequests = await queryBuilder
        .orderBy('pickup.picked_up_at', 'DESC')
        .getMany();

      // Group by store+date
      const grouped = new Map<string, any>();

      for (const pr of pickupRequests) {
        const dateKey = pr.created_at.toISOString().split('T')[0]; // YYYY-MM-DD
        const key = `${pr.store_id}-${dateKey}`;
        const isReported = this.isAwaitingReceipt(pr);
        const completedRider = isReported
          ? pr.assignedRider
          : pr.completedByRider;
        const pickupCount = isReported
          ? pr.picked_up_count
          : pr.estimated_parcels;

        if (grouped.has(key)) {
          // Increment pickup_count for existing entry
          const existing = grouped.get(key);
          existing.pickup_count += pickupCount;
          existing.request_codes.push(pr.request_code);
          // Track all riders who completed pickups for this store+date
          if (
            completedRider &&
            !existing.riders.some((r: any) => r.id === completedRider.id)
          ) {
            existing.riders.push({
              id: completedRider.id,
              name: completedRider.user?.full_name || 'Unknown',
              phone: completedRider.user?.phone || 'N/A',
            });
          }
          // Keep the latest completed_at
          if (pr.picked_up_at && pr.picked_up_at > existing.completed_at) {
            existing.completed_at = pr.picked_up_at;
          }
        } else {
          // Create new grouped entry
          grouped.set(key, {
            id: pr.id,
            request_code: pr.request_code,
            request_codes: [pr.request_code],
            pickup_location: pr.store?.business_address || 'N/A',
            store_name: pr.store?.business_name || 'Unknown Store',
            store_phone: pr.store?.phone_number || 'N/A',
            comment: pr.comment,
            pickup_count: pickupCount,
            status: PickupRequestStatus.PICKED_UP,
            rider: completedRider
              ? {
                  id: completedRider.id,
                  name: completedRider.user?.full_name || 'Unknown',
                  phone: completedRider.user?.phone || 'N/A',
                }
              : null,
            riders: completedRider
              ? [
                  {
                    id: completedRider.id,
                    name: completedRider.user?.full_name || 'Unknown',
                    phone: completedRider.user?.phone || 'N/A',
                  },
                ]
              : [],
            completed_at: pr.picked_up_at,
            date: dateKey,
          });
        }
      }

      // Convert to array and sort by completed_at DESC
      const allItems = Array.from(grouped.values()).sort(
        (a, b) =>
          new Date(b.completed_at).getTime() -
          new Date(a.completed_at).getTime(),
      );

      // Apply pagination
      const total = allItems.length;
      const totalPages = Math.ceil(total / limit);
      const items = allItems.slice((page - 1) * limit, page * limit);

      const pagination: PaginationMeta = {
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      };

      this.logger.log(
        `Retrieved ${items.length} grouped completed pickups for hub ${hubId}`,
      );

      return { items, pagination };
    } catch (error) {
      this.logger.error(
        `Failed to retrieve completed pickups: ${error.message}`,
        error.stack,
      );
      throw new BadRequestException('Failed to retrieve completed pickups');
    }
  }

  /**
   * Get pickup requests accepted by riders (CONFIRMED) for hub (Hub Manager)
   *
   * Shows pickups that riders are currently going to pick up. Once a rider
   * reports the quantity, the pickup moves to the completed list instead.
   */
  async getAcceptedPickupsForHub(
    hubId: string | null,
    page: number = 1,
    limit: number = 20,
    search?: string,
  ): Promise<PaginatedResponse<any>> {
    try {
      const skip = (page - 1) * limit;

      const queryBuilder = this.pickupRequestRepository
        .createQueryBuilder('pickup')
        .leftJoinAndSelect('pickup.store', 'store')
        .leftJoinAndSelect('pickup.merchant', 'merchant')
        .leftJoinAndSelect('merchant.user', 'merchantUser')
        .leftJoinAndSelect('pickup.assignedRider', 'assignedRider')
        .leftJoinAndSelect('assignedRider.user', 'riderUser')
        .where('pickup.status = :status', {
          status: PickupRequestStatus.CONFIRMED,
        })
        .andWhere('pickup.picked_up_count = 0');

      if (hubId) {
        queryBuilder.andWhere('pickup.hub_id = :hubId', { hubId });
      }

      if (search?.trim()) {
        queryBuilder.andWhere(
          `(LOWER(COALESCE(pickup.request_code, '')) LIKE :search
            OR LOWER(COALESCE(store.business_name, '')) LIKE :search
            OR LOWER(COALESCE(store.phone_number, '')) LIKE :search
            OR LOWER(COALESCE(store.business_address, '')) LIKE :search
            OR LOWER(COALESCE(merchantUser.full_name, '')) LIKE :search
            OR LOWER(COALESCE(merchantUser.phone, '')) LIKE :search
            OR LOWER(COALESCE(riderUser.full_name, '')) LIKE :search
            OR LOWER(COALESCE(riderUser.phone, '')) LIKE :search
            OR LOWER(COALESCE(pickup.comment, '')) LIKE :search)`,
          { search: `%${search.trim().toLowerCase()}%` },
        );
      }

      const [items, total] = await queryBuilder
        .orderBy('pickup.rider_assigned_at', 'DESC')
        .skip(skip)
        .take(limit)
        .getManyAndCount();

      return {
        items,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
          hasNext: page < Math.ceil(total / limit),
          hasPrev: page > 1,
        },
      };
    } catch (error) {
      this.logger.error(
        `Failed to get accepted pickups for hub ${hubId}: ${error.message}`,
      );
      throw new InternalServerErrorException(
        'Failed to retrieve accepted pickups',
      );
    }
  }

  /**
   * Get single pickup request with details
   */
  async findOne(
    id: string,
    userId?: string,
    role?: string,
  ): Promise<PickupRequest> {
    const pickupRequest = await this.pickupRequestRepository.findOne({
      where: { id },
      relations: ['merchant', 'store', 'hub', 'parcels'],
    });

    if (!pickupRequest) {
      throw new NotFoundException('Pickup request not found');
    }

    // Authorization check
    if (role === 'MERCHANT' && userId) {
      const merchant = await this.merchantRepository.findOne({
        where: { user_id: userId },
      });
      if (merchant && pickupRequest.merchant_id !== merchant.id) {
        throw new ForbiddenException(
          'You do not have permission to view this pickup request',
        );
      }
    }

    return pickupRequest;
  }

  /**
   * Confirm pickup request (Hub Manager)
   */
  async confirm(id: string, hubId: string): Promise<PickupRequest> {
    const pickupRequest = await this.pickupRequestRepository.findOne({
      where: { id },
    });

    if (!pickupRequest) {
      throw new NotFoundException('Pickup request not found');
    }

    // Verify hub manager's hub matches request hub
    if (pickupRequest.hub_id !== hubId) {
      throw new ForbiddenException(
        'You can only confirm pickup requests for your assigned hub',
      );
    }

    if (pickupRequest.status !== PickupRequestStatus.PENDING) {
      throw new BadRequestException(
        `Cannot confirm pickup request with status: ${pickupRequest.status}`,
      );
    }

    pickupRequest.status = PickupRequestStatus.CONFIRMED;
    pickupRequest.confirmed_at = new Date();

    return await this.pickupRequestRepository.save(pickupRequest);
  }

  /**
   * Mark pickup request as picked up (Hub Manager)
   */
  async markAsPickedUp(id: string, hubId: string): Promise<PickupRequest> {
    const pickupRequest = await this.pickupRequestRepository.findOne({
      where: { id },
    });

    if (!pickupRequest) {
      throw new NotFoundException('Pickup request not found');
    }

    // Verify hub manager's hub matches request hub
    if (pickupRequest.hub_id !== hubId) {
      throw new ForbiddenException(
        'You can only update pickup requests for your assigned hub',
      );
    }

    if (
      pickupRequest.status !== PickupRequestStatus.PENDING &&
      pickupRequest.status !== PickupRequestStatus.CONFIRMED
    ) {
      throw new BadRequestException(
        `Cannot mark as picked up. Current status: ${pickupRequest.status}`,
      );
    }

    if (this.isAwaitingReceipt(pickupRequest)) {
      throw new ConflictException('Receive the reported parcels to confirm this pickup');
    }

    pickupRequest.status = PickupRequestStatus.PICKED_UP;
    pickupRequest.picked_up_at = new Date();

    const saved = await this.pickupRequestRepository.save(pickupRequest);
    await this.updateParcelPickupLifecycle(
      id,
      ParcelStatus.PICKED_UP,
      ParcelTrackingActorType.HUB,
      hubId,
    );
    return saved;
  }

  /**
   * Cancel pickup request
   */
  async cancel(
    id: string,
    userId: string,
    role: string,
    hubId?: string,
  ): Promise<PickupRequest> {
    const pickupRequest = await this.pickupRequestRepository.findOne({
      where: { id },
    });

    if (!pickupRequest) {
      throw new NotFoundException('Pickup request not found');
    }

    // Authorization check
    if (role === 'MERCHANT') {
      const merchant = await this.merchantRepository.findOne({
        where: { user_id: userId },
      });
      if (merchant && pickupRequest.merchant_id !== merchant.id) {
        throw new ForbiddenException(
          'You can only cancel your own pickup requests',
        );
      }
    } else if (role === 'HUB_MANAGER' && hubId) {
      if (pickupRequest.hub_id !== hubId) {
        throw new ForbiddenException(
          'You can only cancel pickup requests for your assigned hub',
        );
      }
    }

    if (
      pickupRequest.status === PickupRequestStatus.PICKED_UP ||
      pickupRequest.status === PickupRequestStatus.CANCELLED
    ) {
      throw new BadRequestException(
        `Cannot cancel pickup request with status: ${pickupRequest.status}`,
      );
    }

    if (this.isAwaitingReceipt(pickupRequest)) {
      throw new ConflictException('Waiting for Hub/Admin to receive the parcels');
    }

    pickupRequest.status = PickupRequestStatus.CANCELLED;
    pickupRequest.cancelled_at = new Date();

    return await this.pickupRequestRepository.save(pickupRequest);
  }

  /**
   * Update actual parcels count with smart increment logic
   * - If actual < estimated: Keep estimated as is
   * - If actual >= estimated: Increment estimated to match actual
   */
  async updateActualParcelsCount(id: string): Promise<void> {
    const pickupRequest = await this.pickupRequestRepository.findOne({
      where: { id },
      relations: ['parcels'],
    });

    if (pickupRequest) {
      const actualCount = pickupRequest.parcels?.length || 0;
      pickupRequest.actual_parcels = actualCount;

      // Smart increment: Only increase estimated if actual exceeds it
      if (actualCount > pickupRequest.estimated_parcels) {
        pickupRequest.estimated_parcels = actualCount;
      }

      await this.pickupRequestRepository.save(pickupRequest);
    }
  }

  /** Remove parcels already received directly from an unfinished pickup task.
   * Completed pickup records retain their parcel links for history.
   */
  async reconcileReceivedParcels(id: string): Promise<void> {
    await this.pickupRequestRepository.manager.transaction(async (manager) => {
      const requests = manager.getRepository(PickupRequest);
      const parcels = manager.getRepository(Parcel);
      const request = await requests.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (request) await this.reconcilePickupReceipt(request, requests, parcels);
    });
  }

  async saveLinkedParcelReceipt(parcel: Parcel): Promise<void> {
    const pickupId = parcel.pickup_request_id;
    if (!pickupId) throw new BadRequestException('Parcel has no pickup request');

    await this.pickupRequestRepository.manager.transaction(async (manager) => {
      const requests = manager.getRepository(PickupRequest);
      const parcels = manager.getRepository(Parcel);
      // Keep the same lock order as rider completion: pickup, then parcel.
      const request = await requests.findOne({
        where: { id: pickupId },
        lock: { mode: 'pessimistic_write' },
      });
      const latest = await parcels.findOne({
        where: { id: parcel.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!latest || latest.pickup_request_id !== pickupId ||
          !PARCEL_RECEIPT_STATUSES.includes(latest.status)) {
        throw new ConflictException('Parcel changed. Refresh the receipt list and retry.');
      }
      await parcels.save(parcel);
      if (request) await this.reconcilePickupReceipt(request, requests, parcels);
    });
  }

  private isAwaitingReceipt(request: PickupRequest): boolean {
    return request.status === PickupRequestStatus.CONFIRMED && request.picked_up_count > 0;
  }

  private async reconcilePickupReceipt(
    request: PickupRequest,
    requests: Repository<PickupRequest>,
    parcels: Repository<Parcel>,
  ): Promise<void> {
    if (request.status !== PickupRequestStatus.PENDING &&
        request.status !== PickupRequestStatus.CONFIRMED) return;

    const linked = await parcels.find({ where: { pickup_request_id: request.id } });
    const received = linked.filter((parcel) => !PARCEL_RECEIPT_STATUSES.includes(parcel.status));

    if (this.isAwaitingReceipt(request)) {
      const confirmed = received.filter((parcel) => parcel.received_at);
      if (confirmed.length < request.picked_up_count) return;
      await this.completeReportedPickup(request, linked, confirmed, requests, parcels);
      return;
    }

    if (!received.length) return;
    await parcels.update(
      { id: In(received.map((parcel) => parcel.id)) },
      { pickup_request_id: null },
    );
    request.actual_parcels = linked.length - received.length;
    request.estimated_parcels = Math.max(
      request.actual_parcels,
      request.estimated_parcels - received.length,
    );
    if (request.estimated_parcels === 0) {
      request.status = PickupRequestStatus.CANCELLED;
      request.cancelled_at = new Date();
      request.assigned_rider_id = null;
    }
    await requests.save(request);
  }

  private async completeReportedPickup(
    request: PickupRequest,
    linked: Parcel[],
    confirmed: Parcel[],
    requests: Repository<PickupRequest>,
    parcels: Repository<Parcel>,
  ): Promise<void> {
    const reportedCount = request.picked_up_count;
    const recorded = confirmed
      .sort((a, b) => a.received_at!.getTime() - b.received_at!.getTime() || a.id.localeCompare(b.id))
      .slice(0, reportedCount);
    const recordedIds = new Set(recorded.map((parcel) => parcel.id));
    const waiting = linked.filter((parcel) => PARCEL_RECEIPT_STATUSES.includes(parcel.status));
    const extraReceipts = confirmed.filter((parcel) => !recordedIds.has(parcel.id));
    const remaining = Math.max(
      waiting.length,
      request.estimated_parcels - reportedCount - extraReceipts.length,
    );
    const completion = {
      estimated_parcels: reportedCount,
      actual_parcels: reportedCount,
      picked_up_count: reportedCount,
      status: PickupRequestStatus.PICKED_UP,
      picked_up_at: request.picked_up_at || new Date(),
      completed_by_rider_id: request.assigned_rider_id,
      assigned_rider_id: null,
      rider_assigned_at: null,
      confirmed_at: null,
    };

    if (remaining === 0) {
      const extraIds = linked.filter((parcel) => !recordedIds.has(parcel.id)).map((parcel) => parcel.id);
      if (extraIds.length) await parcels.update({ id: In(extraIds) }, { pickup_request_id: null });
      await requests.save(Object.assign(request, completion));
      return;
    }

    const completed = await requests.save(requests.create({
      ...completion,
      merchant_id: request.merchant_id,
      store_id: request.store_id,
      hub_id: request.hub_id,
      request_code: await this.generateRequestCode(requests),
      requested_at: request.requested_at,
    }));
    await parcels.update({ id: In([...recordedIds]) }, { pickup_request_id: completed.id });
    const detachIds = linked
      .filter((parcel) => !recordedIds.has(parcel.id) && !PARCEL_RECEIPT_STATUSES.includes(parcel.status))
      .map((parcel) => parcel.id);
    if (detachIds.length) await parcels.update({ id: In(detachIds) }, { pickup_request_id: null });

    await this.updateParcelPickupLifecycle(
      request.id,
      ParcelStatus.PENDING,
      ParcelTrackingActorType.HUB,
      request.hub_id,
      undefined,
      undefined,
      parcels,
    );
    request.status = PickupRequestStatus.PENDING;
    request.estimated_parcels = remaining;
    request.actual_parcels = waiting.length;
    request.picked_up_count = 0;
    request.picked_up_at = null;
    request.assigned_rider_id = null;
    request.rider_assigned_at = null;
    request.confirmed_at = null;
    await requests.save(request);
  }

  /**
   * Update pickup request
   */
  async update(
    id: string,
    merchantId: string,
    updateDto: UpdatePickupRequestDto,
  ): Promise<PickupRequest> {
    const pickupRequest = await this.pickupRequestRepository.findOne({
      where: { id },
    });

    if (!pickupRequest) {
      throw new NotFoundException('Pickup request not found');
    }

    // Verify ownership
    if (pickupRequest.merchant_id !== merchantId) {
      throw new ForbiddenException(
        'You can only update your own pickup requests',
      );
    }

    // Can only update if PENDING
    if (pickupRequest.status !== PickupRequestStatus.PENDING) {
      throw new BadRequestException(
        'Can only update pickup requests with PENDING status',
      );
    }

    // Update fields
    if (updateDto.estimated_parcels !== undefined) {
      pickupRequest.estimated_parcels = updateDto.estimated_parcels;
    }
    if (updateDto.comment !== undefined) {
      pickupRequest.comment = updateDto.comment;
    }

    return await this.pickupRequestRepository.save(pickupRequest);
  }

  /**
   * Get pickup requests available for rider assignment (Hub Manager)
   */
  async getPickupsForAssignment(
    hubId: string,
    page: number = 1,
    limit: number = 20,
  ) {
    const skip = (page - 1) * limit;

    const queryBuilder = this.pickupRequestRepository
      .createQueryBuilder('pickup')
      .leftJoinAndSelect('pickup.store', 'store')
      .leftJoinAndSelect('pickup.merchant', 'merchant')
      .where('pickup.hub_id = :hubId', { hubId })
      .andWhere('pickup.status = :status', {
        status: PickupRequestStatus.PENDING,
      })
      .andWhere('pickup.assigned_rider_id IS NULL')
      .orderBy('pickup.requested_at', 'ASC')
      .skip(skip)
      .take(limit);

    const [pickups, total] = await queryBuilder.getManyAndCount();

    return {
      pickups,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Assign pickup request to rider (Hub Manager)
   */
  async assignPickupToRider(
    pickupId: string,
    riderId: string,
    hubId: string,
  ): Promise<PickupRequest> {
    // Find pickup request
    const pickup = await this.pickupRequestRepository.findOne({
      where: { id: pickupId },
      relations: ['store', 'merchant'],
    });

    if (!pickup) {
      throw new NotFoundException('Pickup request not found');
    }

    // Verify pickup is in the hub manager's hub
    if (pickup.hub_id !== hubId) {
      throw new ForbiddenException('You can only assign pickups from your hub');
    }

    // Verify pickup is pending and not assigned
    if (pickup.status !== PickupRequestStatus.PENDING) {
      throw new BadRequestException(
        'Pickup must be in PENDING status to assign',
      );
    }

    if (pickup.assigned_rider_id) {
      throw new ConflictException('Pickup is already assigned to a rider');
    }

    // Verify rider exists and is active
    const rider = await this.riderRepository.findOne({
      where: { id: riderId },
    });

    if (!rider) {
      throw new NotFoundException('Rider not found');
    }

    if (!rider.is_active) {
      throw new BadRequestException('Cannot assign to inactive rider');
    }

    // Verify rider belongs to the same hub
    if (rider.hub_id !== hubId) {
      throw new ForbiddenException('Rider does not belong to your hub');
    }

    // Assign rider and update status to CONFIRMED
    await this.reconcileReceivedParcels(pickupId);
    const reconciled = await this.pickupRequestRepository.findOneByOrFail({ id: pickupId });
    if (reconciled.status !== PickupRequestStatus.PENDING) {
      throw new BadRequestException('No parcels remain to collect for this pickup');
    }
    pickup.estimated_parcels = reconciled.estimated_parcels;
    pickup.actual_parcels = reconciled.actual_parcels;
    pickup.assigned_rider_id = riderId;
    pickup.rider_assigned_at = new Date();
    pickup.status = PickupRequestStatus.CONFIRMED;
    pickup.confirmed_at = new Date();

    this.logger.log(
      `Pickup ${pickupId} assigned to rider ${riderId} by hub ${hubId}`,
    );

    const saved = await this.pickupRequestRepository.save(pickup);
    await this.updateParcelPickupLifecycle(
      pickup.id,
      ParcelStatus.OUT_FOR_PICKUP,
      ParcelTrackingActorType.HUB,
      hubId,
    );
    return saved;
  }

  /**
   * Group pickups by store+date and aggregate pickup_count
   * If same store and same day, combine into single entry
   */
  private groupPickupsByStoreAndDate(pickups: PickupRequest[]): any[] {
    const grouped = new Map<string, any>();

    for (const pickup of pickups) {
      const dateKey = pickup.created_at.toISOString().split('T')[0]; // YYYY-MM-DD
      const key = `${pickup.store_id}-${dateKey}`;

      if (grouped.has(key)) {
        // Increment pickup_count for existing entry
        const existing = grouped.get(key);
        existing.pickup_count += pickup.estimated_parcels;
        existing.request_codes.push(pickup.request_code);
        // Keep the latest timestamp
        if (
          pickup.picked_up_at &&
          (!existing.completed_at ||
            pickup.picked_up_at > existing.completed_at)
        ) {
          existing.completed_at = pickup.picked_up_at;
        }
      } else {
        // Create new grouped entry
        grouped.set(key, {
          id: pickup.id, // Use first pickup's ID
          request_code: pickup.request_code,
          request_codes: [pickup.request_code], // Track all codes
          store_id: pickup.store_id,
          store: pickup.store,
          merchant: pickup.merchant,
          pickup_count: pickup.estimated_parcels,
          status: pickup.status,
          comment: pickup.comment,
          created_at: pickup.created_at,
          completed_at: pickup.picked_up_at,
          assigned_rider_id: pickup.assigned_rider_id,
          completed_by_rider_id: pickup.completed_by_rider_id,
        });
      }
    }

    return Array.from(grouped.values());
  }

  private findRiderCompletedPickups(
    riderId: string,
    includeReported = true,
  ): Promise<PickupRequest[]> {
    const query = this.pickupRequestRepository
      .createQueryBuilder('pickup')
      .leftJoinAndSelect('pickup.store', 'store')
      .leftJoinAndSelect('pickup.merchant', 'merchant')
      .leftJoin(
        'pickup.parcels',
        'parcel',
        'parcel.status = :parcelStatus AND parcel.received_at IS NULL',
        { parcelStatus: ParcelStatus.PICKED_UP },
      )
      .where(
        '(pickup.status = :pickedUp AND pickup.completed_by_rider_id = :riderId AND parcel.id IS NOT NULL)',
        { pickedUp: PickupRequestStatus.PICKED_UP, riderId },
      );
    if (includeReported) {
      query.orWhere(
        '(pickup.status = :confirmed AND pickup.assigned_rider_id = :riderId AND pickup.picked_up_count > 0)',
        { confirmed: PickupRequestStatus.CONFIRMED },
      );
    }
    return query.orderBy('pickup.picked_up_at', 'DESC').getMany();
  }

  /**
   * Get the rider's pickup tasks.
   *
   * Rider Pickup Section:
   * - pending: assigned to the rider without a quantity report
   * - completed: rider has reported or collected parcels that Hub/Admin must receive
   *
   * @param riderId - Rider ID
   * @param status - Specific status filter (overrides filter)
   * @param filter - Section filter: pending, completed, all
   */
  async getRiderPickups(
    riderId: string,
    status?: PickupRequestStatus,
    filter?: string,
  ) {
    if (status === PickupRequestStatus.PICKED_UP) {
      return this.findRiderCompletedPickups(riderId, false);
    }
    if (!status && filter === 'completed') {
      return this.findRiderCompletedPickups(riderId);
    }

    const assigned = await this.pickupRequestRepository.find({
      where: {
        assigned_rider_id: riderId,
        status: status ?? PickupRequestStatus.CONFIRMED,
        picked_up_count: 0,
      },
      relations: ['store', 'merchant'],
      order: { requested_at: 'ASC' },
    });
    if (!status && filter === 'all') {
      return [...assigned, ...await this.findRiderCompletedPickups(riderId)];
    }
    return assigned;
  }

  /**
   * Get single pickup request details for rider drill-down view.
   *
   * tab=pending   -> assigned pickups without a report
   * tab=completed -> the rider's reported or completed pickups
   * tab=all       -> either of the above
   */
  async getRiderPickupDetail(
    pickupId: string,
    riderId: string,
    tab: 'pending' | 'completed' | 'all' = 'all',
  ): Promise<PickupRequest> {
    const normalizedTab =
      tab === 'pending' || tab === 'completed' || tab === 'all' ? tab : 'all';

    const pickup = await this.pickupRequestRepository.findOne({
      where: { id: pickupId },
      relations: [
        'merchant',
        'merchant.user',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'hub',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'completedByRider',
        'completedByRider.user',
        'completedByRider.hub',
        'parcels',
      ],
    });

    if (!pickup) {
      throw new NotFoundException('Pickup request not found');
    }

    const isAssignedToRider = pickup.assigned_rider_id === riderId;
    const isReportedForRider = isAssignedToRider && this.isAwaitingReceipt(pickup);
    const isPendingForRider = isAssignedToRider &&
      pickup.status === PickupRequestStatus.CONFIRMED && !isReportedForRider;

    const isCompletedForRider =
      isReportedForRider || (
        pickup.status === PickupRequestStatus.PICKED_UP &&
        pickup.completed_by_rider_id === riderId
      );

    if (normalizedTab === 'pending' && !isPendingForRider) {
      throw new ForbiddenException(
        'This pending pickup is not assigned to you',
      );
    }

    if (normalizedTab === 'completed' && !isCompletedForRider) {
      throw new ForbiddenException(
        'This completed pickup is not available for this rider',
      );
    }

    if (normalizedTab === 'all' && !isPendingForRider && !isCompletedForRider) {
      throw new ForbiddenException(
        'You do not have permission to view this pickup request',
      );
    }

    return pickup;
  }

  /**
   * Get finance summary pickup detail for rider.
   * Finance summary uses completed pickup events (PICKED_UP).
   */
  async getFinanceSummaryPickupDetail(
    pickupId: string,
    riderId: string,
  ): Promise<PickupRequest> {
    const pickup = await this.pickupRequestRepository.findOne({
      where: {
        id: pickupId,
        completed_by_rider_id: riderId,
        status: PickupRequestStatus.PICKED_UP,
      },
      relations: [
        'merchant',
        'merchant.user',
        'store',
        'store.hub',
        'store.merchant',
        'store.merchant.user',
        'hub',
        'assignedRider',
        'assignedRider.user',
        'assignedRider.hub',
        'completedByRider',
        'completedByRider.user',
        'completedByRider.hub',
        'parcels',
      ],
    });

    if (!pickup) {
      throw new NotFoundException(
        'Pickup request not found or not available for this rider',
      );
    }

    return pickup;
  }

  /**
   * Rider completes pickup with actual count
   *
   * Flow:
   * - A quantity report waits for receipt to confirm parcel identity.
   * - If an ID-based pickup includes all parcels, the original request is completed.
   * - If rider picks SOME parcels:
   *   - Original request: remaining parcels, status PENDING (can be reassigned)
   *   - NEW completed request: picked parcels, status PICKED_UP (for tracking)
   *
   * @param pickupId - Pickup request ID
   * @param riderId - Rider ID
   * @param pickedUpCount - How many parcels rider actually picked up
   * @param notes - Optional notes from rider
   * @returns Completed pickup request with remaining info
   */
  async riderCompletePickup(
    pickupId: string,
    riderId: string,
    pickedUpCount?: number,
    notes?: string,
    parcelIds?: string[],
    confirmOnReceipt = false,
  ): Promise<{
    pickup: PickupRequest;
    remaining: number;
    pickedUp: number;
    awaitingReceipt?: boolean;
  }> {
    return this.pickupRequestRepository.manager.transaction(async (manager) => {
      const pickupRepository = manager.getRepository(PickupRequest);
      const parcelRepository = manager.getRepository(Parcel);
      const pickup = await pickupRepository.findOne({
        where: { id: pickupId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!pickup) {
        throw new NotFoundException('Pickup request not found');
      }
      if (pickup.assigned_rider_id !== riderId) {
        throw new ForbiddenException('This pickup is not assigned to you');
      }
      if (pickup.status !== PickupRequestStatus.CONFIRMED) {
        throw new BadRequestException(
          'Only CONFIRMED pickups can be marked as completed',
        );
      }

      const originalEstimated = pickup.estimated_parcels;
      const actualPickedCount =
        pickedUpCount !== undefined ? pickedUpCount : originalEstimated;
      if (!Number.isInteger(actualPickedCount) ||
          actualPickedCount < 0 || actualPickedCount > originalEstimated) {
        throw new BadRequestException(
          `Picked up count must be between 0 and ${originalEstimated}`,
        );
      }
      if (confirmOnReceipt && parcelIds !== undefined) {
        throw new BadRequestException('Report a quantity or send parcel IDs, not both');
      }
      if (this.isAwaitingReceipt(pickup)) {
        if (confirmOnReceipt && actualPickedCount === pickup.picked_up_count) {
          return {
            pickup,
            remaining: originalEstimated - actualPickedCount,
            pickedUp: actualPickedCount,
            awaitingReceipt: true,
          };
        }
        throw new ConflictException('A pickup quantity has already been reported');
      }
      if (confirmOnReceipt && actualPickedCount > 0) {
        pickup.picked_up_count = actualPickedCount;
        pickup.picked_up_at = new Date();
        if (notes) pickup.comment = `${pickup.comment || ''}\nRider notes: ${notes}`.trim();
        const saved = await pickupRepository.save(pickup);
        return {
          pickup: saved,
          remaining: originalEstimated - actualPickedCount,
          pickedUp: actualPickedCount,
          awaitingReceipt: true,
        };
      }
      if (parcelIds && parcelIds.length !== actualPickedCount) {
        throw new BadRequestException(
          'parcel_ids length must match picked_up_count',
        );
      }
      if (actualPickedCount > 0 && originalEstimated > actualPickedCount && !parcelIds) {
        throw new BadRequestException(
          'Select the exact parcels collected for a partial pickup',
        );
      }

      const remaining = originalEstimated - actualPickedCount;
      const occurredAt = new Date();
      if (actualPickedCount === 0) {
        // No parcels were collected. Release the task for reassignment and put
        // any parcels marked OUT_FOR_PICKUP back into the Hub receive queue.
        await this.updateParcelPickupLifecycle(
          pickup.id,
          ParcelStatus.PENDING,
          ParcelTrackingActorType.RIDER,
          riderId,
          undefined,
          undefined,
          parcelRepository,
        );
        pickup.status = PickupRequestStatus.PENDING;
        pickup.assigned_rider_id = null;
        pickup.rider_assigned_at = null;
        pickup.confirmed_at = null;
        if (notes) pickup.comment = `${pickup.comment || ''}\nNo parcels collected: ${notes}`.trim();
        const savedPickup = await pickupRepository.save(pickup);
        return { pickup: savedPickup, remaining, pickedUp: 0 };
      }

      let completedPickup: PickupRequest;
      if (remaining > 0) {
        const completedRequestCode = await this.generateRequestCode(
          pickupRepository,
        );
        completedPickup = pickupRepository.create({
          merchant_id: pickup.merchant_id,
          store_id: pickup.store_id,
          hub_id: pickup.hub_id,
          request_code: completedRequestCode,
          estimated_parcels: actualPickedCount,
          actual_parcels: actualPickedCount,
          picked_up_count: actualPickedCount,
          status: PickupRequestStatus.PICKED_UP,
          picked_up_at: occurredAt,
          completed_by_rider_id: riderId,
          comment: notes
            ? `Partial pickup from ${pickup.request_code}. Rider notes: ${notes}`
            : `Partial pickup from ${pickup.request_code}`,
          requested_at: pickup.requested_at,
        });
        completedPickup = await pickupRepository.save(completedPickup);
        await this.updateParcelPickupLifecycle(
          pickup.id,
          ParcelStatus.PICKED_UP,
          ParcelTrackingActorType.RIDER,
          riderId,
          parcelIds,
          completedPickup.id,
          parcelRepository,
        );
        await this.updateParcelPickupLifecycle(
          pickup.id,
          ParcelStatus.PENDING,
          ParcelTrackingActorType.RIDER,
          riderId,
          undefined,
          undefined,
          parcelRepository,
        );

        pickup.estimated_parcels = remaining;
        pickup.actual_parcels = remaining;
        pickup.status = PickupRequestStatus.PENDING;
        pickup.assigned_rider_id = null;
        pickup.rider_assigned_at = null;
        pickup.confirmed_at = null;
        if (notes) {
          pickup.comment = `${pickup.comment || ''}\nPartial pickup: ${actualPickedCount} collected, ${remaining} remaining. ${notes}`.trim();
        }
        await pickupRepository.save(pickup);
      } else {
        pickup.status = PickupRequestStatus.PICKED_UP;
        pickup.picked_up_at = occurredAt;
        pickup.picked_up_count = actualPickedCount;
        pickup.actual_parcels = actualPickedCount;
        pickup.completed_by_rider_id = riderId;
        pickup.assigned_rider_id = null;
        pickup.rider_assigned_at = null;
        pickup.confirmed_at = null;
        if (notes) pickup.comment = `${pickup.comment || ''}\nRider notes: ${notes}`.trim();
        completedPickup = await pickupRepository.save(pickup);
        await this.updateParcelPickupLifecycle(
          pickup.id,
          ParcelStatus.PICKED_UP,
          ParcelTrackingActorType.RIDER,
          riderId,
          parcelIds,
          undefined,
          parcelRepository,
        );
      }

      this.logger.log(
        `Pickup ${pickup.request_code} completed by rider ${riderId}. ` +
          `Picked: ${actualPickedCount}, remaining: ${remaining}.`,
      );
      return { pickup: completedPickup, remaining, pickedUp: actualPickedCount };
    });
  }

  /**
   * Bulk assign pickup requests to rider (Hub Manager)
   *
   * @param pickupIds - Array of pickup request IDs
   * @param riderId - Rider ID to assign
   * @param hubId - Hub Manager's hub ID
   * @returns Summary of assignment results
   */
  async bulkAssignPickupsToRider(
    pickupIds: string[],
    riderId: string,
    hubId: string | null,
    notes?: string,
  ): Promise<{
    success: number;
    failed: number;
    results: { pickupId: string; success: boolean; message: string }[];
  }> {
    // Verify rider exists and is active
    const rider = await this.riderRepository.findOne({
      where: { id: riderId },
    });

    if (!rider) {
      throw new NotFoundException('Rider not found');
    }

    if (!rider.is_active) {
      throw new BadRequestException('Cannot assign to inactive rider');
    }

    // Verify rider belongs to the same hub (only for hub managers, not admin)
    if (hubId && rider.hub_id !== hubId) {
      throw new ForbiddenException('Rider does not belong to your hub');
    }

    const results: { pickupId: string; success: boolean; message: string }[] =
      [];
    let successCount = 0;
    let failedCount = 0;

    for (const pickupId of pickupIds) {
      try {
        const pickup = await this.pickupRequestRepository.findOne({
          where: { id: pickupId },
        });

        if (!pickup) {
          results.push({
            pickupId,
            success: false,
            message: 'Pickup request not found',
          });
          failedCount++;
          continue;
        }

        // Hub validation: only enforce for hub managers (when hubId is provided)
        if (hubId && pickup.hub_id !== hubId) {
          results.push({
            pickupId,
            success: false,
            message: 'Pickup does not belong to your hub',
          });
          failedCount++;
          continue;
        }

        if (pickup.status !== PickupRequestStatus.PENDING) {
          results.push({
            pickupId,
            success: false,
            message: `Invalid status: ${pickup.status}`,
          });
          failedCount++;
          continue;
        }

        if (pickup.assigned_rider_id) {
          results.push({
            pickupId,
            success: false,
            message: 'Already assigned to a rider',
          });
          failedCount++;
          continue;
        }

        // Assign rider
        await this.reconcileReceivedParcels(pickupId);
        const reconciled = await this.pickupRequestRepository.findOneByOrFail({ id: pickupId });
        if (reconciled.status !== PickupRequestStatus.PENDING) {
          throw new BadRequestException('No parcels remain to collect for this pickup');
        }
        pickup.estimated_parcels = reconciled.estimated_parcels;
        pickup.actual_parcels = reconciled.actual_parcels;
        pickup.assigned_rider_id = riderId;
        pickup.rider_assigned_at = new Date();
        pickup.status = PickupRequestStatus.CONFIRMED;
        pickup.confirmed_at = new Date();

        if (notes) {
          pickup.comment = pickup.comment
            ? `${pickup.comment}\nAssignment notes: ${notes}`
            : `Assignment notes: ${notes}`;
        }

        await this.pickupRequestRepository.save(pickup);
        await this.updateParcelPickupLifecycle(
          pickup.id,
          ParcelStatus.OUT_FOR_PICKUP,
          ParcelTrackingActorType.HUB,
          hubId || rider.hub_id,
        );
        results.push({
          pickupId,
          success: true,
          message: 'Assigned successfully',
        });
        successCount++;
      } catch (error) {
        results.push({ pickupId, success: false, message: error.message });
        failedCount++;
      }
    }

    this.logger.log(
      `Bulk assign pickups to rider ${riderId}: ${successCount} success, ${failedCount} failed`,
    );

    return { success: successCount, failed: failedCount, results };
  }

  /**
   * Get pickup requests with remaining parcels (Hub Manager)
   * Shows pickups that were partially completed and have remaining parcels to pick up
   *
   * @param hubId - Hub ID
   * @param page - Page number
   * @param limit - Items per page
   */
  async getPickupsWithRemaining(
    hubId: string,
    page: number = 1,
    limit: number = 20,
  ) {
    const skip = (page - 1) * limit;

    // Find PICKED_UP requests where picked_up_count < estimated_parcels
    const queryBuilder = this.pickupRequestRepository
      .createQueryBuilder('pickup')
      .leftJoinAndSelect('pickup.store', 'store')
      .leftJoinAndSelect('pickup.merchant', 'merchant')
      .where('pickup.hub_id = :hubId', { hubId })
      .andWhere('pickup.status = :status', {
        status: PickupRequestStatus.PICKED_UP,
      })
      .andWhere('pickup.picked_up_count < pickup.estimated_parcels')
      .orderBy('pickup.picked_up_at', 'DESC')
      .skip(skip)
      .take(limit);

    const [pickups, total] = await queryBuilder.getManyAndCount();

    // Map with remaining count
    const items = pickups.map((p) => ({
      id: p.id,
      store_name: p.store?.business_name || 'Unknown Store',
      store_phone: p.store?.phone_number || 'N/A',
      pickup_location: p.store?.business_address || 'N/A',
      estimated_parcels: p.estimated_parcels,
      picked_up_count: p.picked_up_count,
      remaining_count: p.estimated_parcels - p.picked_up_count,
      status: p.status,
      picked_up_at: p.picked_up_at,
      comment: p.comment,
    }));

    return {
      pickups: items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Create new pickup request for remaining parcels (Hub Manager)
   * Use this to create a new pickup request from an existing one with remaining parcels
   *
   * @param originalPickupId - Original pickup request ID
   * @param hubId - Hub Manager's hub ID
   */
  async createPickupForRemaining(
    originalPickupId: string,
    hubId: string,
  ): Promise<PickupRequest> {
    const original = await this.pickupRequestRepository.findOne({
      where: { id: originalPickupId },
      relations: ['store'],
    });

    if (!original) {
      throw new NotFoundException('Original pickup request not found');
    }

    if (original.hub_id !== hubId) {
      throw new ForbiddenException('Pickup does not belong to your hub');
    }

    const remaining = original.estimated_parcels - original.picked_up_count;

    if (remaining <= 0) {
      throw new BadRequestException(
        'No remaining parcels to create pickup for',
      );
    }

    // Create new pickup request for remaining parcels with auto-generated request_code
    const requestCode = await this.generateRequestCode();

    const newPickup = this.pickupRequestRepository.create({
      merchant_id: original.merchant_id,
      store_id: original.store_id,
      hub_id: original.hub_id,
      request_code: requestCode,
      estimated_parcels: remaining,
      actual_parcels: 0,
      picked_up_count: 0,
      comment: `Remaining from pickup ${original.request_code || original.id}`,
      status: PickupRequestStatus.PENDING,
      requested_at: new Date(),
    });

    const saved = await this.pickupRequestRepository.save(newPickup);

    this.logger.log(
      `Created pickup ${requestCode} for ${remaining} remaining parcels from ${original.request_code || originalPickupId}`,
    );

    return saved;
  }
}
