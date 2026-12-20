/**
 * File lifecycle regression tests (real MongoDB, stubbed object storage).
 *
 * Permanent delete and content replace both iterate `file.versions`, but the File schema had
 * lost that path, so every permanent delete returned 500 ("file.versions is not iterable").
 */
const mongoose = require('mongoose');
const File = require('../../src/models/File');
const FileMetadata = require('../../src/models/FileMetadata');
const FileService = require('../../src/services/FileService');

const TENANT = 'tenant-lifecycle';
const USER = 'user-lifecycle';

function makeService() {
  const service = new FileService();
  service.storageAdapter = {
    delete: jest.fn().mockResolvedValue(undefined),
    uploadBuffer: jest.fn().mockResolvedValue({ location: 'https://cdn.test/new.png', key: 'new' }),
  };
  service.scanFileAsync = jest.fn();
  return service;
}

async function seedFile(extra = {}) {
  return File.create({
    tenantId: TENANT,
    originalName: 'a.png',
    storageKey: `files/${TENANT}/${USER}/${Date.now()}-${Math.random()}-a.png`,
    size: 10,
    mimeType: 'image/png',
    extension: '.png',
    uploader: USER,
    ...extra,
  });
}

describe('file lifecycle', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    }
  });
  afterEach(async () => {
    await File.deleteMany({ tenantId: TENANT });
    await FileMetadata.deleteMany({ tenantId: TENANT });
  });
  afterAll(async () => {
    await mongoose.disconnect();
  });

  it('permanently deletes a file, its storage object and its metadata record', async () => {
    const service = makeService();
    const file = await seedFile();
    await FileMetadata.create({ fileId: file._id, tenantId: TENANT, business: { description: 'd' }, audit: { uploader: USER } });

    const res = await service.deleteFile(String(file._id), USER, TENANT, 'req-1', true, { isAdmin: true });

    expect(res.message).toMatch(/permanently deleted/i);
    expect(service.storageAdapter.delete).toHaveBeenCalledWith(file.storageKey);
    expect(await File.findById(file._id)).toBeNull();
    expect(await FileMetadata.findOne({ fileId: file._id })).toBeNull();
  });

  it('also removes stored previous versions on permanent delete', async () => {
    const service = makeService();
    const file = await seedFile({ versions: [{ versionId: 'v1', storageKey: 'old-key', size: 5, mimeType: 'image/png' }] });

    await service.deleteFile(String(file._id), USER, TENANT, 'req-2', true, { isAdmin: true });

    expect(service.storageAdapter.delete).toHaveBeenCalledWith('old-key');
  });

  it('records the previous content as a version when content is replaced', async () => {
    const service = makeService();
    const file = await seedFile();

    const updated = await service.replaceFileContent(
      String(file._id), USER, TENANT,
      { originalname: 'b.png', size: 20, mimetype: 'image/png', buffer: Buffer.from('x') },
      'req-3', { isAdmin: true },
    );

    expect(updated.versions).toHaveLength(1);
    expect(updated.versions[0].storageKey).toBe(file.storageKey);
  });

  it('TTL cleanup deletes files whose FileMetadata expiresAt has passed, and only those', async () => {
    const service = makeService();
    const expired = await seedFile();
    const fresh = await seedFile();
    await FileMetadata.create({ fileId: expired._id, tenantId: TENANT, business: { expiresAt: new Date(Date.now() - 1000) }, audit: { uploader: USER } });
    await FileMetadata.create({ fileId: fresh._id, tenantId: TENANT, business: { expiresAt: new Date(Date.now() + 86400000) }, audit: { uploader: USER } });

    const result = await service.cleanupExpiredFiles();

    expect(result.deleted).toBe(1);
    expect(await File.findById(expired._id)).toBeNull();
    expect(await File.findById(fresh._id)).not.toBeNull();
  });
});
