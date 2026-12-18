import { AuthService } from './auth.service';
import { UserRole } from '../common/enums/user-role.enum';
import * as jwt from 'jsonwebtoken';

const buildAuthService = (overrides: Record<string, any> = {}) => {
  const defaults = {
    usersService: {},
    merchantRepository: {},
    storeRepository: {},
    merchantProfileRepository: {},
    hubManagerRepository: {},
    hubRepository: {},
    riderRepository: {},
    smsService: {},
    emailService: {},
    configService: { get: (_key: string, fallback?: unknown) => fallback },
    merchantFinanceService: {},
  };
  const deps = { ...defaults, ...overrides };
  return new AuthService(
    deps.usersService as any,
    deps.merchantRepository as any,
    deps.storeRepository as any,
    deps.merchantProfileRepository as any,
    deps.hubManagerRepository as any,
    deps.hubRepository as any,
    deps.riderRepository as any,
    deps.smsService as any,
    deps.emailService as any,
    deps.configService as any,
    deps.merchantFinanceService as any,
  );
};

describe('AuthService.getProfile', () => {
  it('returns is_advance_payment_active for merchant users', async () => {
    const usersService = {
      findById: jest.fn(),
    } as any;

    const merchantRepository = {
      findOne: jest.fn(),
    } as any;

    const storeRepository = {
      count: jest.fn(),
    } as any;

    const merchantFinanceService = {
      getAvailableBalance: jest.fn(),
    } as any;

    const service = new AuthService(
      usersService,
      merchantRepository,
      storeRepository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      merchantFinanceService,
    );

    usersService.findById.mockResolvedValue({
      id: 'user-1',
      full_name: 'Merchant User',
      phone: '01700000000',
      email: 'merchant@example.com',
      role: UserRole.MERCHANT,
      is_active: true,
      created_at: new Date('2024-01-01T00:00:00.000Z'),
    });

    merchantRepository.findOne.mockResolvedValue({
      id: 'merchant-1',
      thana: 'Dhaka',
      district: 'Dhaka',
      full_address: 'Test address',
      secondary_number: null,
      status: 'APPROVED',
      approved_at: null,
      merchant_profile: null,
      is_advance_payment_disabled: false,
    });

    storeRepository.count.mockResolvedValue(2);
    merchantFinanceService.getAvailableBalance.mockResolvedValue(1250.5);

    const profile = await service.getProfile('user-1');

    expect(profile.is_advance_payment_active).toBe(true);
    expect(profile.check_balance).toBe(1250.5);
    expect(merchantFinanceService.getAvailableBalance).toHaveBeenCalledWith(
      'user-1',
    );
  });
});

describe('AuthService.forgotPassword', () => {
  const neutralMessage =
    'If an account matches this identifier, recovery instructions will be sent when a delivery channel is available.';

  it('returns the same neutral response for an unknown identifier', async () => {
    const usersService = {
      findByPhoneOrEmail: jest.fn().mockResolvedValue(null),
    };
    const service = buildAuthService({ usersService });

    await expect(
      service.forgotPassword({ identifier: 'unknown@example.com' }),
    ).resolves.toEqual({ message: neutralMessage });
    expect(usersService.findByPhoneOrEmail).toHaveBeenCalledWith(
      'unknown@example.com',
    );
  });

  it('uses a valid six-digit configured OTP and returns neutral delivery copy', async () => {
    const usersService = {
      findByPhoneOrEmail: jest.fn().mockResolvedValue({
        id: 'user-1',
        phone: '01700000000',
        email: null,
      }),
      updateOtp: jest.fn().mockResolvedValue(undefined),
      clearOtp: jest.fn().mockResolvedValue(undefined),
    };
    const smsService = {
      sendSms: jest.fn().mockResolvedValue({ success: true }),
    };
    const configService = {
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OTP_DEFAULT_ENABLED') return 'true';
        if (key === 'OTP_DEFAULT_VALUE') return '123456';
        return fallback;
      }),
    };
    const service = buildAuthService({
      usersService,
      smsService,
      configService,
    });

    await expect(
      service.forgotPassword({ identifier: '01700000000' }),
    ).resolves.toEqual({ message: neutralMessage });
    expect(usersService.updateOtp).toHaveBeenCalledWith(
      'user-1',
      '123456',
      expect.any(Date),
    );
    expect(usersService.clearOtp).not.toHaveBeenCalled();
  });

  it('clears an OTP when every configured delivery channel reports failure', async () => {
    const usersService = {
      findByPhoneOrEmail: jest.fn().mockResolvedValue({
        id: 'user-1',
        phone: '01700000000',
        email: null,
      }),
      updateOtp: jest.fn().mockResolvedValue(undefined),
      clearOtp: jest.fn().mockResolvedValue(undefined),
    };
    const smsService = {
      sendSms: jest.fn().mockResolvedValue({ success: false }),
    };
    const configService = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    };
    const service = buildAuthService({
      usersService,
      smsService,
      configService,
    });

    await expect(
      service.forgotPassword({ identifier: '01700000000' }),
    ).resolves.toEqual({ message: neutralMessage });
    expect(usersService.updateOtp).toHaveBeenCalledWith(
      'user-1',
      expect.stringMatching(/^\d{6}$/),
      expect.any(Date),
    );
    expect(usersService.clearOtp).toHaveBeenCalledWith('user-1');
  });
});

describe('AuthService.resetPassword identifier privacy', () => {
  it('uses the same invalid-code error when the identifier does not exist', async () => {
    const service = buildAuthService({
      usersService: {
        findByPhoneOrEmail: jest.fn().mockResolvedValue(null),
      },
    });

    await expect(
      service.resetPassword({
        identifier: 'unknown@example.com',
        otp: '123456',
        newPassword: 'NewPass123',
      }),
    ).rejects.toThrow('Invalid or expired reset code');
  });

  it('uses the same invalid-code error for a known account with the wrong OTP', async () => {
    const service = buildAuthService({
      usersService: {
        findByPhoneOrEmail: jest.fn().mockResolvedValue({
          id: 'user-1',
          reset_otp: '654321',
          reset_otp_expires: new Date(Date.now() + 60_000),
        }),
      },
    });

    await expect(
      service.resetPassword({
        identifier: 'known@example.com',
        otp: '123456',
        newPassword: 'NewPass123',
      }),
    ).rejects.toThrow('Invalid or expired reset code');
  });
});

describe('AuthService.login approval feedback', () => {
  it('tells inactive pending riders that their account awaits approval', async () => {
    const service = buildAuthService({
      usersService: {
        findByPhoneOrEmail: jest.fn().mockResolvedValue({
          id: 'user-1',
          password_hash: 'hash',
          is_active: false,
          role: UserRole.RIDER,
        }),
        comparePassword: jest.fn().mockResolvedValue(true),
      },
      riderRepository: {
        findOne: jest.fn().mockResolvedValue({ approval_status: 'PENDING' }),
      },
    });

    await expect(
      service.login({ identifier: '01700000000', password: 'password' }),
    ).rejects.toThrow('Your rider account is pending admin approval');
  });

  it('does not sign tokens when JWT_SECRET is missing', async () => {
    const service = buildAuthService({
      usersService: {
        findByPhoneOrEmail: jest.fn().mockResolvedValue({
          id: 'user-1',
          password_hash: 'hash',
          is_active: true,
          role: UserRole.ADMIN,
          phone: '01700000000',
        }),
        comparePassword: jest.fn().mockResolvedValue(true),
      },
      configService: {
        get: jest.fn((_key: string, fallback?: unknown) => fallback),
      },
    });

    await expect(
      service.login({ identifier: '01700000000', password: 'password' }),
    ).rejects.toThrow('Authentication is not configured');
  });
});

describe('AuthService.refresh failures', () => {
  it('does not disguise database failures as invalid refresh tokens', async () => {
    const secret = 'unit-test-secret-with-sufficient-entropy';
    const databaseError = new Error('database unavailable');
    const service = buildAuthService({
      usersService: {
        findById: jest.fn().mockRejectedValue(databaseError),
      },
      configService: {
        get: jest.fn((key: string, fallback?: unknown) =>
          key === 'JWT_SECRET' ? secret : fallback,
        ),
      },
    });
    const refreshToken = jwt.sign({ userId: 'user-1' }, secret);

    await expect(service.refresh({ refreshToken })).rejects.toBe(databaseError);
  });
});

describe('AuthService.updateOwnProfile', () => {
  it('updates name and phone only for an admin or hub manager', async () => {
    const usersService = {
      findById: jest.fn().mockResolvedValue({
        id: 'user-1',
        full_name: 'Before Name',
        phone: '01700000000',
        email: null,
        role: UserRole.ADMIN,
      }),
      findByPhone: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({
        id: 'user-1',
        full_name: 'Updated Name',
        phone: '01800000000',
        email: null,
        role: UserRole.ADMIN,
      }),
    };
    const service = buildAuthService({ usersService });

    await expect(
      service.updateOwnProfile('user-1', {
        full_name: 'Updated Name',
        phone: '01800000000',
      }),
    ).resolves.toEqual({
      id: 'user-1',
      full_name: 'Updated Name',
      phone: '01800000000',
      email: null,
      role: UserRole.ADMIN,
    });
    expect(usersService.update).toHaveBeenCalledWith('user-1', {
      full_name: 'Updated Name',
      phone: '01800000000',
    });
  });

  it('rejects a phone number already owned by another user', async () => {
    const usersService = {
      findById: jest.fn().mockResolvedValue({
        id: 'user-1',
        role: UserRole.HUB_MANAGER,
      }),
      findByPhone: jest.fn().mockResolvedValue({ id: 'user-2' }),
      update: jest.fn(),
    };
    const service = buildAuthService({ usersService });

    await expect(
      service.updateOwnProfile('user-1', { phone: '01800000000' }),
    ).rejects.toThrow('Phone number is already in use');
    expect(usersService.update).not.toHaveBeenCalled();
  });

  it('does not allow self-profile updates for other roles', async () => {
    const usersService = {
      findById: jest.fn().mockResolvedValue({
        id: 'merchant-user',
        role: UserRole.MERCHANT,
      }),
      update: jest.fn(),
    };
    const service = buildAuthService({ usersService });

    await expect(
      service.updateOwnProfile('merchant-user', { full_name: 'New Name' }),
    ).rejects.toThrow('This account cannot update this profile');
    expect(usersService.update).not.toHaveBeenCalled();
  });
});
