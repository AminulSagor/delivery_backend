import { InternalServerErrorException } from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard';

describe('JwtAuthGuard JWT secret configuration', () => {
  it('fails closed instead of accepting the legacy fallback secret', () => {
    const reflector = { get: jest.fn().mockReturnValue(false) };
    const configService = { get: jest.fn().mockReturnValue(undefined) };
    const guard = new JwtAuthGuard(reflector as any, configService as any);
    const context = {
      getHandler: jest.fn(),
      switchToHttp: () => ({
        getRequest: () => ({ headers: { authorization: 'Bearer token' } }),
      }),
    } as any;

    expect(() => guard.canActivate(context)).toThrow(
      InternalServerErrorException,
    );
  });

  it('does not accept the known weak fallback as an explicitly configured secret', () => {
    const reflector = { get: jest.fn().mockReturnValue(false) };
    const configService = { get: jest.fn().mockReturnValue('secret') };
    const guard = new JwtAuthGuard(reflector as any, configService as any);
    const context = {
      getHandler: jest.fn(),
      switchToHttp: () => ({
        getRequest: () => ({ headers: { authorization: 'Bearer token' } }),
      }),
    } as any;

    expect(() => guard.canActivate(context)).toThrow(
      InternalServerErrorException,
    );
  });
});
