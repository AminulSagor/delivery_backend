import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BikeType } from '../entities/rider.entity';
import { CreateAdminRiderDto } from './create-admin-rider.dto';
import { CreateRiderDto } from './create-rider.dto';

describe('CreateRiderDto', () => {
  const validPayload = {
    full_name: 'Test Rider',
    phone: '01700000000',
    password: 'password123',
    guardian_mobile_no: '01800000000',
    bike_type: BikeType.MOTORCYCLE,
    present_address: 'Dhaka',
    permanent_address: 'Dhaka',
    fixed_salary: 10000,
    commission_per_delivery: 20,
  };

  it('allows rider creation without NID or driving licence', async () => {
    const dto = plainToInstance(CreateRiderDto, validPayload);

    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('normalizes blank NID and licence values to null', async () => {
    const dto = plainToInstance(CreateRiderDto, {
      ...validPayload,
      nid_number: '   ',
      license_no: '',
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
    expect(dto.nid_number).toBeNull();
    expect(dto.license_no).toBeNull();
  });

  it('accepts a blank permanent address on the Admin route', async () => {
    const dto = plainToInstance(CreateAdminRiderDto, {
      ...validPayload,
      hub_id: '91a66d56-8ebe-4dec-8b3c-538e7c45facc',
      present_address: '  Dhaka  ',
      permanent_address: '   ',
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
    expect(dto.present_address).toBe('Dhaka');
    expect(dto.permanent_address).toBe('');
  });

  it('requires a valid Hub UUID for Admin creation', async () => {
    const dto = plainToInstance(CreateAdminRiderDto, {
      ...validPayload,
      hub_id: 'invalid-hub',
    });

    await expect(validate(dto)).resolves.toEqual([
      expect.objectContaining({ property: 'hub_id' }),
    ]);
  });

  it('keeps permanent address required on the Hub Manager route', async () => {
    const dto = plainToInstance(CreateRiderDto, {
      ...validPayload,
      permanent_address: '',
    });

    await expect(validate(dto)).resolves.toEqual([
      expect.objectContaining({ property: 'permanent_address' }),
    ]);
  });
});
