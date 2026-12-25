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
    it.each([
      ['2026-04-30T12:00:00.000Z', 1000],
      ['2026-04-29T17:59:59.000Z', 0], // 29 April 23:59 in Dhaka
      ['2026-04-29T18:00:00.000Z', 1000], // 30 April 00:00 in Dhaka
      ['2026-04-30T18:00:00.000Z', 0], // 1 May 00:00 in Dhaka
      ['2026-02-28T12:00:00.000Z', 1000],
      ['2028-02-28T12:00:00.000Z', 0], // leap year
      ['2028-02-29T12:00:00.000Z', 1000],
      ['2026-12-31T12:00:00.000Z', 1000],
    ])('adds the fixed salary only on the last day (%s)', async (now, salary) => {
      jest.setSystemTime(new Date(now));
      mockParcelRepo.count.mockResolvedValue(0);
      mockPickupRepo.count.mockResolvedValue(0);
      mockQueryBuilder.getCount.mockResolvedValue(0);
      mockQueryBuilder.getRawOne.mockResolvedValue({ total: 0, pending: 0 });

      const { earnings } = await service.getFinanceSummary('rider-1');

      expect(earnings.this_month).toBe(salary);
      expect(earnings.breakdown.this_month.fixed_salary).toBe(salary);
    });

    it.each([
      ['approved on the 21st', { approved_at: new Date('2026-04-21T05:00:00Z') }, 5000],
      ['approved on the last day', { approved_at: new Date('2026-04-30T05:00:00Z') }, 500],
      // 20 April 18:00 UTC is already 21 April in Dhaka.
      ['approved just after Dhaka midnight', { approved_at: new Date('2026-04-20T18:00:00Z') }, 5000],
      ['approved on the 1st', { approved_at: new Date('2026-04-01T05:00:00Z') }, 15000],
      ['approved last month', { approved_at: new Date('2026-03-20T05:00:00Z') }, 15000],
      ['created by admin on the 21st', { approved_at: null, created_at: new Date('2026-04-21T05:00:00Z') }, 5000],
    ])('gives a new rider only their share of the first month: %s', async (_, dates, salary) => {
      jest.setSystemTime(new Date('2026-04-30T12:00:00.000Z'));
      mockRiderRepo.findOne.mockResolvedValueOnce({
        ...mockRider,
        ...dates,
        fixed_salary: '15000.00',
      });
      mockParcelRepo.count.mockResolvedValue(0);
      mockPickupRepo.count.mockResolvedValue(0);
      mockQueryBuilder.getCount.mockResolvedValue(0);
      mockQueryBuilder.getRawOne.mockResolvedValue({ total: 0, pending: 0 });

      const { earnings } = await service.getFinanceSummary('rider-1');

      expect(earnings.this_month).toBe(salary);
    });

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
      // Price-changed parcels earn commission too, as in the salary payment.
      expect(mockParcelRepo.count.mock.calls[0][0].where).not.toHaveProperty(
        'is_price_changed',
      );
      expect(result.earnings.this_month).toBe(100 * 20); // commission only
      expect(result.earnings.breakdown.today).toEqual({
        fixed_salary: 0,
        commission: 100,
        total: 100,
      });
      expect(result.earnings.breakdown.this_month).toEqual({
        fixed_salary: 0,
        commission: 2000,
        total: 2000,
      });
      expect(result.tasks_for_today.total).toBe(19);
      expect(result.tasks_for_today.pickups).toBe(5);
      expect(result.tasks_for_today.deliveries).toBe(12);
      expect(result.tasks_for_today.returned).toBe(2);
      expect(result.cards.tasks_for_today.total).toBe(19);
      expect(result.cards.tasks_for_today.pickups).toBe(5);
      expect(result.cards.tasks_for_today.deliveries).toBe(12);
      expect(result.cards.tasks_for_today.returned).toBe(2);
      // Cash still with the rider plus the due left from the last settlement.
      expect(result.cards.cod_collected.total).toBe(1100.25);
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
