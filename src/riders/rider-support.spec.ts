import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { sign } from 'jsonwebtoken';
import request = require('supertest');
import { Repository } from 'typeorm';
import { UserRole } from '../common/enums/user-role.enum';
import { DeliveryVerificationsService } from '../delivery-verifications/delivery-verifications.service';
import { ParcelsService } from '../parcels/parcels.service';
import { PickupRequestsService } from '../pickup-requests/pickup-requests.service';
import { EmergencyAlert } from './entities/emergency-alert.entity';
import { Rider } from './entities/rider.entity';
import { RidersController } from './riders.controller';
import { RidersService } from './riders.service';
import { RiderFinanceService } from './services/riders-finance.service';

describe('Rider emergency report', () => {
  const path = '/riders/rider-support/emergency';
  const secret = 'isolated-rider-support-spec';
  const auth = (role: UserRole, riderId = 'rider-1') =>
    sign({ role, riderId }, secret);
  const findRider = jest
    .fn()
    .mockImplementation(({ where }) =>
      Promise.resolve(
        where.id === 'rider-1' ? { id: where.id, hub_id: 'hub-1' } : null,
      ),
    );
  const save = jest.fn((report: Partial<EmergencyAlert>) =>
    Promise.resolve({ ...report, id: 'alert-1' }),
  );
  let app: INestApplication;

  beforeAll(async () => {
    const service = new RidersService(
      { findOne: findRider } as unknown as Repository<Rider>,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        create: (report: Partial<EmergencyAlert>) => report,
        save,
      } as unknown as Repository<EmergencyAlert>,
      {} as never,
    );
    const module = await Test.createTestingModule({
      controllers: [RidersController],
      providers: [
        { provide: RidersService, useValue: service },
        { provide: ParcelsService, useValue: {} },
        { provide: PickupRequestsService, useValue: {} },
        { provide: RiderFinanceService, useValue: {} },
        { provide: DeliveryVerificationsService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => secret } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });
  beforeEach(() => save.mockClear());

  it('persists a pending report under the signed-in rider and assigned Hub', async () => {
    const response = await request(app.getHttpServer())
      .post(path)
      .auth(auth(UserRole.RIDER), { type: 'bearer' })
      .send({ type: 'VEHICLE_BREAKDOWN' })
      .expect(201);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        rider_id: 'rider-1',
        hub_id: 'hub-1',
        status: 'PENDING',
        type: 'VEHICLE_BREAKDOWN',
      }),
    );
    expect(response.body).toMatchObject({
      success: true,
      message: 'Emergency report saved for your hub.',
      data: { id: 'alert-1' },
    });
  });

  it('rejects invalid categories, injected Hub IDs, and callers outside the Rider role', async () => {
    const http = request(app.getHttpServer());
    const token = auth(UserRole.RIDER);
    await http
      .post(path)
      .auth(token, { type: 'bearer' })
      .send({ type: 'UNKNOWN' })
      .expect(400);
    await http
      .post(path)
      .auth(token, { type: 'bearer' })
      .send({ type: 'ACCIDENT', hub_id: 'different-hub' })
      .expect(400);
    await http
      .post(path)
      .auth(auth(UserRole.HUB_MANAGER), { type: 'bearer' })
      .send({ type: 'ACCIDENT' })
      .expect(403);
    await http.post(path).send({ type: 'ACCIDENT' }).expect(401);
    expect(save).not.toHaveBeenCalled();
  });
});
