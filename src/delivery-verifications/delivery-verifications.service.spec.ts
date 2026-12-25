import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DeliveryVerificationsService } from './delivery-verifications.service';
import {
  DeliveryVerification,
  DeliveryVerificationStatus,
  OtpRecipientType,
} from './entities/delivery-verification.entity';
import { Parcel, ParcelStatus } from '../parcels/entities/parcel.entity';
import { ReturnChargeConfiguration } from '../pricing/entities/return-charge-configuration.entity';
import { ConfigService } from '@nestjs/config';
import { SmsService } from '../utils/sms.service';
import { ForbiddenException, ValidationPipe } from '@nestjs/common';
import { UserRole } from '../common/enums/user-role.enum';
import { InitiateDeliveryDto } from './dto/initiate-delivery.dto';
import * as bcrypt from 'bcrypt';

const mockDeliveryVerificationRepo = {
  findOne: jest.fn(),
  save: jest.fn(),
  update: jest.fn(),
  create: jest.fn(),
  createQueryBuilder: jest.fn(),
};

const mockParcelRepo = {
  findOne: jest.fn(),
  save: jest.fn(),
  manager: {
    transaction: jest.fn(async (run) =>
      run({
        getRepository: (entity) =>
          entity === Parcel ? mockParcelRepo : mockDeliveryVerificationRepo,
      }),
    ),
  },
};

const mockReturnChargeConfigRepo = {
  findOne: jest.fn(),
};

const mockSmsService = {
  sendSms: jest.fn(),
};

const mockConfigService = {
  get: jest.fn().mockImplementation((key: string, fallback?: string) => {
    if (key === 'OTP_DEFAULT_ENABLED') return 'false';
    return fallback;
  }),
};

describe('DeliveryVerificationsService - Hub Approval Flow', () => {
  let service: DeliveryVerificationsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockParcelRepo.findOne.mockReset();
    mockDeliveryVerificationRepo.findOne.mockReset();
    mockSmsService.sendSms.mockResolvedValue({ success: true });
    mockDeliveryVerificationRepo.update
      .mockReset()
      .mockResolvedValue({ affected: 1 });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeliveryVerificationsService,
        {
          provide: getRepositoryToken(DeliveryVerification),
          useValue: mockDeliveryVerificationRepo,
        },
        { provide: getRepositoryToken(Parcel), useValue: mockParcelRepo },
        {
          provide: getRepositoryToken(ReturnChargeConfiguration),
          useValue: mockReturnChargeConfigRepo,
        },
        { provide: SmsService, useValue: mockSmsService },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get<DeliveryVerificationsService>(
      DeliveryVerificationsService,
    );
  });

  const buildVerification = () => ({
    id: 'verification-1',
    rider_id: 'rider-1',
    parcel_id: 'parcel-1',
    selected_status: ParcelStatus.DELIVERED,
    expected_cod_amount: 1500,
    collected_amount: 1200,
    amount_difference: -300,
    difference_reason: 'Customer discount',
    requires_otp_verification: true,
    otp_recipient_type: OtpRecipientType.MERCHANT,
    otp_sent_to_phone: '01710000000',
    otp_expires_at: new Date('2026-04-04T10:05:00.000Z'),
    verification_status: DeliveryVerificationStatus.OTP_SENT,
    otp_bypass_request_status: 'NONE',
    otp_bypass_request_reason: null,
    otp_bypass_requested_at: null,
    otp_bypass_reviewed_at: null,
    otp_bypass_reviewed_by_hub_manager_id: null,
    otp_bypass_rejection_reason: null,
    parcel: {
      id: 'parcel-1',
      parcel_tx_id: 'MF120926TEST',
      tracking_number: 'TRK-1001',
      assigned_rider_id: 'rider-1',
      current_hub_id: 'hub-1',
      cod_amount: 1500,
      store: { merchant: { user: { phone: '01710000000' } } },
      status: ParcelStatus.ASSIGNED_TO_RIDER,
      assignedRider: { hub_id: 'hub-1' },
    },
    rider: {
      user_id: 'rider-user-1',
      hub_id: 'hub-1',
      user: {
        full_name: 'Rider One',
        phone: '01712223344',
      },
    },
  });

  const buildAssignedParcel = (overrides: Record<string, unknown> = {}) => ({
    id: 'parcel-1',
    parcel_tx_id: 'MF120926TEST',
    tracking_number: 'TRK-1001',
    assigned_rider_id: 'rider-1',
    current_hub_id: 'hub-1',
    status: ParcelStatus.ASSIGNED_TO_RIDER,
    cod_amount: 1500,
    delivery_charge: 100,
    customer_phone: '01810000000',
    store: {
      merchant: {
        user: { phone: '01710000000' },
      },
    },
    customer: {},
    ...overrides,
  });

  const arrangeNewVerification = (parcel: Record<string, unknown>) => {
    mockParcelRepo.findOne.mockResolvedValue(parcel);
    mockParcelRepo.save.mockImplementation(async (value) => value);
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(null);
    mockDeliveryVerificationRepo.create.mockImplementation((value) => ({
      id: 'verification-new',
      otp_bypass_request_status: 'NONE',
      ...value,
    }));
    mockDeliveryVerificationRepo.save.mockImplementation(
      async (value) => value,
    );
  };

  it('requires OTP for a return instead of applying it immediately', async () => {
    const parcel = buildAssignedParcel();
    arrangeNewVerification(parcel);

    const completeSpy = jest
      .spyOn(service as any, 'completeDelivery')
      .mockResolvedValue(undefined);

    const result = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.RETURNED,
      0,
      'Customer requested a full return',
    );

    expect(result.otp_required).toBe(true);
    expect(result.hub_approval_available).toBe(true);
    expect(result.otp_sent_to).toBe(OtpRecipientType.MERCHANT);
    expect(completeSpy).not.toHaveBeenCalled();
  });

  it.each([
    [ParcelStatus.DELIVERED, 0, 0, 100, OtpRecipientType.CUSTOMER],
    [ParcelStatus.DELIVERED, 1000, 0, 0, OtpRecipientType.MERCHANT],
    [ParcelStatus.EXCHANGE, 0, 0, 100, OtpRecipientType.CUSTOMER],
    [ParcelStatus.EXCHANGE, 1000, 600, 0, OtpRecipientType.MERCHANT],
    [ParcelStatus.EXCHANGE, 1000, 1000, 100, OtpRecipientType.MERCHANT],
    [ParcelStatus.PARTIAL_DELIVERY, 1000, 600, 0, OtpRecipientType.MERCHANT],
    [ParcelStatus.PAID_RETURN, 0, 100, 0, OtpRecipientType.MERCHANT],
    [ParcelStatus.RETURNED, 0, 0, 0, OtpRecipientType.MERCHANT],
  ])(
    'routes %s OTP for expected %d, collected %d and fee %d',
    async (status, expected, collected, deliveryCharge, recipient) => {
      const parcel = buildAssignedParcel({
        cod_amount: expected,
        delivery_charge: deliveryCharge,
      });
      arrangeNewVerification(parcel);

      const result = await service.initiateDelivery(
        'parcel-1',
        'rider-1',
        status,
        collected,
        'Confirmed with customer at the address',
      );

      expect(result).toMatchObject({
        otp_required: true,
        otp_sent_to: recipient,
        action_completed: false,
      });
      expect(mockSmsService.sendSms).toHaveBeenCalledWith(
        recipient === OtpRecipientType.CUSTOMER ? '01810000000' : '01710000000',
        expect.any(String),
        { requireDelivery: true },
      );
      expect(mockParcelRepo.save).not.toHaveBeenCalled();
    },
  );

  it('reports a rejected SMS as unavailable and allows Hub approval', async () => {
    arrangeNewVerification(buildAssignedParcel({ cod_amount: 0 }));
    mockSmsService.sendSms.mockResolvedValueOnce({ success: false });

    const result = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.DELIVERED,
      0,
    );

    expect(result).toMatchObject({
      otp_required: true,
      otp_sent: false,
      otp_available: false,
      hub_approval_available: true,
      action_completed: false,
    });
    expect(mockDeliveryVerificationRepo.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        otp_code: null,
        verification_status: DeliveryVerificationStatus.PENDING,
      }),
    );
    expect(mockParcelRepo.save).not.toHaveBeenCalled();
  });

  it('allows hub approval when the protected action has no OTP phone', async () => {
    const parcel = buildAssignedParcel({
      store: { merchant: { user: { phone: null } } },
    });
    arrangeNewVerification(parcel);

    const initiation = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.RETURNED,
      0,
      'Customer requested a full return',
    );

    expect(initiation).toMatchObject({
      otp_required: true,
      otp_available: false,
      hub_approval_available: true,
    });
    expect(mockSmsService.sendSms).not.toHaveBeenCalled();

    const verification = mockDeliveryVerificationRepo.create.mock.results[0]
      .value as DeliveryVerification;
    verification.parcel = parcel as Parcel;
    verification.rider = buildVerification().rider as any;
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(verification.parcel);

    const approvalRequest = await service.requestHubApproval(
      verification.id,
      'rider-1',
      'OTP phone is unavailable for this action',
    );

    expect(approvalRequest.otp_bypass_status).toBe('PENDING');
  });

  it('keeps rescheduling direct even when no OTP phone exists', async () => {
    const parcel = buildAssignedParcel({
      store: { merchant: { user: { phone: null } } },
      customer_phone: null,
    });
    arrangeNewVerification(parcel);
    const completeSpy = jest
      .spyOn(service as any, 'completeDelivery')
      .mockResolvedValue(undefined);

    const result = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.DELIVERY_RESCHEDULED,
      0,
      'Customer requested delivery on another day',
    );

    expect(result.otp_required).toBe(false);
    expect(result.action_completed).toBe(true);
    expect(completeSpy).toHaveBeenCalled();
  });

  it('requires OTP for a changed amount but not an exact delivery', async () => {
    const parcel = buildAssignedParcel();
    arrangeNewVerification(parcel);

    const protectedResult = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.DELIVERED,
      1200,
      'Customer received an approved discount',
    );

    expect(protectedResult.otp_required).toBe(true);
    expect(protectedResult.otp_sent_to).toBe(OtpRecipientType.MERCHANT);

    jest.restoreAllMocks();
    arrangeNewVerification(parcel);
    const completeSpy = jest
      .spyOn(service as any, 'completeDelivery')
      .mockResolvedValue(undefined);

    const exactResult = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.DELIVERED,
      1500,
    );

    expect(exactResult.otp_required).toBe(false);
    expect(exactResult.action_completed).toBe(true);
    expect(completeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'verification-new' }),
      expect.anything(),
    );
  });

  it('should request hub approval successfully', async () => {
    const verification = buildVerification();
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(verification.parcel);
    mockDeliveryVerificationRepo.save.mockImplementation(async (v) => v);

    const result = await service.requestHubApproval(
      'verification-1',
      'rider-1',
      'OTP not received after resend attempts',
    );

    expect(result.success).toBe(true);
    expect(result.otp_bypass_status).toBe('PENDING');
    expect(mockDeliveryVerificationRepo.save).toHaveBeenCalledTimes(1);
    expect(verification.otp_bypass_request_reason).toContain(
      'OTP not received',
    );
  });

  it('exposes a rider polling decision while hub approval is pending', async () => {
    const verification = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
      otp_bypass_requested_at: new Date('2026-09-12T10:00:00.000Z'),
    };
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(verification.parcel);

    const result = await service.getVerification(
      'verification-1',
      'rider-user-1',
      UserRole.RIDER,
    );

    expect(result.data).toMatchObject({
      action_completed: false,
      approval_pending: true,
      approval_decision_available: false,
      polling_recommended: true,
      next_action: 'WAIT_FOR_HUB',
    });
  });

  it('should approve hub request and complete delivery', async () => {
    const verification = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
    };

    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(verification.parcel);
    mockDeliveryVerificationRepo.save.mockImplementation(async (v) => v);

    const completeSpy = jest
      .spyOn(service as any, 'completeDelivery')
      .mockResolvedValue(undefined);

    const result = await service.approveHubApprovalRequest(
      'verification-1',
      'hub-1',
      'hub-manager-1',
      UserRole.HUB_MANAGER,
    );

    expect(result.success).toBe(true);
    expect(result.approved).toBe(true);
    expect(verification.otp_bypass_request_status).toBe('APPROVED');
    expect(verification.verification_status).toBe(
      DeliveryVerificationStatus.OTP_VERIFIED,
    );
    expect(completeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'verification-1' }),
      expect.anything(),
    );
  });

  it('should reject hub request with reason', async () => {
    const verification = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
    };

    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(verification.parcel);
    mockDeliveryVerificationRepo.save.mockImplementation(async (v) => v);

    const result = await service.rejectHubApprovalRequest(
      'verification-1',
      'hub-1',
      'hub-manager-1',
      UserRole.HUB_MANAGER,
      'Rider must retry OTP with merchant',
    );

    expect(result.success).toBe(true);
    expect(result.approved).toBe(false);
    expect(verification.otp_bypass_request_status).toBe('REJECTED');
    expect(verification.otp_bypass_rejection_reason).toContain('retry OTP');
  });

  it('should block approval from different hub manager', async () => {
    const verification = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
      parcel: {
        ...buildVerification().parcel,
        current_hub_id: 'hub-2',
      },
    };

    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(verification.parcel);

    await expect(
      service.approveHubApprovalRequest(
        'verification-1',
        'hub-1',
        'hm-1',
        UserRole.HUB_MANAGER,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('should list pending requests for hub manager', async () => {
    const verification = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
      otp_bypass_request_reason: 'OTP not received',
      otp_bypass_requested_at: new Date('2026-04-04T10:00:00.000Z'),
      parcel: {
        ...buildVerification().parcel,
        parcel_tx_id: 'MP040426AB12',
        merchant_order_id: 'ORDER-1001',
      },
    };

    const qb = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([verification]),
    };

    mockDeliveryVerificationRepo.createQueryBuilder.mockReturnValue(qb);

    const result = await service.getPendingHubApprovalRequests(
      'hub-1',
      UserRole.HUB_MANAGER,
    );

    expect(result.success).toBe(true);
    expect(result.total).toBe(1);
    expect(result.data[0].verification_id).toBe('verification-1');
    expect(result.data[0].request_reason).toBe('OTP not received');
    expect(result.data[0]).toMatchObject({
      parcel_tx_id: 'MP040426AB12',
      merchant_order_id: 'ORDER-1001',
    });
  });

  it('should allow admin to approve request across hubs', async () => {
    const verification = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
      parcel: {
        ...buildVerification().parcel,
        current_hub_id: 'hub-2',
      },
    };

    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(verification.parcel);
    mockDeliveryVerificationRepo.save.mockImplementation(async (v) => v);

    const completeSpy = jest
      .spyOn(service as any, 'completeDelivery')
      .mockResolvedValue(undefined);

    const result = await service.approveHubApprovalRequest(
      'verification-1',
      null,
      'admin-user-1',
      UserRole.ADMIN,
    );

    expect(result.success).toBe(true);
    expect(result.approved).toBe(true);
    expect(verification.otp_bypass_request_status).toBe('APPROVED');
    expect(completeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'verification-1' }),
      expect.anything(),
    );
  });

  it('keeps the current attempt without sending another OTP when initiation is repeated', async () => {
    const parcel = buildAssignedParcel({ cod_amount: 0 });
    arrangeNewVerification(parcel);
    const first = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.DELIVERED,
      0,
    );
    const saved = mockDeliveryVerificationRepo.create.mock.results[0].value;
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(saved);

    const retry = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.DELIVERED,
      0,
    );

    expect(retry.verification_id).toBe(first.verification_id);
    expect(mockSmsService.sendSms).toHaveBeenCalledTimes(1);
  });

  it('rejects an approval after the parcel is reassigned', async () => {
    const verification = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
    };
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue({
      ...verification.parcel,
      assigned_rider_id: 'rider-2',
    });

    await expect(
      service.approveHubApprovalRequest(
        'verification-1',
        null,
        'admin-1',
        UserRole.ADMIN,
      ),
    ).rejects.toThrow('This verification is no longer active');
    expect(mockParcelRepo.save).not.toHaveBeenCalled();
    expect(mockDeliveryVerificationRepo.save).not.toHaveBeenCalled();
  });

  it('marks the third incorrect OTP as failed without completing the parcel', async () => {
    const verification = {
      ...buildVerification(),
      otp_code: await bcrypt.hash('1234', 4),
      otp_attempts: 2,
      otp_expires_at: new Date(Date.now() + 60_000),
    };
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(verification.parcel);

    await expect(
      service.verifyOtp('verification-1', 'rider-1', '9999'),
    ).rejects.toThrow('Attempts remaining: 0');
    expect(mockDeliveryVerificationRepo.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        otp_attempts: 3,
        verification_status: DeliveryVerificationStatus.OTP_FAILED,
      }),
    );
    expect(mockParcelRepo.save).not.toHaveBeenCalled();
  });

  it('finalizes the attempt only after the parcel outcome write succeeds', async () => {
    const verification = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
      selected_status: ParcelStatus.PARTIAL_DELIVERY,
    };
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockImplementation(async () => ({
      ...verification.parcel,
    }));
    mockParcelRepo.save.mockRejectedValueOnce(
      new Error('simulated parcel write failure'),
    );

    await expect(
      service.approveHubApprovalRequest(
        'verification-1',
        null,
        'admin-1',
        UserRole.ADMIN,
      ),
    ).rejects.toThrow('simulated parcel write failure');
    expect(mockDeliveryVerificationRepo.save).not.toHaveBeenCalled();
  });

  it('completes the saved outcome with OTP and closes a pending approval exactly once', async () => {
    const parcel = buildAssignedParcel();
    const verification = {
      ...buildVerification(),
      selected_status: ParcelStatus.PARTIAL_DELIVERY,
      otp_bypass_request_status: 'PENDING',
      otp_code: await bcrypt.hash('1234', 4),
      otp_attempts: 0,
      otp_expires_at: new Date(Date.now() + 60_000),
      parcel,
    };
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(verification);
    mockParcelRepo.findOne.mockResolvedValue(parcel);
    mockParcelRepo.save.mockImplementation(async (value) => value);

    await expect(
      service.verifyOtp('verification-1', 'rider-1', '1234'),
    ).resolves.toMatchObject({ verified: true, action_completed: true });
    expect(mockParcelRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ParcelStatus.PARTIAL_DELIVERY,
        rider_action_status: ParcelStatus.PARTIAL_DELIVERY,
        cod_collected_amount: 1200,
        hub_confirmation_status: 'PENDING',
        cod_cleared_at: null,
      }),
    );
    expect(mockDeliveryVerificationRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        verification_status: DeliveryVerificationStatus.COMPLETED,
        otp_code: null,
        otp_bypass_request_status: 'REJECTED',
      }),
    );
    await expect(
      service.approveHubApprovalRequest(
        'verification-1',
        null,
        'admin-1',
        UserRole.ADMIN,
      ),
    ).rejects.toThrow('This verification is no longer active');
    expect(mockParcelRepo.save).toHaveBeenCalledTimes(1);
    expect(mockDeliveryVerificationRepo.save).toHaveBeenCalledTimes(1);
  });

  it.each(['', '  ', false, true])(
    'rejects implicitly coerced collection input %p',
    async (collected_amount) => {
      const pipe = new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      });
      await expect(
        pipe.transform(
          { selected_status: 'DELIVERED', collected_amount },
          {
            type: 'body',
            metatype: InitiateDeliveryDto,
          },
        ),
      ).rejects.toThrow('Bad Request');
    },
  );

  it.each([0, '1.25'])(
    'preserves valid collection input %p',
    async (collected_amount) => {
      const pipe = new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      });
      await expect(
        pipe.transform(
          { selected_status: 'DELIVERED', collected_amount },
          {
            type: 'body',
            metatype: InitiateDeliveryDto,
          },
        ),
      ).resolves.toMatchObject({ collected_amount: Number(collected_amount) });
    },
  );

  it('rejects demo OTP configuration outside the explicit test environment', () => {
    const spy = jest
      .spyOn(mockConfigService, 'get')
      .mockImplementation((key: string) =>
        key === 'OTP_DEFAULT_ENABLED' ? 'true' : 'production',
      );
    try {
      expect(() => service.onModuleInit()).toThrow(
        'allowed only with NODE_ENV=test',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it.each([ParcelStatus.PARTIAL_DELIVERY, ParcelStatus.DELIVERY_RESCHEDULED])(
    'accepts a new assignment after completed %s',
    async (selected_status) => {
      arrangeNewVerification(
        buildAssignedParcel({ assigned_at: new Date('2026-11-28T13:00:00Z') }),
      );
      mockDeliveryVerificationRepo.findOne.mockResolvedValue({
        ...buildVerification(),
        selected_status,
        verification_status: DeliveryVerificationStatus.COMPLETED,
        delivery_completed_at: new Date('2026-11-28T12:00:00Z'),
      });
      const complete = jest
        .spyOn(service as any, 'completeDelivery')
        .mockResolvedValue(undefined);
      const result = await service.initiateDelivery(
        'parcel-1',
        'rider-1',
        ParcelStatus.DELIVERED,
        1500,
      );
      expect(result.action_completed).toBe(true);
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'verification-new' }),
        expect.anything(),
      );
    },
  );

  it('does not reopen a completed outcome from the same assignment', async () => {
    arrangeNewVerification(
      buildAssignedParcel({ assigned_at: new Date('2026-11-28T11:00:00Z') }),
    );
    mockDeliveryVerificationRepo.findOne.mockResolvedValue({
      ...buildVerification(),
      verification_status: DeliveryVerificationStatus.COMPLETED,
      delivery_completed_at: new Date('2026-11-28T12:00:00Z'),
    });
    await expect(
      service.initiateDelivery(
        'parcel-1',
        'rider-1',
        ParcelStatus.DELIVERED,
        1500,
      ),
    ).rejects.toThrow('already been completed for this assignment');
    expect(mockDeliveryVerificationRepo.save).not.toHaveBeenCalled();
  });

  it('retires a stale customer OTP and queues the current merchant OTP', async () => {
    const parcel = buildAssignedParcel();
    arrangeNewVerification(parcel);
    const previous = {
      ...buildVerification(),
      selected_status: ParcelStatus.RETURNED,
      collected_amount: 0,
      difference_reason: 'Customer refused the parcel',
      otp_recipient_type: OtpRecipientType.CUSTOMER,
      otp_sent_to_phone: parcel.customer_phone,
      otp_bypass_request_status: 'PENDING',
      otp_code: 'obsolete-hash',
      parcel,
    };
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(previous);
    await expect(
      service.getActiveAttempt('parcel-1', 'rider-1'),
    ).resolves.toMatchObject({ data: null });
    await expect(service.resendOtp(previous.id, 'rider-1')).rejects.toThrow(
      'no longer active',
    );
    const result = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.RETURNED,
      0,
      previous.difference_reason,
    );
    expect(result).toMatchObject({
      otp_sent_to: 'MERCHANT',
      otp_available: true,
    });
    expect(previous).toMatchObject({
      otp_code: null,
      otp_bypass_request_status: 'REJECTED',
    });
  });

  it('allows replacing a declined attempt but locks a request under review', async () => {
    const parcel = buildAssignedParcel();
    arrangeNewVerification(parcel);
    const previous = {
      ...buildVerification(),
      otp_bypass_request_status: 'PENDING',
      otp_code: 'old-hash',
      parcel,
    };
    mockDeliveryVerificationRepo.findOne.mockResolvedValue(previous);
    await expect(
      service.getActiveAttempt('parcel-1', 'rider-1'),
    ).resolves.toMatchObject({ data: { can_replace: false } });
    await expect(
      service.initiateDelivery(
        'parcel-1',
        'rider-1',
        ParcelStatus.PARTIAL_DELIVERY,
        900,
        'Rider confirms a partial collection',
      ),
    ).rejects.toThrow('already pending');
    previous.otp_bypass_request_status = 'REJECTED';
    await expect(
      service.getActiveAttempt('parcel-1', 'rider-1'),
    ).resolves.toMatchObject({ data: { can_replace: true } });
    const result = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.PARTIAL_DELIVERY,
      900,
      'Rider confirms a partial collection',
    );
    expect(result).toMatchObject({
      selected_status: ParcelStatus.PARTIAL_DELIVERY,
      collected_amount: 900,
    });
    expect(previous.otp_code).toBeNull();
  });

  it('sends after the reservation transaction has committed and rejects late acknowledgement', async () => {
    arrangeNewVerification(buildAssignedParcel({ cod_amount: 0 }));
    mockDeliveryVerificationRepo.update.mockResolvedValueOnce({ affected: 0 });
    let committed = false;
    mockParcelRepo.manager.transaction.mockImplementationOnce(async (run) => {
      const result = await run({
        getRepository: (entity: unknown) =>
          entity === Parcel ? mockParcelRepo : mockDeliveryVerificationRepo,
      });
      committed = true;
      return result;
    });
    mockSmsService.sendSms.mockImplementationOnce(async () => ({
      success: committed,
      reservationWasCommitted: committed,
    }));
    const result = await service.initiateDelivery(
      'parcel-1',
      'rider-1',
      ParcelStatus.DELIVERED,
      0,
    );
    await expect(
      mockSmsService.sendSms.mock.results[0].value,
    ).resolves.toMatchObject({ reservationWasCommitted: true });
    expect(mockDeliveryVerificationRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        otp_code: expect.any(String),
        verification_status: DeliveryVerificationStatus.PENDING,
      }),
      expect.objectContaining({
        verification_status: DeliveryVerificationStatus.OTP_SENT,
      }),
    );
    expect(result.message).toContain('verification changed');
  });
});
