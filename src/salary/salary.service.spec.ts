import { StaffPosition } from '../common/enums/staff-position.enum';
import { SalaryService } from './salary.service';

describe('SalaryService first-month salary', () => {
  beforeEach(() =>
    jest.useFakeTimers().setSystemTime(new Date('2026-04-25T12:00:00.000Z')),
  );
  afterEach(() => jest.useRealTimers());

  const details = async (position: StaffPosition, rider: object | null) => {
    const service = Object.create(SalaryService.prototype) as SalaryService;
    Object.assign(service, {
      staffRepository: {
        findOne: async () => ({
          id: 'staff-1',
          user_id: 'user-1',
          position,
          fixed_salary: '15000.00',
        }),
      },
      riderRepository: { findOne: async () => rider },
      parcelRepository: { count: async () => 3 },
    });
    return (await service.getCreateDetails('staff-1')).data;
  };

  it.each([
    ['joined on the 21st', '2026-04-21T05:00:00Z', 5000],
    ['joined just after Dhaka midnight', '2026-04-20T18:00:00Z', 5000],
    ['joined on the 1st', '2026-04-01T05:00:00Z', 15000],
    ['joined an earlier month', '2026-01-10T05:00:00Z', 15000],
  ])('pays a rider who %s their share', async (_, approvedAt, salary) => {
    const data = await details(StaffPosition.RIDER, {
      id: 'rider-1',
      approved_at: new Date(approvedAt),
      commission_per_delivery: '20.00',
    });

    expect(data.salary_summary).toEqual({ basic_salary: salary, per_day: 500 });
    expect(data.staff_information.base_salary).toBe(15000);
    expect(data.calculated_payment_amount).toBe(salary + 60);
  });

  it('uses the creation date when an admin created the rider', async () => {
    const data = await details(StaffPosition.RIDER, {
      approved_at: null,
      created_at: new Date('2026-04-21T05:00:00Z'),
    });
    expect(data.salary_summary.basic_salary).toBe(5000);
  });

  it('leaves other staff salaries unchanged', async () => {
    const data = await details(StaffPosition.COURIER, null);
    expect(data.calculated_payment_amount).toBe(15000);
  });
});
