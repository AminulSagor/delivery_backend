import {
  Body,
  Controller,
  Post,
  Get,
  Query,
  UseGuards,
  Request,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { GetUploadUrlDto } from './dto/get-upload-url.dto';
import { UploadModule as UploadCategory } from './dto/get-upload-url.dto';
import { v4 as uuidv4 } from 'uuid';
import { extname } from 'path';
import { S3Service } from './s3-upload.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { JwtPayload } from '../common/interfaces/jwt-payload.interface';
import { UserRole } from '../common/enums/user-role.enum';
import { UploadAccessService } from './upload-access.service';

@Controller('upload')
@UseGuards(JwtAuthGuard)
export class UploadController {
  constructor(
    private readonly s3Service: S3Service,
    private readonly uploadAccessService: UploadAccessService,
  ) {}

  private authorizeModule(role: UserRole, module: UploadCategory): void {
    if (role === UserRole.ADMIN) return;

    const moduleFamily = module.split('/')[0];
    const allowedFamilies: Partial<Record<UserRole, string[]>> = {
      [UserRole.MERCHANT]: ['merchants'],
      [UserRole.RIDER]: ['riders'],
      [UserRole.HUB_MANAGER]: ['riders', 'hubs'],
      [UserRole.STAFF]: ['staff'],
    };

    if (!allowedFamilies[role]?.includes(moduleFamily)) {
      throw new ForbiddenException(
        'Your account type cannot access this file category',
      );
    }
  }

  private normalizeFileKey(fileKey: string): {
    fileKey: string;
    module: UploadCategory;
  } {
    let key = fileKey.trim();
    if (/^https?:\/\//i.test(key)) {
      try {
        key = decodeURIComponent(
          new URL(key).pathname.replace(/^\/+/, ''),
        );
      } catch {
        throw new BadRequestException('Invalid fileKey');
      }
    }

    const segments = key.split('/');
    if (
      !key ||
      segments.some((segment) => !segment || segment === '.' || segment === '..')
    ) {
      throw new BadRequestException('Invalid fileKey');
    }

    const module = segments.slice(0, 2).join('/');
    if (!Object.values(UploadCategory).includes(module as UploadCategory)) {
      throw new BadRequestException('Unsupported file category');
    }
    return { fileKey: key, module: module as UploadCategory };
  }

  @Post('signed-url')
  async getSignedUrl(
    @Body() dto: GetUploadUrlDto,
    @Request() req: { user: JwtPayload },
  ) {
    this.authorizeModule(req.user.role, dto.module);

    // 1. Determine a unique file path (Key)
    const fileExt = extname(dto.fileName);
    const uniqueId = uuidv4();
    const timestamp = Date.now();

    // Example: merchants/nid/550e8400-e29b-...-1709... .png
    const key = `${dto.module}/${uniqueId}-${timestamp}${fileExt}`;

    // 2. Generate the Pre-Signed URL
    // NOW VALID: Passes 2 arguments (Key, Type)
    const result = await this.s3Service.generateUploadUrl(key, dto.fileType);

    return {
      success: true,
      message: 'Signed URL generated successfully',
      ...result,
    };
  }

  /**
   * Regenerate read URL for an existing file
   * Use this when the stored readUrl has expired (after 7 days)
   *
   * @param fileKey - The file key from the original upload (e.g., "merchants/logo/abc-123.jpg")
   *                  Pass as query parameter: ?fileKey=merchants/logo/abc-123.jpg
   */
  @Get('read-url')
  async getReadUrl(
    @Query('fileKey') fileKey: string,
    @Request() req: { user: JwtPayload },
    @Query('verify_exists') verifyExists?: string,
  ) {
    if (typeof fileKey !== 'string' || !fileKey.trim()) {
      throw new BadRequestException('fileKey query parameter is required');
    }

    const normalized = this.normalizeFileKey(fileKey);
    this.authorizeModule(req.user.role, normalized.module);
    if (!(await this.uploadAccessService.canReadFile(req.user, normalized.fileKey))) {
      throw new NotFoundException('File not found');
    }
    if (verifyExists === 'true') {
      await this.s3Service.assertFileExists(normalized.fileKey);
    }

    const readUrl = await this.s3Service.generateReadUrl(
      normalized.fileKey,
    );

    return {
      success: true,
      message: 'Read URL generated successfully',
      readUrl,
      fileKey: normalized.fileKey,
    };
  }
}
