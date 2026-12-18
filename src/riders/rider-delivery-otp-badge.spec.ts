import { DeliveryVerificationsService } from '../delivery-verifications/delivery-verifications.service';
import {
  DeliveryVerification,
  DeliveryVerificationStatus,
  OtpRecipientType,
} from '../delivery-verifications/entities/delivery-verification.entity';
import { Parcel, ParcelStatus } from '../parcels/entities/parcel.entity';
import { RidersController } from './riders.controller';

const assignedAt = new Date('2026-06-01T08:00:00Z');

function parcel(id: string, riderId = 'rider-1'): Parcel {
  return {
    id,
    status: ParcelStatus.ASSIGNED_TO_RIDER,
    assigned_rider_id: riderId,
    assigned_at: assignedAt,
    cod_amount: 1000,
    store: { merchant: { user: { phone: '01700000000' } } },
  } as Parcel;
}

function attempt(
  parcelId: string,
  overrides: Partial<DeliveryVerification> = {},
) {
  return {
    parcel_id: parcelId,
    rider_id: 'rider-1',
    selected_status: ParcelStatus.DELIVERED,
    delivery_attempted_at: assignedAt,
    expected_cod_amount: 1000,
    collected_amount: 800,
    verification_status: DeliveryVerificationStatus.OTP_SENT,
    requires_otp_verification: true,
    otp_recipient_type: OtpRecipientType.MERCHANT,
    otp_sent_to_phone: '01700000000',
    otp_code: 'fixture-only',
    otp_expires_at: new Date(Date.now() + 60_000),
    otp_attempts: 0,
    otp_bypass_request_status: 'NONE',
    ...overrides,
  };
}

function setup(parcels: Parcel[]) {
  const query = {
    distinctOn: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue([]),
  };
  const createQueryBuilder = jest.fn().mockReturnValue(query);
  const service = new DeliveryVerificationsService(
    { createQueryBuilder } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const getRiderDeliveries = jest.fn().mockResolvedValue(parcels);
  const controller = new RidersController(
    {} as never,
    { getRiderDeliveries } as never,
    {} as never,
    {} as never,
    service,
  );
  return { query, controller, service, createQueryBuilder, getRiderDeliveries };
}

describe('Rider pending delivery OTP indicator', () => {
  it('adds the badge flag only to the parcel with a current, usable OTP', async () => {
    const attempts = [
      attempt('waiting'),
      attempt('expired', { otp_expires_at: new Date(0) }),
      attempt('review', { otp_bypass_request_status: 'PENDING' }),
      attempt('unavailable', {
        verification_status: DeliveryVerificationStatus.PENDING,
        otp_code: null,
      }),
      attempt('verified', {
        verification_status: DeliveryVerificationStatus.OTP_VERIFIED,
      }),
      attempt('reassigned', { delivery_attempted_at: new Date(0) }),
      attempt('wrong-policy', { otp_sent_to_phone: '01800000000' }),
    ];
    const parcels = [
      ...attempts.map((row) => parcel(row.parcel_id)),
      parcel('unattempted'),
    ];
    const { query, controller, createQueryBuilder } = setup(parcels);
    query.getMany.mockResolvedValue(attempts);

    const result = await controller.getDeliveries(
      { riderId: 'rider-1' },
      'pending',
    );

    expect(result.count).toBe(parcels.length);
    expect(
      result.data.filter((row) => row.otp_pending).map((row) => row.id),
    ).toEqual(['waiting']);
    expect(result.data[0]).not.toHaveProperty('otp_code');
    expect(result.data[0]).not.toHaveProperty('verification_id');
    expect(createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(query.distinctOn).toHaveBeenCalledWith(['attempt.parcel_id']);
    expect(query.addOrderBy.mock.calls).toEqual([
      ['attempt.created_at', 'DESC'],
      ['attempt.id', 'DESC'],
    ]);
  });

  it('clears the flag on a fresh read after verification and omits it on Completed', async () => {
    const { query, controller } = setup([parcel('delivery')]);
    query.getMany
      .mockResolvedValueOnce([attempt('delivery')])
      .mockResolvedValueOnce([
        attempt('delivery', {
          verification_status: DeliveryVerificationStatus.COMPLETED,
        }),
      ]);

    const before = await controller.getDeliveries(
      { riderId: 'rider-1' },
      'pending',
    );
    const after = await controller.getDeliveries(
      { riderId: 'rider-1' },
      'pending',
    );
    const completed = await controller.getDeliveries(
      { riderId: 'rider-1' },
      'completed',
    );

    expect(before.data[0].otp_pending).toBe(true);
    expect(after.data[0].otp_pending).toBe(false);
    expect(completed.data[0]).not.toHaveProperty('otp_pending');
    expect(query.getMany).toHaveBeenCalledTimes(2);
  });

  it('does not look up attempts for parcels assigned to another rider', async () => {
    const { service, createQueryBuilder } = setup([]);
    const result = await service.getOtpPendingParcelIds(
      [parcel('other-parcel', 'rider-2')],
      'rider-1',
    );

    expect(result.size).toBe(0);
    expect(createQueryBuilder).not.toHaveBeenCalled();
  });
});
