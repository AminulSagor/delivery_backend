import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
  InternalServerErrorException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import {
  DeliveryVerification,
  DeliveryVerificationStatus,
  OtpBypassRequestStatus,
  OtpRecipientType,
} from './entities/delivery-verification.entity';
import {
  Parcel,
  CodStatus,
  HubConfirmationStatus,
  ParcelStatus,
  PaymentStatus,
  REASON_REQUIRED_STATUSES,
} from '../parcels/entities/parcel.entity';
import { ParcelTrackingActorType } from '../parcels/parcel-tracking.types';
import {
  ReturnChargeConfiguration,
  ReturnStatus,
} from '../pricing/entities/return-charge-configuration.entity';
import { PricingZone } from '../common/enums/pricing-zone.enum';
import { UserRole } from '../common/enums/user-role.enum';
import { SmsService } from '../utils/sms.service';

const OTP_BYPASS_STATUS = {
  NONE: 'NONE' as OtpBypassRequestStatus,
  PENDING: 'PENDING' as OtpBypassRequestStatus,
  APPROVED: 'APPROVED' as OtpBypassRequestStatus,
  REJECTED: 'REJECTED' as OtpBypassRequestStatus,
};

type OtpDispatch = {
  verification: DeliveryVerification;
  trackingNumber: string;
  phone: string;
  code: string;
  hash: string;
};

@Injectable()
export class DeliveryVerificationsService implements OnModuleInit {
  private readonly logger = new Logger(DeliveryVerificationsService.name);

  constructor(
    @InjectRepository(DeliveryVerification)
    private readonly deliveryVerificationRepo: Repository<DeliveryVerification>,
    @InjectRepository(Parcel)
    private readonly parcelRepo: Repository<Parcel>,
    private readonly smsService: SmsService,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit() {
    if (
      this.demoOtpEnabled() &&
      this.configService.get('NODE_ENV') !== 'test'
    ) {
      throw new Error('Delivery demo OTP is allowed only with NODE_ENV=test');
    }
  }

  private demoOtpEnabled() {
    return (
      this.configService
        .get<string>('OTP_DEFAULT_ENABLED', 'false')
        .toLowerCase() === 'true'
    );
  }

  private otpDecision(
    parcel: Parcel,
    outcome: ParcelStatus,
    collectedAmount: number,
  ) {
    const expectedAmount = Number(parcel.cod_amount || 0);
    const hasDifference =
      Math.round(expectedAmount * 100) !== Math.round(collectedAmount * 100);
    const required =
      outcome !== ParcelStatus.DELIVERY_RESCHEDULED &&
      !(
        outcome === ParcelStatus.DELIVERED &&
        expectedAmount > 0 &&
        !hasDifference
      );
    const customer =
      (outcome === ParcelStatus.DELIVERED ||
        outcome === ParcelStatus.EXCHANGE) &&
      expectedAmount === 0 &&
      collectedAmount === 0;
    const merchantPhone = parcel.store?.merchant?.user?.phone?.trim() || null;
    const customerPhone = parcel.customer_phone?.trim() || null;
    return {
      expectedAmount,
      hasDifference,
      required,
      merchantPhone,
      customerPhone,
      recipient: customer
        ? OtpRecipientType.CUSTOMER
        : OtpRecipientType.MERCHANT,
      phone: customer ? customerPhone : merchantPhone,
    };
  }

  private matchesCurrentOtpPolicy(
    attempt: DeliveryVerification,
    parcel: Parcel,
  ) {
    const policy = this.otpDecision(
      parcel,
      attempt.selected_status,
      Number(attempt.collected_amount),
    );
    return (
      Number(attempt.expected_cod_amount) === policy.expectedAmount &&
      attempt.requires_otp_verification === policy.required &&
      attempt.otp_recipient_type === policy.recipient &&
      (attempt.otp_sent_to_phone ?? null) === policy.phone
    );
  }

  private retireAttempt(attempt: DeliveryVerification) {
    attempt.otp_code = null;
    attempt.otp_expires_at = null;
    attempt.verification_status = DeliveryVerificationStatus.OTP_FAILED;
    if (attempt.otp_bypass_request_status === OTP_BYPASS_STATUS.PENDING) {
      attempt.otp_bypass_request_status = OTP_BYPASS_STATUS.REJECTED;
      attempt.otp_bypass_reviewed_at = new Date();
      attempt.otp_bypass_rejection_reason =
        'Parcel details changed. A new attempt is required.';
    }
  }

  private isVerificationFinalized(verification: DeliveryVerification): boolean {
    return (
      verification.verification_status ===
        DeliveryVerificationStatus.OTP_VERIFIED ||
      verification.verification_status === DeliveryVerificationStatus.COMPLETED
    );
  }

  private resetOtpBypassRequestState(verification: DeliveryVerification): void {
    verification.otp_bypass_request_status = OTP_BYPASS_STATUS.NONE;
    verification.otp_bypass_request_reason = null;
    verification.otp_bypass_requested_at = null;
    verification.otp_bypass_reviewed_at = null;
    verification.otp_bypass_reviewed_by_hub_manager_id = null;
    verification.otp_bypass_rejection_reason = null;
  }

  private resolveVerificationHubId(
    verification: DeliveryVerification,
  ): string | null {
    return (
      verification.parcel?.current_hub_id ||
      verification.parcel?.assignedRider?.hub_id ||
      verification.rider?.hub_id ||
      null
    );
  }

  private getParcelTxPrefixForCompletedStatus(
    status: ParcelStatus,
  ): 'MF' | 'ME' | 'MR' | null {
    switch (status) {
      case ParcelStatus.DELIVERED:
        return 'MF';
      case ParcelStatus.EXCHANGE:
        return 'ME';
      case ParcelStatus.RETURNED:
      case ParcelStatus.PAID_RETURN:
        return 'MR';
      default:
        return null;
    }
  }

  private async generateParcelTxIdForCompletion(
    parcels: Repository<Parcel>,
    prefix: 'MF' | 'ME' | 'MR',
    date: Date,
    currentParcelId: string,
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

    const existing = await parcels.findOne({
      where: { parcel_tx_id: txId },
      select: ['id'],
    });

    if (existing && existing.id !== currentParcelId) {
      if (retryCount >= 20) {
        throw new InternalServerErrorException(
          'Unable to generate unique parcel display ID',
        );
      }

      return this.generateParcelTxIdForCompletion(
        parcels,
        prefix,
        date,
        currentParcelId,
        retryCount + 1,
      );
    }

    return txId;
  }

  private readonly deliveryReadyStatuses = [
    ParcelStatus.ASSIGNED_TO_RIDER,
    ParcelStatus.OUT_FOR_DELIVERY,
  ];

  private isCurrentAssignment(
    verification: DeliveryVerification,
    parcel: Parcel,
  ) {
    return (
      this.deliveryReadyStatuses.includes(parcel.status) &&
      parcel.assigned_rider_id === verification.rider_id &&
      (!parcel.assigned_at ||
        verification.delivery_attempted_at >= parcel.assigned_at)
    );
  }

  private async lockParcel(manager: EntityManager, parcelId: string) {
    const parcel = await manager.getRepository(Parcel).findOne({
      where: { id: parcelId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!parcel) {
      throw new NotFoundException('Parcel not found');
    }
    return parcel;
  }

  private async withActiveAttempt<T>(
    verificationId: string,
    action: (
      verification: DeliveryVerification,
      manager: EntityManager,
    ) => Promise<T>,
  ): Promise<T> {
    return this.parcelRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(DeliveryVerification);
      const reference = await repo.findOne({
        where: { id: verificationId },
        select: ['id', 'parcel_id'],
      });
      if (!reference) {
        throw new NotFoundException('Verification not found');
      }
      const parcel = await this.lockParcel(manager, reference.parcel_id);
      const current = await repo.findOne({
        where: { parcel_id: parcel.id },
        order: { created_at: 'DESC', id: 'DESC' },
        relations: [
          'parcel',
          'parcel.assignedRider',
          'parcel.store',
          'parcel.store.merchant',
          'parcel.store.merchant.user',
          'rider',
        ],
      });
      if (
        !current ||
        current.id !== verificationId ||
        this.isVerificationFinalized(current) ||
        !this.isCurrentAssignment(current, parcel) ||
        !this.matchesCurrentOtpPolicy(current, current.parcel)
      ) {
        throw new BadRequestException('This verification is no longer active');
      }
      return action(current, manager);
    });
  }

  /** Record the proposed outcome and initiate its verification when required. */
  async initiateDelivery(
    parcelId: string,
    riderId: string,
    selectedStatus: ParcelStatus,
    submittedAmount: number,
    reason?: string,
  ) {
    const { response, send } = await this.parcelRepo.manager.transaction(
      async (manager) => {
        const locked = await this.lockParcel(manager, parcelId);
        if (locked.assigned_rider_id !== riderId) {
          throw new NotFoundException(
            'Parcel not found or not assigned to you',
          );
        }
        return this.initiateAttempt(
          manager,
          parcelId,
          riderId,
          selectedStatus,
          submittedAmount,
          reason,
        );
      },
    );
    return send
      ? { ...response, ...(await this.sendReservedOtp(send)) }
      : response;
  }

  private async initiateAttempt(
    manager: EntityManager,
    parcelId: string,
    riderId: string,
    selectedStatus: ParcelStatus,
    submittedAmount: number,
    reason?: string,
  ) {
    const verifications = manager.getRepository(DeliveryVerification);
    const parcel = await manager.getRepository(Parcel).findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: ['store', 'store.merchant', 'store.merchant.user'],
    });
    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }
    if (
      parcel.status !== ParcelStatus.ASSIGNED_TO_RIDER &&
      parcel.status !== ParcelStatus.OUT_FOR_DELIVERY
    ) {
      throw new BadRequestException('Parcel is not assigned for delivery');
    }

    // These values are stored in decimal(10, 2) columns.
    if (
      !Number.isFinite(submittedAmount) ||
      submittedAmount < 0 ||
      submittedAmount > 99999999.99
    ) {
      throw new BadRequestException(
        'Collected amount is outside the valid range',
      );
    }
    const noCollection =
      selectedStatus === ParcelStatus.RETURNED ||
      selectedStatus === ParcelStatus.DELIVERY_RESCHEDULED;
    const collectedAmount = noCollection
      ? 0
      : Math.round((submittedAmount + Number.EPSILON) * 100) / 100;
    const policy = this.otpDecision(parcel, selectedStatus, collectedAmount);
    const { expectedAmount, hasDifference, required: otpRequired } = policy;
    const reasonRequired =
      hasDifference ||
      (REASON_REQUIRED_STATUSES as readonly ParcelStatus[]).includes(
        selectedStatus,
      );
    const trimmedReason = reason?.trim() || null;
    if (
      (reasonRequired || trimmedReason) &&
      (!trimmedReason ||
        trimmedReason.length < 10 ||
        trimmedReason.length > 500)
    ) {
      throw new BadRequestException(
        'Provide a reason between 10 and 500 characters',
      );
    }

    const existing = await verifications.findOne({
      where: { parcel_id: parcelId },
      order: { created_at: 'DESC', id: 'DESC' },
    });
    if (existing && this.isVerificationFinalized(existing)) {
      const previousOutcomeAt =
        existing.delivery_completed_at ?? existing.delivery_attempted_at;
      // A new assignment can only follow a Hub correction, reschedule or reassignment
      // through the Hub queue. A retry within the same assignment cannot complete twice.
      if (
        !parcel.assigned_at ||
        !previousOutcomeAt ||
        parcel.assigned_at <= previousOutcomeAt
      ) {
        throw new BadRequestException(
          'Delivery has already been completed for this assignment',
        );
      }
    } else if (existing) {
      const sameAssignment = this.isCurrentAssignment(existing, parcel);
      const samePolicy =
        sameAssignment && this.matchesCurrentOtpPolicy(existing, parcel);
      if (
        samePolicy &&
        existing.selected_status === selectedStatus &&
        Number(existing.collected_amount) === collectedAmount &&
        existing.difference_reason === trimmedReason
      ) {
        return {
          response: this.describeInitiation(existing, false),
          send: null,
        };
      }
      if (
        samePolicy &&
        existing.otp_bypass_request_status === OTP_BYPASS_STATUS.PENDING
      ) {
        throw new BadRequestException(
          'An approval request for this parcel is already pending',
        );
      }
      this.retireAttempt(existing);
      await verifications.save(existing);
    }

    const verification = verifications.create({
      parcel_id: parcelId,
      rider_id: riderId,
    });
    Object.assign(verification, {
      selected_status: selectedStatus,
      expected_cod_amount: expectedAmount,
      collected_amount: collectedAmount,
      has_amount_difference: hasDifference,
      difference_reason: trimmedReason,
      requires_otp_verification: otpRequired,
      otp_recipient_type: policy.recipient,
      otp_sent_to_phone: policy.phone,
      merchant_phone_used: policy.merchantPhone,
      customer_phone_used: policy.customerPhone,
      otp_code: null,
      otp_sent_at: null,
      otp_expires_at: null,
      otp_attempts: 0,
      otp_verified_at: null,
      otp_verified_by: null,
      merchant_approved: false,
      merchant_approved_at: null,
      verification_status: DeliveryVerificationStatus.PENDING,
      delivery_attempted_at: new Date(),
    });
    this.resetOtpBypassRequestState(verification);
    await verifications.save(verification);

    if (!otpRequired) {
      await this.completeDelivery(verification, manager);
      return {
        response: this.describeInitiation(verification, true),
        send: null,
      };
    }
    const send = await this.reserveOtp(verification, parcel, verifications);
    return { response: this.describeInitiation(verification, false), send };
  }

  private describeInitiation(
    verification: DeliveryVerification,
    completed: boolean,
  ) {
    const otp = this.otpState(verification);
    const collected = Number(verification.collected_amount);
    const expected = Number(verification.expected_cod_amount);
    return {
      success: true,
      verification_id: verification.id,
      selected_status: verification.selected_status,
      expected_amount: expected,
      collected_amount: collected,
      has_difference: verification.has_amount_difference,
      difference: Math.round((collected - expected) * 100) / 100,
      reason: verification.difference_reason,
      otp_required: verification.requires_otp_verification,
      ...otp,
      action_completed: completed,
      message: completed ? 'Delivery attempt completed.' : otp.message,
    };
  }

  private otpState(verification: DeliveryVerification) {
    const required = verification.requires_otp_verification;
    const available =
      required &&
      (verification.verification_status === DeliveryVerificationStatus.OTP_SENT ||
        (verification.verification_status === DeliveryVerificationStatus.PENDING &&
          !!verification.otp_code)) &&
      !!verification.otp_expires_at &&
      verification.otp_expires_at.getTime() > Date.now() &&
      verification.otp_attempts < 3;
    const phone = required ? verification.otp_sent_to_phone : null;
    return {
      otp_sent:
        available &&
        verification.verification_status ===
          DeliveryVerificationStatus.OTP_SENT,
      otp_available: available,
      otp_sent_to: required ? verification.otp_recipient_type : null,
      otp_phone: phone ? this.maskPhone(phone) : null,
      otp_expires_at: available ? verification.otp_expires_at : null,
      hub_approval_available: required,
      message: available
        ? 'Enter the OTP for the ' +
          verification.otp_recipient_type.toLowerCase() +
          '.'
        : 'OTP is unavailable. You can retry or request Hub or Admin approval.',
    };
  }

  async requestOtp(
    verificationId: string,
    riderId: string,
    differenceReason: string,
  ) {
    return this.sendExistingOtp(verificationId, riderId, differenceReason);
  }

  private async sendExistingOtp(
    verificationId: string,
    riderId: string,
    differenceReason?: string,
  ) {
    const { response, send } = await this.withActiveAttempt(
      verificationId,
      async (verification, manager) => {
        if (
          verification.parcel.assigned_rider_id !== riderId ||
          verification.rider_id !== riderId
        ) {
          throw new ForbiddenException(
            'You are not authorized to request this OTP',
          );
        }
        if (
          !verification.requires_otp_verification ||
          this.isVerificationFinalized(verification)
        ) {
          throw new BadRequestException('This attempt is not awaiting OTP');
        }
        if (verification.otp_sent_at) {
          const remaining = Math.ceil(
            (60000 - (Date.now() - verification.otp_sent_at.getTime())) / 1000,
          );
          if (remaining > 0) {
            throw new BadRequestException(
              'Please wait ' + remaining + ' seconds before resending OTP',
            );
          }
        }
        if (differenceReason !== undefined && !verification.difference_reason) {
          const trimmedReason = differenceReason.trim();
          if (trimmedReason.length < 10 || trimmedReason.length > 500) {
            throw new BadRequestException(
              'Provide a reason between 10 and 500 characters',
            );
          }
          if (
            verification.otp_bypass_request_status === OTP_BYPASS_STATUS.PENDING
          ) {
            throw new BadRequestException(
              'The reason cannot change while approval is pending',
            );
          }
          verification.difference_reason = trimmedReason;
        }

        const repo = manager.getRepository(DeliveryVerification);
        const send = await this.reserveOtp(
          verification,
          verification.parcel,
          repo,
        );
        return {
          response: { success: true, ...this.otpState(verification) },
          send,
        };
      },
    );
    return send
      ? { ...response, ...(await this.sendReservedOtp(send)) }
      : response;
  }

  private async reserveOtp(
    verification: DeliveryVerification,
    parcel: Parcel,
    repo: Repository<DeliveryVerification>,
  ): Promise<OtpDispatch | null> {
    const phone = verification.otp_sent_to_phone;
    if (!phone) return null;

    const code = this.generateOtp();
    const hash = await bcrypt.hash(code, 10);
    verification.otp_code = hash;
    verification.otp_sent_at = new Date();
    verification.otp_expires_at = new Date(Date.now() + 300000);
    verification.otp_attempts = 0;
    verification.verification_status = DeliveryVerificationStatus.PENDING;
    await repo.save(verification);
    return {
      verification,
      trackingNumber: parcel.tracking_number,
      phone,
      code,
      hash,
    };
  }

  private async sendReservedOtp({
    verification,
    phone,
    code,
    hash,
    trackingNumber,
  }: OtpDispatch) {
    // The reservation is committed. The provider never holds the parcel lock.
    const sent = await this.sendOtpSms(
      phone,
      code,
      trackingNumber,
      verification.selected_status,
      Number(verification.expected_cod_amount),
      Number(verification.collected_amount),
      verification.difference_reason || undefined,
      verification.otp_recipient_type,
    );
    const status = sent
      ? DeliveryVerificationStatus.OTP_SENT
      : DeliveryVerificationStatus.PENDING;
    const updated = await this.parcelRepo.manager.transaction(
      async (manager) => {
        const parcel = await this.lockParcel(manager, verification.parcel_id);
        if (!this.isCurrentAssignment(verification, parcel)) return null;
        return manager.getRepository(DeliveryVerification).update(
          {
            id: verification.id,
            otp_code: hash,
            verification_status: DeliveryVerificationStatus.PENDING,
          },
          {
            verification_status: status,
            ...(sent ? {} : { otp_code: null, otp_expires_at: null }),
          },
        );
      },
    );
    if (!updated?.affected) {
      return {
        ...this.otpState(verification),
        otp_available: false,
        otp_sent: false,
        message: 'This verification changed. Refresh the delivery attempt.',
      };
    }
    verification.verification_status = status;
    if (!sent) {
      verification.otp_code = null;
      verification.otp_expires_at = null;
    }
    return {
      ...this.otpState(verification),
      message: sent
        ? 'OTP sent to the ' +
          verification.otp_recipient_type.toLowerCase() +
          '.'
        : 'OTP could not be sent. You can retry or request Hub or Admin approval.',
    };
  }

  /**
   * Verify OTP - Step 3
   * Rider enters OTP received from merchant
   */
  async verifyOtp(verificationId: string, riderId: string, otpCode: string) {
    const result = await this.withActiveAttempt(
      verificationId,
      async (verification, manager) => {
        // Verify rider owns this verification
        if (
          verification.parcel.assigned_rider_id !== riderId ||
          verification.rider_id !== riderId
        ) {
          throw new ForbiddenException(
            'You are not authorized to verify OTP for this delivery',
          );
        }

        if (
          !verification.otp_code ||
          (verification.verification_status !==
            DeliveryVerificationStatus.OTP_SENT &&
            verification.verification_status !==
              DeliveryVerificationStatus.PENDING)
        ) {
          throw new BadRequestException(
            'No active OTP. Please request a new code.',
          );
        }

        // Check expiry
        if (
          !verification.otp_expires_at ||
          new Date() > verification.otp_expires_at
        ) {
          throw new BadRequestException(
            'OTP expired. Please request a new OTP.',
          );
        }

        // Check attempts
        if (verification.otp_attempts >= 3) {
          verification.verification_status =
            DeliveryVerificationStatus.OTP_FAILED;
          throw new BadRequestException(
            'Maximum OTP attempts exceeded. Please contact support.',
          );
        }

        const isValid = await bcrypt.compare(otpCode, verification.otp_code);

        if (!isValid) {
          verification.otp_attempts += 1;
          if (verification.otp_attempts >= 3) {
            verification.verification_status =
              DeliveryVerificationStatus.OTP_FAILED;
          }
          await manager.getRepository(DeliveryVerification).save(verification);

          const remainingAttempts = 3 - verification.otp_attempts;
          return {
            error:
              'Invalid OTP. Attempts remaining: ' + remainingAttempts + '.',
          };
        }

        // OTP verified - complete delivery
        verification.otp_verified_at = new Date();
        verification.otp_verified_by = verification.otp_recipient_type;
        verification.merchant_approved = true;
        verification.merchant_approved_at = new Date();
        verification.verification_status =
          DeliveryVerificationStatus.OTP_VERIFIED;

        if (
          verification.otp_bypass_request_status === OTP_BYPASS_STATUS.PENDING
        ) {
          verification.otp_bypass_request_status = OTP_BYPASS_STATUS.REJECTED;
          verification.otp_bypass_reviewed_at = new Date();
          verification.otp_bypass_rejection_reason =
            'Closed automatically because OTP was verified successfully.';
          verification.otp_bypass_reviewed_by_hub_manager_id = null;
        }

        await this.completeDelivery(verification, manager);

        const verifiedBy =
          verification.otp_recipient_type === OtpRecipientType.CUSTOMER
            ? 'customer'
            : 'merchant';
        this.logger.log(
          `[OTP VERIFIED] Parcel: ${verification.parcel.tracking_number}, ` +
            `Status: ${verification.selected_status}, Verified by: ${verifiedBy}`,
        );

        return {
          success: true,
          verified: true,
          action_completed: true,
          message: 'OTP verified successfully. Delivery completed.',
        };
      },
    );
    if (result.error) {
      throw new BadRequestException(result.error);
    }
    return result;
  }

  /**
   * Resend OTP
   */
  async resendOtp(verificationId: string, riderId: string) {
    return this.sendExistingOtp(verificationId, riderId);
  }

  /**
   * Rider requests hub manager approval to complete without OTP.
   */
  async requestHubApproval(
    verificationId: string,
    riderId: string,
    requestReason?: string,
  ) {
    return this.withActiveAttempt(
      verificationId,
      async (verification, manager) => {
        if (
          verification.parcel.assigned_rider_id !== riderId ||
          verification.rider_id !== riderId
        ) {
          throw new ForbiddenException(
            'You are not authorized to request hub approval for this delivery',
          );
        }

        if (!verification.requires_otp_verification) {
          throw new BadRequestException(
            'This delivery does not require OTP verification',
          );
        }

        if (this.isVerificationFinalized(verification)) {
          throw new BadRequestException('Delivery already verified');
        }

        const approvalRequestableStatuses = [
          DeliveryVerificationStatus.PENDING,
          DeliveryVerificationStatus.OTP_SENT,
          DeliveryVerificationStatus.OTP_FAILED,
        ];
        if (
          !approvalRequestableStatuses.includes(
            verification.verification_status,
          )
        ) {
          throw new BadRequestException(
            'This action cannot be submitted for hub approval in its current state.',
          );
        }

        if (
          verification.otp_bypass_request_status === OTP_BYPASS_STATUS.PENDING
        ) {
          throw new BadRequestException(
            'Hub approval request is already pending',
          );
        }

        const normalizedRequestReason = requestReason?.trim() || null;

        verification.otp_bypass_request_status = OTP_BYPASS_STATUS.PENDING;
        verification.otp_bypass_request_reason = normalizedRequestReason;
        verification.otp_bypass_requested_at = new Date();
        verification.otp_bypass_reviewed_at = null;
        verification.otp_bypass_reviewed_by_hub_manager_id = null;
        verification.otp_bypass_rejection_reason = null;

        await manager.getRepository(DeliveryVerification).save(verification);

        this.logger.log(
          `[OTP BYPASS REQUESTED] Verification: ${verification.id}, Parcel: ${verification.parcel.tracking_number}`,
        );

        return {
          success: true,
          request_submitted: true,
          verification_id: verification.id,
          otp_bypass_status: verification.otp_bypass_request_status,
          requested_at: verification.otp_bypass_requested_at,
          poll_url: `/delivery-verifications/${verification.id}`,
          message:
            'Request sent to hub manager. You can complete delivery without OTP after approval.',
        };
      },
    );
  }

  /**
   * Hub Manager: Get pending OTP bypass requests for current hub.
   */
  async getPendingHubApprovalRequests(
    hubId: string | null,
    userRole: string = UserRole.HUB_MANAGER,
  ) {
    const isAdmin = userRole === UserRole.ADMIN;
    if (!isAdmin && !hubId) {
      throw new ForbiddenException(
        'Hub Manager is not assigned to any hub. Please contact admin.',
      );
    }

    const candidates = await this.deliveryVerificationRepo
      .createQueryBuilder('verification')
      .leftJoinAndSelect('verification.parcel', 'parcel')
      .leftJoinAndSelect('parcel.store', 'store')
      .leftJoinAndSelect('store.merchant', 'merchant')
      .leftJoinAndSelect('merchant.user', 'merchantUser')
      .leftJoinAndSelect('verification.rider', 'rider')
      .leftJoinAndSelect('rider.user', 'riderUser')
      .where('verification.otp_bypass_request_status = :status', {
        status: OTP_BYPASS_STATUS.PENDING,
      })
      .andWhere('parcel.assigned_rider_id = verification.rider_id')
      .andWhere('parcel.status IN (:...deliveryReadyStatuses)', {
        deliveryReadyStatuses: this.deliveryReadyStatuses,
      })
      .andWhere(
        '(parcel.assigned_at IS NULL OR verification.delivery_attempted_at >= parcel.assigned_at)',
      )
      .andWhere(
        isAdmin
          ? '1=1'
          : 'COALESCE(parcel.current_hub_id, rider.hub_id) = :hubId',
        isAdmin ? {} : { hubId },
      )
      .orderBy('verification.otp_bypass_requested_at', 'DESC')
      .getMany();

    const pending = candidates.filter((attempt) =>
      this.matchesCurrentOtpPolicy(attempt, attempt.parcel),
    );
    return {
      success: true,
      total: pending.length,
      data: pending.map((item) => ({
        verification_id: item.id,
        parcel_id: item.parcel_id,
        parcel_tx_id: item.parcel?.parcel_tx_id ?? null,
        merchant_order_id: item.parcel?.merchant_order_id ?? null,
        tracking_number: item.parcel?.tracking_number,
        rider_id: item.rider_id,
        rider_name: item.rider?.user?.full_name || null,
        rider_phone: item.rider?.user?.phone || null,
        selected_status: item.selected_status,
        expected_amount: Number(item.expected_cod_amount),
        collected_amount: Number(item.collected_amount),
        difference: Number(item.amount_difference || 0),
        request_reason: item.otp_bypass_request_reason,
        attempt_reason: item.difference_reason,
        requested_at: item.otp_bypass_requested_at,
        otp_sent_to: item.otp_recipient_type,
        otp_phone: item.otp_sent_to_phone
          ? this.maskPhone(item.otp_sent_to_phone)
          : null,
        otp_expires_at: item.otp_expires_at,
      })),
    };
  }

  /**
   * Hub Manager: Approve OTP bypass request and complete delivery.
   */
  async approveHubApprovalRequest(
    verificationId: string,
    hubId: string | null,
    reviewerId: string | null,
    userRole: string = UserRole.HUB_MANAGER,
  ) {
    const isAdmin = userRole === UserRole.ADMIN;
    if (!isAdmin && !hubId) {
      throw new ForbiddenException(
        'Hub Manager is not assigned to any hub. Please contact admin.',
      );
    }

    return this.withActiveAttempt(
      verificationId,
      async (verification, manager) => {
        if (!isAdmin) {
          const verificationHubId = this.resolveVerificationHubId(verification);
          if (!verificationHubId || verificationHubId !== hubId) {
            throw new ForbiddenException(
              'You are not authorized to review this verification',
            );
          }
        }

        if (!verification.requires_otp_verification) {
          throw new BadRequestException(
            'This delivery does not require OTP verification',
          );
        }

        if (this.isVerificationFinalized(verification)) {
          throw new BadRequestException('Delivery already verified');
        }

        if (
          verification.otp_bypass_request_status !== OTP_BYPASS_STATUS.PENDING
        ) {
          throw new BadRequestException(
            'No pending hub approval request found',
          );
        }

        const approvedAt = new Date();
        verification.otp_bypass_request_status = OTP_BYPASS_STATUS.APPROVED;
        verification.otp_bypass_reviewed_at = approvedAt;
        verification.otp_bypass_reviewed_by_hub_manager_id = reviewerId || null;
        verification.otp_bypass_rejection_reason = null;

        verification.otp_code = null;
        verification.otp_sent_at = null;
        verification.otp_expires_at = null;
        verification.otp_attempts = 0;
        verification.otp_verified_at = approvedAt;
        verification.otp_verified_by = null;
        verification.merchant_approved = true;
        verification.merchant_approved_at = approvedAt;
        verification.verification_status =
          DeliveryVerificationStatus.OTP_VERIFIED;

        await this.completeDelivery(verification, manager);

        this.logger.log(
          `[OTP BYPASS APPROVED] Verification: ${verification.id}, Parcel: ${verification.parcel.tracking_number}, Reviewer: ${reviewerId || 'N/A'}, Role: ${userRole}`,
        );

        return {
          success: true,
          approved: true,
          verification_id: verification.id,
          approval_status: verification.otp_bypass_request_status,
          action_completed: true,
          message: 'Approval granted. Delivery attempt completed.',
        };
      },
    );
  }

  /**
   * Hub Manager: Reject OTP bypass request.
   */
  async rejectHubApprovalRequest(
    verificationId: string,
    hubId: string | null,
    reviewerId: string | null,
    userRole: string = UserRole.HUB_MANAGER,
    rejectionReason: string,
  ) {
    const isAdmin = userRole === UserRole.ADMIN;
    if (!isAdmin && !hubId) {
      throw new ForbiddenException(
        'Hub Manager is not assigned to any hub. Please contact admin.',
      );
    }

    const reason = rejectionReason?.trim();
    if (!reason) {
      throw new BadRequestException('Rejection reason is required');
    }

    return this.withActiveAttempt(
      verificationId,
      async (verification, manager) => {
        if (!isAdmin) {
          const verificationHubId = this.resolveVerificationHubId(verification);
          if (!verificationHubId || verificationHubId !== hubId) {
            throw new ForbiddenException(
              'You are not authorized to review this verification',
            );
          }
        }

        if (this.isVerificationFinalized(verification)) {
          throw new BadRequestException('Delivery already verified');
        }

        if (
          verification.otp_bypass_request_status !== OTP_BYPASS_STATUS.PENDING
        ) {
          throw new BadRequestException(
            'No pending hub approval request found',
          );
        }

        verification.otp_bypass_request_status = OTP_BYPASS_STATUS.REJECTED;
        verification.otp_bypass_reviewed_at = new Date();
        verification.otp_bypass_reviewed_by_hub_manager_id = reviewerId || null;
        verification.otp_bypass_rejection_reason = reason;

        await manager.getRepository(DeliveryVerification).save(verification);

        this.logger.log(
          `[OTP BYPASS REJECTED] Verification: ${verification.id}, Parcel: ${verification.parcel.tracking_number}, Reviewer: ${reviewerId || 'N/A'}, Role: ${userRole}`,
        );

        return {
          success: true,
          approved: false,
          verification_id: verification.id,
          approval_status: verification.otp_bypass_request_status,
          action_completed: false,
          message: 'Approval request declined.',
        };
      },
    );
  }

  /**
   * Get verification details
   */
  async getActiveAttempt(parcelId: string, riderId: string) {
    if (!riderId) {
      throw new ForbiddenException('Rider not found for this account');
    }
    const parcel = await this.parcelRepo.findOne({
      where: { id: parcelId, assigned_rider_id: riderId },
      relations: ['store', 'store.merchant', 'store.merchant.user'],
    });
    if (!parcel) {
      throw new NotFoundException('Parcel not found or not assigned to you');
    }
    const latest = await this.deliveryVerificationRepo.findOne({
      where: { parcel_id: parcelId },
      order: { created_at: 'DESC', id: 'DESC' },
    });
    const active =
      latest &&
      !this.isVerificationFinalized(latest) &&
      this.isCurrentAssignment(latest, parcel) &&
      this.matchesCurrentOtpPolicy(latest, parcel);
    return {
      success: true,
      data: active
        ? {
            verification_id: latest.id,
            can_replace:
              latest.otp_bypass_request_status !== OTP_BYPASS_STATUS.PENDING,
          }
        : null,
    };
  }

  async getOtpPendingParcelIds(parcels: readonly Parcel[], riderId: string) {
    const assigned = new Map(
      parcels
        .filter((parcel) => parcel.assigned_rider_id === riderId)
        .map((parcel) => [parcel.id, parcel]),
    );
    if (!riderId || assigned.size === 0) return new Set<string>();

    // Select the latest attempt before checking its state so an older OTP
    // cannot reappear when a newer attempt is finalized or unavailable.
    const attempts = await this.deliveryVerificationRepo
      .createQueryBuilder('attempt')
      .distinctOn(['attempt.parcel_id'])
      .where('attempt.parcel_id IN (:...parcelIds)', {
        parcelIds: [...assigned.keys()],
      })
      .orderBy('attempt.parcel_id', 'ASC')
      .addOrderBy('attempt.created_at', 'DESC')
      .addOrderBy('attempt.id', 'DESC')
      .getMany();

    const pending = new Set<string>();
    for (const attempt of attempts) {
      const parcel = assigned.get(attempt.parcel_id);
      if (
        parcel &&
        attempt.otp_bypass_request_status !== OTP_BYPASS_STATUS.PENDING &&
        this.isCurrentAssignment(attempt, parcel) &&
        this.matchesCurrentOtpPolicy(attempt, parcel) &&
        this.otpState(attempt).otp_available
      ) {
        pending.add(parcel.id);
      }
    }
    return pending;
  }

  async getVerification(
    verificationId: string,
    userId: string,
    userRole: string,
    hubId?: string | null,
  ) {
    const verification = await this.deliveryVerificationRepo.findOne({
      where: { id: verificationId },
      relations: [
        'parcel',
        'parcel.store',
        'parcel.store.merchant',
        'parcel.store.merchant.user',
        'parcel.assignedRider',
        'parcel.assignedRider.user',
        'rider',
        'rider.user',
      ],
    });

    if (!verification) {
      throw new NotFoundException('Verification not found');
    }

    // Authorization check - compare against USER IDs not entity IDs
    const isRider =
      verification.rider?.user_id === userId ||
      verification.parcel?.assignedRider?.user_id === userId;
    const isMerchant = verification.parcel?.store?.merchant?.user_id === userId;
    const isAdmin = userRole === UserRole.ADMIN;
    const isHubManager =
      userRole === UserRole.HUB_MANAGER &&
      !!hubId &&
      this.resolveVerificationHubId(verification) === hubId;

    if (!isRider && !isMerchant && !isAdmin && !isHubManager) {
      throw new ForbiddenException(
        'You are not authorized to view this verification',
      );
    }

    if (isRider && !this.isVerificationFinalized(verification)) {
      const latest = await this.deliveryVerificationRepo.findOne({
        where: { parcel_id: verification.parcel_id },
        order: { created_at: 'DESC', id: 'DESC' },
        select: ['id'],
      });
      if (
        latest?.id !== verification.id ||
        !this.isCurrentAssignment(verification, verification.parcel) ||
        !this.matchesCurrentOtpPolicy(verification, verification.parcel)
      ) {
        throw new BadRequestException(
          'This attempt is no longer active. Refresh the parcel.',
        );
      }
    }

    // Return different data based on role
    const actionCompleted =
      verification.verification_status === DeliveryVerificationStatus.COMPLETED;
    const approvalPending =
      verification.otp_bypass_request_status === OTP_BYPASS_STATUS.PENDING;
    const approvalDecisionAvailable =
      verification.otp_bypass_request_status === OTP_BYPASS_STATUS.APPROVED ||
      verification.otp_bypass_request_status === OTP_BYPASS_STATUS.REJECTED;
    const nextAction = actionCompleted
      ? 'COMPLETED'
      : approvalPending
        ? 'WAIT_FOR_HUB'
        : verification.otp_bypass_request_status === OTP_BYPASS_STATUS.REJECTED
          ? 'VERIFY_OTP_OR_REQUEST_AGAIN'
          : 'VERIFY_OTP_OR_REQUEST_HUB_APPROVAL';

    const baseData = {
      id: verification.id,
      parcel_tx_id: verification.parcel.parcel_tx_id,
      tracking_number: verification.parcel.tracking_number,
      status: verification.selected_status,
      verification_status: verification.verification_status,
      collected_amount: Number(verification.collected_amount),
      otp_bypass_status: verification.otp_bypass_request_status,
      otp_bypass_request_reason: verification.otp_bypass_request_reason,
      otp_bypass_requested_at: verification.otp_bypass_requested_at,
      otp_bypass_reviewed_at: verification.otp_bypass_reviewed_at,
      otp_bypass_rejection_reason: verification.otp_bypass_rejection_reason,
      action_completed: actionCompleted,
      approval_pending: approvalPending,
      approval_decision_available: approvalDecisionAvailable,
      polling_recommended: approvalPending,
      next_action: nextAction,
    };

    // For Rider: Show relevant data based on verification state
    if (isRider) {
      const isCompleted =
        verification.verification_status ===
        DeliveryVerificationStatus.COMPLETED;

      // If completed, just show the result
      if (isCompleted) {
        return {
          success: true,
          data: {
            ...baseData,
            difference: Number(verification.amount_difference),
            reason: verification.difference_reason,
            completed_at: verification.delivery_completed_at,
          },
        };
      }

      // If pending/OTP_SENT, show OTP info
      return {
        success: true,
        data: {
          ...baseData,
          difference: Number(verification.amount_difference),
          reason: verification.difference_reason,
          ...this.otpState(verification),
        },
      };
    }

    // For Merchant: Show delivery outcome details
    if (isMerchant) {
      return {
        success: true,
        data: {
          ...baseData,
          expected_amount: Number(verification.expected_cod_amount),
          difference: Number(verification.amount_difference),
          reason: verification.difference_reason,
          verified_at: verification.otp_verified_at,
          completed_at: verification.delivery_completed_at,
        },
      };
    }

    if (isHubManager) {
      return {
        success: true,
        data: {
          ...baseData,
          expected_amount: Number(verification.expected_cod_amount),
          difference: Number(verification.amount_difference),
          reason: verification.difference_reason,
          rider_id: verification.rider_id,
          otp_sent_to: verification.otp_recipient_type,
          otp_phone: verification.otp_sent_to_phone
            ? this.maskPhone(verification.otp_sent_to_phone)
            : null,
          otp_expires_at: verification.otp_expires_at,
          otp_bypass_reviewed_by_hub_manager_id:
            verification.otp_bypass_reviewed_by_hub_manager_id,
          completed_at: verification.delivery_completed_at,
        },
      };
    }

    // For Admin: Full audit data
    return {
      success: true,
      data: {
        id: verification.id,
        parcel_id: verification.parcel.id,
        parcel_tx_id: verification.parcel.parcel_tx_id,
        tracking_number: verification.parcel.tracking_number,
        rider_id: verification.rider_id,
        status: verification.selected_status,
        expected_amount: Number(verification.expected_cod_amount),
        collected_amount: Number(verification.collected_amount),
        difference: Number(verification.amount_difference),
        reason: verification.difference_reason,
        verification_status: verification.verification_status,
        otp_recipient: verification.otp_recipient_type,
        otp_verified_by: verification.otp_verified_by,
        otp_attempts: verification.otp_attempts,
        otp_bypass_status: verification.otp_bypass_request_status,
        otp_bypass_request_reason: verification.otp_bypass_request_reason,
        otp_bypass_requested_at: verification.otp_bypass_requested_at,
        otp_bypass_reviewed_at: verification.otp_bypass_reviewed_at,
        otp_bypass_reviewed_by_hub_manager_id:
          verification.otp_bypass_reviewed_by_hub_manager_id,
        otp_bypass_rejection_reason: verification.otp_bypass_rejection_reason,
        attempted_at: verification.delivery_attempted_at,
        completed_at: verification.delivery_completed_at,
      },
    };
  }

  /**
   * Complete delivery - Update parcel status and financial fields
   */
  private async completeDelivery(
    verification: DeliveryVerification,
    manager: EntityManager,
  ) {
    const parcels = manager.getRepository(Parcel);
    const parcel = await parcels.findOne({
      where: { id: verification.parcel_id },
      relations: ['store', 'delivery_coverage_area'],
    });
    if (!parcel || !this.isCurrentAssignment(verification, parcel)) {
      throw new BadRequestException(
        'Parcel assignment changed before completion',
      );
    }

    const selectedStatus = verification.selected_status;
    const collectedAmount = Number(verification.collected_amount) || 0;

    const riderActionAt = new Date();

    // Update the operational status immediately so the rider task leaves Pending.
    // Hub settlement is tracked separately and may correct this action later.
    parcel.status = selectedStatus;
    parcel.delivered_at = riderActionAt;
    parcel.rider_action_status = selectedStatus;
    parcel.rider_action_rider_id = verification.rider_id;
    parcel.rider_action_at = riderActionAt;
    parcel.hub_confirmation_status = HubConfirmationStatus.PENDING;
    parcel.hub_confirmed_at = null;
    parcel.completed_at = null;
    parcel.cod_cleared_at = null;
    parcel.tracking_context = {
      actor_type: ParcelTrackingActorType.RIDER,
      actor_id: verification.rider_id,
      source: 'DELIVERY_VERIFICATION',
    };

    // Regenerate parcel display ID for delivery/exchange/return outcomes.
    // Uses original parcel create date in DDMMYY format.
    const txPrefix = this.getParcelTxPrefixForCompletedStatus(selectedStatus);
    if (txPrefix) {
      const idDate = parcel.created_at
        ? new Date(parcel.created_at)
        : new Date();
      parcel.parcel_tx_id = await this.generateParcelTxIdForCompletion(
        parcels,
        txPrefix,
        idDate,
        parcel.id,
      );
    }

    parcel.admin_notes = verification.difference_reason;

    // ✅ Copy delivery reason from verification to parcel
    if (verification.difference_reason) {
      parcel.return_reason = verification.difference_reason;
    }

    // ✅ FLAG: Mark parcel as UNPAID to merchant (will appear in clearance list)
    parcel.paid_to_merchant = false;

    // ✅ UPDATE FINANCIAL FIELDS based on delivery outcome
    switch (selectedStatus) {
      case ParcelStatus.DELIVERED:
        // Full delivery - COD collected, delivery charge applies, no return charge
        parcel.cod_collected_amount = collectedAmount;
        parcel.delivery_charge_applicable = true;
        parcel.return_charge_applicable = false;
        parcel.return_charge = 0;
        parcel.payment_status = PaymentStatus.COD_COLLECTED;
        parcel.cod_status = CodStatus.PENDING;
        break;

      case ParcelStatus.PARTIAL_DELIVERY:
        // Partial delivery - partial COD, both delivery and return charges apply
        parcel.cod_collected_amount = collectedAmount;
        parcel.delivery_charge_applicable = true;
        parcel.return_charge_applicable = true;
        parcel.return_charge = await this.calculateReturnCharge(
          manager,
          parcel,
          ReturnStatus.PARTIAL_DELIVERY,
        );
        parcel.payment_status = PaymentStatus.COD_COLLECTED;
        parcel.cod_status = CodStatus.PENDING;
        break;

      case ParcelStatus.EXCHANGE:
        // Exchange - may have partial COD, both charges apply
        parcel.cod_collected_amount = collectedAmount;
        parcel.delivery_charge_applicable = true;
        parcel.return_charge_applicable = true;
        parcel.return_charge = await this.calculateReturnCharge(
          manager,
          parcel,
          ReturnStatus.EXCHANGE,
        );
        parcel.payment_status = PaymentStatus.COD_COLLECTED;
        parcel.cod_status = CodStatus.PENDING;
        break;

      case ParcelStatus.PAID_RETURN:
        // Paid return - return fee collected, no delivery charge, return charge applies
        parcel.cod_collected_amount = collectedAmount; // Return fee collected
        parcel.delivery_charge_applicable = false;
        parcel.return_charge_applicable = true;
        parcel.return_charge = await this.calculateReturnCharge(
          manager,
          parcel,
          ReturnStatus.PAID_RETURN,
        );
        parcel.payment_status = PaymentStatus.COD_COLLECTED;
        parcel.cod_status = CodStatus.PENDING;
        break;

      case ParcelStatus.RETURNED:
        // Full return - no COD, no delivery charge, return charge applies
        parcel.cod_collected_amount = 0;
        parcel.delivery_charge_applicable = false;
        parcel.return_charge_applicable = true;
        parcel.return_charge = await this.calculateReturnCharge(
          manager,
          parcel,
          ReturnStatus.RETURNED,
        );
        parcel.payment_status = PaymentStatus.UNPAID; // No payment collected
        parcel.cod_status = CodStatus.NOT_APPLICABLE;
        break;

      case ParcelStatus.DELIVERY_RESCHEDULED:
        // Rescheduled - no financial changes yet
        // The count is incremented only when the hub confirms this action.
        parcel.cod_collected_amount = 0;
        parcel.delivery_charge_applicable = false;
        parcel.return_charge_applicable = false;
        parcel.return_charge = 0;
        parcel.payment_status = PaymentStatus.UNPAID; // Pending delivery
        parcel.cod_status = CodStatus.NOT_APPLICABLE;
        break;

      default:
        // For any other status, just update basic fields
        parcel.cod_collected_amount = collectedAmount;
        break;
    }

    await parcels.save(parcel);

    // Update verification
    verification.delivery_completed_at = new Date();
    verification.verification_status = DeliveryVerificationStatus.COMPLETED;
    verification.otp_code = null;
    await manager.getRepository(DeliveryVerification).save(verification);

    this.logger.log(
      `[DELIVERY COMPLETED] Parcel: ${parcel.tracking_number}, ` +
        `Status: ${selectedStatus}, Collected: ${collectedAmount}, ` +
        `DeliveryCharge: ${parcel.delivery_charge_applicable}, ` +
        `ReturnCharge: ${parcel.return_charge_applicable} (${parcel.return_charge})`,
    );
  }

  /**
   * Calculate return charge based on store configuration and parcel zone
   */
  private async calculateReturnCharge(
    manager: EntityManager,
    parcel: Parcel,
    returnStatus: ReturnStatus,
  ): Promise<number> {
    if (!parcel.store_id) {
      return 0;
    }

    // Determine pricing zone based on delivery area
    const zone = this.determinePricingZone(parcel);

    // Look up return charge configuration for this store, status, and zone
    const config = await manager
      .getRepository(ReturnChargeConfiguration)
      .findOne({
        where: {
          store_id: parcel.store_id,
          return_status: returnStatus,
          zone: zone,
        },
      });

    if (!config) {
      // No specific config found, try to find a default or return 0
      this.logger.warn(
        `No return charge config found for store ${parcel.store_id}, status ${returnStatus}, zone ${zone}`,
      );
      return 0;
    }

    // Respect validity window
    const now = new Date();
    if (config.start_date && config.start_date > now) {
      this.logger.warn(
        `Return charge config not active yet for store ${parcel.store_id}, status ${returnStatus}, zone ${zone} (starts ${config.start_date.toISOString()})`,
      );
      return 0;
    }
    if (config.end_date && config.end_date < now) {
      this.logger.warn(
        `Return charge config expired for store ${parcel.store_id}, status ${returnStatus}, zone ${zone} (ended ${config.end_date.toISOString()})`,
      );
      return 0;
    }

    // Calculate return charge
    const baseCharge = Number(config.return_delivery_charge) || 0;
    const weightCharge =
      (Number(config.return_weight_charge_per_kg) || 0) *
      (Number(parcel.product_weight) || 0);
    const codPercentage = Number(config.return_cod_percentage) || 0;
    const codCharge = (codPercentage / 100) * (Number(parcel.cod_amount) || 0);

    let totalCharge = baseCharge + weightCharge + codCharge;

    // Apply discount if applicable
    if (config.discount_percentage) {
      const discount = (Number(config.discount_percentage) / 100) * totalCharge;
      totalCharge -= discount;
    }

    return Math.round(totalCharge * 100) / 100; // Round to 2 decimal places
  }

  /**
   * Determine pricing zone based on parcel's delivery area
   */
  private determinePricingZone(parcel: Parcel): PricingZone {
    const area = parcel.delivery_coverage_area;
    if (!area) return PricingZone.OUTSIDE_DHAKA;

    if (String(area.division || '').toLowerCase() === 'dhaka') {
      // Prefer explicit flag if present
      if (typeof (area as any).inside_dhaka_flag === 'boolean') {
        return (area as any).inside_dhaka_flag
          ? PricingZone.INSIDE_DHAKA
          : PricingZone.SUB_DHAKA;
      }
      // Fallback: treat Dhaka as inside
      return PricingZone.INSIDE_DHAKA;
    }

    return PricingZone.OUTSIDE_DHAKA;
  }

  /**
   * Generate 4-digit OTP.
   * If OTP_DEFAULT_ENABLED=true, returns OTP_DEFAULT_VALUE for all requests (testing/dev only).
   */
  private generateOtp(): string {
    if (
      this.configService.get('NODE_ENV') === 'test' &&
      this.demoOtpEnabled()
    ) {
      const defaultOtp = this.configService.get<string>(
        'OTP_DEFAULT_VALUE',
        '1234',
      );
      this.logger.warn('Using a configured test OTP');
      return defaultOtp;
    }
    return crypto.randomInt(1000, 9999).toString();
  }

  /**
   * Mask phone number for display (e.g., 01712****78)
   */
  private maskPhone(phone: string): string {
    if (!phone || phone.length < 6) return phone;
    const start = phone.slice(0, 5);
    const end = phone.slice(-2);
    return `${start}****${end}`;
  }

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

  /**
   * Send OTP SMS to recipient
   */
  private async sendOtpSms(
    phone: string,
    otp: string,
    trackingNumber: string,
    selectedStatus: ParcelStatus,
    expectedAmount: number,
    collectedAmount: number,
    reason: string | undefined,
    recipientType: OtpRecipientType,
  ) {
    const difference = collectedAmount - expectedAmount;
    const hasDifference = Math.abs(difference) > 0.01;
    const parcelId = trackingNumber;
    const amountText = this.formatSmsAmount(collectedAmount);

    let message: string;

    switch (selectedStatus) {
      case ParcelStatus.RETURNED:
        message =
          `[Meghswar Courier] [${parcelId}] Return initiated as the delivery was unsuccessful. ` +
          `Use OTP ${otp} to confirm the return of the parcel.`;
        break;

      case ParcelStatus.EXCHANGE:
        message =
          `[Meghswar Courier] [${parcelId}] Your Exchange parcel OTP is ${otp}. ` +
          `Share this code only with the delivery agent.`;
        break;

      case ParcelStatus.PAID_RETURN:
        message =
          `[Meghswar Courier] [${parcelId}] is marked for Paid Return ${amountText}. ` +
          `Your Paid Return Code is: ${otp}`;
        break;

      case ParcelStatus.PARTIAL_DELIVERY:
        message =
          `[Meghswar Courier] [${parcelId}] Your order partial delivery has been updated to ${amountText}. ` +
          `To confirm, please use OTP ${otp}.`;
        break;

      case ParcelStatus.DELIVERED:
        if (hasDifference || reason) {
          message =
            `[Meghswar Courier] [${parcelId}] Your order price has been updated to ${amountText}. ` +
            `To confirm, please use OTP ${otp}.`;
        } else {
          message =
            `[Meghswar Courier] [${parcelId}] To confirm delivery, received amount: ${amountText}. ` +
            `To confirm, please use OTP ${otp}.`;
        }
        break;

      default:
        message =
          `[Meghswar Courier] [${parcelId}] Status updated to ${this.formatStatus(selectedStatus)}. ` +
          `Please use OTP ${otp} to confirm.`;
        break;
    }

    try {
      const result = await this.smsService.sendSms(phone, message, {
        requireDelivery: true,
      });
      if (result.success) {
        this.logger.log('OTP SMS submitted to ' + this.maskPhone(phone));
      }
      return result.success;
    } catch {
      this.logger.warn('OTP SMS submission failed');
      return false;
    }
  }

  /**
   * Format status for display in SMS
   */
  private formatStatus(status: ParcelStatus): string {
    const statusMap: Record<string, string> = {
      [ParcelStatus.DELIVERED]: 'Delivered',
      [ParcelStatus.PARTIAL_DELIVERY]: 'Partial Delivery',
      [ParcelStatus.EXCHANGE]: 'Exchange',
      [ParcelStatus.DELIVERY_RESCHEDULED]: 'Rescheduled',
      [ParcelStatus.PAID_RETURN]: 'Paid Return',
      [ParcelStatus.RETURNED]: 'Return',
    };
    return statusMap[status] || status;
  }
}
