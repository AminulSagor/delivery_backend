import { ForbiddenException } from '@nestjs/common';
import { UploadController } from './upload.controller';
import { UploadModule } from './dto/get-upload-url.dto';
import { UserRole } from '../common/enums/user-role.enum';

describe('UploadController role boundaries', () => {
  const s3Service = {
    generateUploadUrl: jest.fn(),
    generateReadUrl: jest.fn(),
    assertFileExists: jest.fn(),
  };
  const uploadAccessService = {
    canReadFile: jest.fn(),
  };
  let controller: UploadController;

  beforeEach(() => {
    jest.clearAllMocks();
    s3Service.generateUploadUrl.mockResolvedValue({
      signedUrl: 'https://storage.example/upload',
      fileKey: 'merchants/nid/file.png',
      readUrl: 'https://storage.example/read',
    });
    s3Service.generateReadUrl.mockResolvedValue('https://storage.example/read');
    uploadAccessService.canReadFile.mockResolvedValue(true);
    controller = new UploadController(
      s3Service as any,
      uploadAccessService as any,
    );
  });

  it('does not allow a merchant to request a rider upload URL', async () => {
    await expect(
      controller.getSignedUrl(
        {
          fileName: 'id.png',
          fileType: 'image/png',
          module: UploadModule.RIDERS_NID,
        },
        { user: { role: UserRole.MERCHANT } } as any,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(s3Service.generateUploadUrl).not.toHaveBeenCalled();
  });

  it('allows a rider to request a rider upload URL', async () => {
    await controller.getSignedUrl(
      {
        fileName: 'id.png',
        fileType: 'image/png',
        module: UploadModule.RIDERS_NID,
      },
      { user: { role: UserRole.RIDER } } as any,
    );

    expect(s3Service.generateUploadUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^riders\/nid\//),
      'image/png',
    );
  });

  it('does not allow a merchant to read a rider file key', async () => {
    await expect(
      controller.getReadUrl('riders/nid/file.png', {
        user: { role: UserRole.MERCHANT },
      } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(s3Service.generateReadUrl).not.toHaveBeenCalled();
    expect(uploadAccessService.canReadFile).not.toHaveBeenCalled();
  });

  it('allows administrators to read files across role families', async () => {
    await controller.getReadUrl('riders/nid/file.png', {
      user: { role: UserRole.ADMIN },
    } as any);

    expect(uploadAccessService.canReadFile).toHaveBeenCalledWith(
      { role: UserRole.ADMIN },
      'riders/nid/file.png',
    );
    expect(s3Service.generateReadUrl).toHaveBeenCalledWith(
      'riders/nid/file.png',
    );
  });

  it('does not issue a read URL for an unowned file key', async () => {
    uploadAccessService.canReadFile.mockResolvedValue(false);

    await expect(
      controller.getReadUrl('merchants/nid/file.png', {
        user: { role: UserRole.MERCHANT, merchantId: 'merchant-a' },
      } as any),
    ).rejects.toThrow('File not found');
    expect(s3Service.generateReadUrl).not.toHaveBeenCalled();
  });

  it('checks recorded NID files before signing a verification preview', async () => {
    s3Service.assertFileExists.mockRejectedValueOnce(new Error('Object missing'));
    await expect(controller.getReadUrl(
      'merchants/nid/file.png',
      { user: { role: UserRole.ADMIN } } as any,
      'true',
    )).rejects.toThrow('Object missing');
    expect(s3Service.assertFileExists).toHaveBeenCalledWith('merchants/nid/file.png');
    expect(s3Service.generateReadUrl).not.toHaveBeenCalled();
  });
});
