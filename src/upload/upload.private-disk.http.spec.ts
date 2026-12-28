import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { existsSync } from 'node:fs';
import request from 'supertest';
import { UploadController } from './upload.controller';
import { UploadService } from './upload.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';

// The big-file route must park the file on disk (never in memory) and leave nothing behind.
describe('POST api/upload/private-file', () => {
  let app: INestApplication;
  const seen: { path?: string; buffer?: Buffer; existed?: boolean; size?: number }[] = [];
  const service = {
    uploadPrivateFile: jest.fn(async (file: Express.Multer.File) => {
      seen.push({ path: file.path, buffer: file.buffer, existed: existsSync(file.path), size: file.size });
      return { publicId: 'p', resourceType: 'raw', fileName: file.originalname, fileSize: file.size, mimeType: 'application/zip' };
    }),
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [UploadController], providers: [{ provide: UploadService, useValue: service }] })
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = { userId: 's1', role: 'seller' }; return true; } })
      .overrideGuard(RolesGuard).useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => { await app?.close(); });

  it('streams from a temporary file and deletes it afterwards', async () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(20000, 1)]);
    await request(app.getHttpServer()).post('/api/upload/private-file').attach('file', zip, 'pack.zip').expect(201);
    expect(seen[0].buffer).toBeUndefined();
    expect(seen[0].existed).toBe(true);
    expect(seen[0].size).toBe(zip.length);
    expect(existsSync(seen[0].path!)).toBe(false);
  });

  it('refuses a file whose content does not match its name', async () => {
    await request(app.getHttpServer()).post('/api/upload/private-file').attach('file', Buffer.from('not a zip at all'), 'pack.zip').expect(400);
    expect(service.uploadPrivateFile).toHaveBeenCalledTimes(1);
  });
});
