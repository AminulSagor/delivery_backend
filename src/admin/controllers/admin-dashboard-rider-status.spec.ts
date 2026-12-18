import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { sign } from 'jsonwebtoken';
import request = require('supertest');
import { DataSource, EntitySchema, Repository } from 'typeorm';
import { UserRole } from '../../common/enums/user-role.enum';
import { ParcelStatus } from '../../parcels/entities/parcel.entity';
import { Rider } from '../../riders/entities/rider.entity';
import { AdminDashboardService } from '../services/admin-dashboard.service';
import { AdminDashboardController } from './admin-dashboard.controller';

const AccountFixture = new EntitySchema({
  name: 'AccountFixture',
  tableName: 'users',
  columns: {
    id: { type: String, primary: true },
    full_name: { type: String },
    phone: { type: String },
  },
});

const RiderFixture = new EntitySchema<Record<string, unknown>>({
  name: 'RiderFixture',
  tableName: 'riders',
  columns: {
    id: { type: String, primary: true },
    rider_code: { type: String },
    hub_id: { type: String },
    photo: { type: String, nullable: true },
    bike_type: { type: String },
    is_active: { type: Boolean },
    created_at: { type: Date },
  },
  relations: {
    user: {
      type: 'many-to-one',
      target: 'AccountFixture',
      joinColumn: { name: 'user_id' },
    },
    assignedParcels: {
      type: 'one-to-many',
      target: 'ParcelFixture',
      inverseSide: 'rider',
    },
  },
});

const ParcelFixture = new EntitySchema<Record<string, unknown>>({
  name: 'ParcelFixture',
  tableName: 'parcels',
  columns: {
    id: { type: String, primary: true },
    status: { type: String },
  },
  relations: {
    rider: {
      type: 'many-to-one',
      target: 'RiderFixture',
      joinColumn: { name: 'assigned_rider_id' },
    },
  },
});

describe('GET /admin/dashboard/rider-status', () => {
  const path = '/admin/dashboard/rider-status';
  const secret = 'admin-dashboard-rider-status-test-jwt';
  const adminToken = sign({ role: UserRole.ADMIN }, secret);
  let db: DataSource;
  let app: INestApplication;

  beforeAll(async () => {
    db = await new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [AccountFixture, RiderFixture, ParcelFixture],
    }).initialize();
    await db.query(
      'CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT, phone TEXT)',
    );
    await db.query(`CREATE TABLE riders (
      id TEXT PRIMARY KEY, user_id TEXT, hub_id TEXT, rider_code TEXT,
      photo TEXT, bike_type TEXT, is_active BOOLEAN, created_at DATETIME
    )`);
    await db.query(
      'CREATE TABLE parcels (id TEXT PRIMARY KEY, assigned_rider_id TEXT, status TEXT)',
    );
    for (const [id, name, hub, active] of [
      ['r1', 'Alex', 'hub-1', true],
      ['r2', 'Blake', 'hub-2', true],
      ['r3', 'Chris', 'hub-2', false],
      ['r4', 'Dana', 'hub-2', true],
    ] as const) {
      await db.query('INSERT INTO users VALUES (?, ?, ?)', [
        id,
        name,
        '01000000000',
      ]);
      await db.query('INSERT INTO riders VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
        id,
        id,
        hub,
        `CODE-${id}`,
        null,
        'BICYCLE',
        active ? 1 : 0,
        '2026-12-11',
      ]);
    }
    for (const [index, [riderId, status]] of [
      ['r1', ParcelStatus.ASSIGNED_TO_RIDER],
      ['r1', ParcelStatus.OUT_FOR_DELIVERY],
      ['r2', ParcelStatus.DELIVERED],
      ['r3', ParcelStatus.IN_TRANSIT],
      ['r4', ParcelStatus.DELIVERY_RESCHEDULED],
    ].entries()) {
      await db.query('INSERT INTO parcels VALUES (?, ?, ?)', [
        `p${index}`,
        riderId,
        status,
      ]);
    }

    const service = new AdminDashboardService(
      {} as never,
      db.getRepository(RiderFixture) as unknown as Repository<Rider>,
      {} as never,
      {} as never,
      {} as never,
    );
    const module = await Test.createTestingModule({
      controllers: [AdminDashboardController],
      providers: [
        { provide: AdminDashboardService, useValue: service },
        { provide: ConfigService, useValue: { get: () => secret } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (db?.isInitialized) await db.destroy();
  });

  function get(query: string, token = adminToken) {
    return request(app.getHttpServer())
      .get(`${path}${query}`)
      .auth(token, { type: 'bearer' });
  }

  it('counts and classifies riders from both Hubs and excludes closed assignments', async () => {
    const { body } = await get('?sortBy=full_name&order=ASC').expect(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        counts: { all: 4, on_duty: 2, break: 1, leave: 1 },
        items: [
          {
            id: 'r1',
            status: 'on_duty',
            assigned_parcels_count: 2,
            is_active: true,
          },
          {
            id: 'r2',
            status: 'break',
            assigned_parcels_count: 0,
            is_active: true,
          },
          {
            id: 'r3',
            status: 'leave',
            assigned_parcels_count: 1,
            is_active: false,
          },
          {
            id: 'r4',
            status: 'on_duty',
            assigned_parcels_count: 1,
            is_active: true,
          },
        ],
      },
    });
  });

  it('sorts before paging, preserves tab counts and includes counts on an empty page', async () => {
    const query =
      '?status=on_duty&sortBy=assigned_parcels_count&order=DESC&limit=1';
    const first = await get(`${query}&page=1`).expect(200);
    const second = await get(`${query}&page=2`).expect(200);
    const third = await get(`${query}&page=3`).expect(200);
    expect(first.body.data.items).toMatchObject([{ id: 'r1' }]);
    expect(second.body.data.items).toMatchObject([{ id: 'r4' }]);
    expect(second.body.data.pagination).toEqual({
      total: 2,
      totalPages: 2,
      page: 2,
      limit: 1,
      hasNext: false,
      hasPrev: true,
    });
    expect(third.body.data.items).toEqual([]);
    expect(third.body.data.counts).toEqual(first.body.data.counts);
  });

  it('applies search to the tab totals and handles zero matches', async () => {
    const match = await get('?search=code-r2&status=break').expect(200);
    expect(match.body.data.counts).toEqual({
      all: 1,
      on_duty: 0,
      break: 1,
      leave: 0,
    });
    const empty = await get('?search=no-match').expect(200);
    expect(empty.body.data.counts).toEqual({
      all: 0,
      on_duty: 0,
      break: 0,
      leave: 0,
    });
    expect(empty.body.data.items).toEqual([]);
  });

  it.each(['?status=unknown', '?sortBy=unknown', '?limit=101', '?page=0'])(
    'rejects invalid query %s',
    async (query) => {
      await get(query).expect(400);
    },
  );

  it('requires an Admin token', async () => {
    await request(app.getHttpServer()).get(path).expect(401);
    await get('', sign({ role: UserRole.HUB_MANAGER }, secret)).expect(403);
  });
});
