import { Test, TestingModule } from '@nestjs/testing';
import { RiderFinanceService } from './riders-finance.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Rider } from '../entities/rider.entity';
import { Parcel } from '../../parcels/entities/parcel.entity';
import { PickupRequest } from '../../pickup-requests/entities/pickup-request.entity';
import { RiderSettlement } from '../../hubs/entities/rider-settlement.entity';
import { getDhakaTodayRange } from '../../common/utils/dhaka-date.util';

const mockRider = {
  id: 'rider-1',
  hub_id: 'hub-1',
  fixed_salary: 1000,
  commission_per_delivery: 20,
  created_at: new Date('2025-01-15T08:00:00.000Z'),
};

const mockRiderRepo = {
  findOne: jest.fn().mockResolvedValue(mockRider),
};

const mockQueryBuilder = {
  addSelect: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  where: jest.fn().mockReturnThis(),
  andWhere: jest.fn().mockReturnThis(),
  leftJoin: jest.fn().mockReturnThis(),
  subQuery: jest.fn().mockReturnThis(),
  from: jest.fn().mockReturnThis(),
  getQuery: jest.fn().mockReturnValue('(SELECT 1)'),
  clone: jest.fn().mockReturnThis(),
  skip: jest.fn().mockReturnThis(),
  take: jest.fn().mockReturnThis(),
  orderBy: jest.fn().mockReturnThis(),
  getCount: jest.fn(),
  getRawOne: jest.fn(),
};

const mockParcelRepo = {
  count: jest.fn(),
  createQueryBuilder: jest.fn(() => mockQueryBuilder),
};

const mockPickupRepo = {
  count: jest.fn(),
  createQueryBuilder: jest.fn(() => mockQueryBuilder),
};

describe('RiderFinanceService', () => {
  let service: RiderFinanceService;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-04-07T12:00:00.000Z'));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RiderFinanceService,
        { provide: getRepositoryToken(Rider), useValue: mockRiderRepo },
        { provide: getRepositoryToken(Parcel), useValue: mockParcelRepo },
        {
          provide: getRepositoryToken(RiderSettlement),
          useValue: { findOne: jest.fn().mockResolvedValue({ new_due_amount: '100.25' }) },
        },
        {
          provide: getRepositoryToken(PickupRequest),
          useValue: mockPickupRepo,
        },
      ],
    }).compile();

    service = module.get<RiderFinanceService>(RiderFinanceService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getFinanceSummary', () => {
    it('should calculate summary correctly', async () => {
      // Mock Earnings count (Today)
      mockParcelRepo.count.mockResolvedValueOnce(5); // 5 delivered today

      // Mock Earnings count (Month)
      mockParcelRepo.count.mockResolvedValueOnce(100); // 100 delivered this month

      // Mock Lifetime Cash Collection
      mockQueryBuilder.getRawOne.mockResolvedValueOnce({ total: 5000 });

      // Mock COD Summary (Collected)
      mockQueryBuilder.getRawOne.mockResolvedValueOnce({ total: 1000 });
      // Mock COD Summary (Pending)
      mockQueryBuilder.getRawOne.mockResolvedValueOnce({ pending: 2000 });

      // Mock Tasks for Today
      mockPickupRepo.count.mockResolvedValueOnce(5); // pending pickups today
      mockParcelRepo.count.mockResolvedValueOnce(12); // pending deliveries today
      mockParcelRepo.count.mockResolvedValueOnce(2); // today's returned parcels

      // Counts in metric enum order, excluding pickup requests.
      for (const count of [10, 2, 3, 0, 0, 1, 0]) {
        mockQueryBuilder.getCount.mockResolvedValueOnce(count);
      }
      mockQueryBuilder.getRawOne.mockResolvedValueOnce({ total: 15 });

      const result = await service.getFinanceSummary('rider-1');

      expect(result.earnings.today).toBe(5 * 20); // 100
      expect(result.earnings.this_month).toBe(1000 + 100 * 20); // 3000
      expect(result.earnings.breakdown.today).toEqual({
        fixed_salary: 0,
        commission: 100,
        total: 100,
      });
      expect(result.earnings.breakdown.this_month).toEqual({
        fixed_salary: 1000,
        commission: 2000,
        total: 3000,
      });
      expect(result.tasks_for_today.total).toBe(19);
      expect(result.tasks_for_today.pickups).toBe(5);
      expect(result.tasks_for_today.deliveries).toBe(12);
      expect(result.tasks_for_today.returned).toBe(2);
      expect(result.cards.tasks_for_today.total).toBe(19);
      expect(result.cards.tasks_for_today.pickups).toBe(5);
      expect(result.cards.tasks_for_today.deliveries).toBe(12);
      expect(result.cards.tasks_for_today.returned).toBe(2);
      expect(result.cards.cod_collected.total).toBe(1000);
      expect(result.cards.earning_today.total).toBe(100);
      expect(result.lifetime_cash_collection_30_days).toBe(5000);
      expect(result.cod_summary_today.total_collected_amount).toBe(1000);
      expect(result.cod_summary_today.total_pending).toBe(2000);
      expect(result.cash_settlement_due).toBe(100.25);
      expect(result.summary.delivered).toBe(10);
      expect(result.summary.pickup).toBe(15);
      expect(result.summary.total_parcel).toBe(10 + 2 + 1 + 0 + 3 + 0 + 15); // 31

      const expectedSummaryStart = getDhakaTodayRange(mockRider.created_at).start;
      const expectedSummaryEnd = getDhakaTodayRange().end;
      expect(result.summary.date_range.start).toEqual(expectedSummaryStart);
      expect(result.summary.date_range.end).toEqual(expectedSummaryEnd);
    });
  });
});
