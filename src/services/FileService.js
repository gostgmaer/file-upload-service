const { v4: uuidv4 } = require('uuid');
const path = require('path');
const File = require('../models/File');
const FileTransaction = require('../models/FileTransaction');
const AdapterFactory = require('../adapters/AdapterFactory');
const AppError = require('../utils/appError');
const { scanning } = require('../config');
const { scanBuffer } = require('../utils/clamavScanner');

class FileService {
  constructor() {
    this.storageAdapter = AdapterFactory.createAdapter();
  }

  /**
   * Generate a tenant-scoped storage key.
   * Pattern: files/{tenantId}/{userId}/{timestamp}-{uuid}-{sanitizedName}{ext}
   */
  generateStorageKey(originalName, uploaderId, tenantId) {
    const timestamp = Date.now();
    const uuid = uuidv4();
    const extension = path.extname(originalName);
    const sanitizedName = path
      .basename(originalName, extension)
      .replace(/[^a-zA-Z0-9-_]/g, '_')
      .substring(0, 50);

    return `files/${tenantId}/${uploaderId}/${timestamp}-${uuid}-${sanitizedName}${extension}`;
  }

  async logTransaction(tenantId, fileId, operation, performedBy, requestId, payload = {}) {
    try {
      const transaction = new FileTransaction({
        tenantId,
        fileId,
        operation,
        performedBy,
        requestId,
        payload,
        status: 'pending',
      });

      await transaction.save();
      return transaction;
    } catch (error) {
      throw error;
    }
  }

  async updateTransaction(transactionId, status, providerResponse = null, error = null) {
    try {
      const update = { status };
      if (providerResponse) update.providerResponse = providerResponse;
      if (error) update.error = error;

      await FileTransaction.findByIdAndUpdate(transactionId, update);
    } catch (error) {
      // Non-critical — swallow to avoid masking original error
    }
  }

  /**
   * Fire-and-forget post-upload malware scan (intentionally not awaited by
   * callers - "even an async post-upload scan" is the accepted mitigation
   * for this finding, so it never adds latency or failure-coupling to the
   * upload request itself). Never marks a file CLEAN without a real scan
   * result - SKIPPED/ERROR are distinct, honest outcomes.
   */
  scanFileAsync(file, buffer) {
    if (!scanning.enabled) {
      console.warn(
        `[VirusScan] CLAMAV_HOST not configured - file ${file._id} stored with scanStatus=SKIPPED (not scanned).`
      );
      File.findByIdAndUpdate(file._id, { scanStatus: 'SKIPPED' }).catch(() => {});
      return;
    }

    scanBuffer(buffer, { host: scanning.clamavHost, port: scanning.clamavPort })
      .then(async (result) => {
        if (result.clean) {
          await File.findByIdAndUpdate(file._id, { scanStatus: 'CLEAN' });
          return;
        }
        console.warn(
          `[VirusScan] File ${file._id} flagged INFECTED (${result.signature}) - removing from storage.`
        );
        await File.findByIdAndUpdate(file._id, { scanStatus: 'INFECTED', status: 'deleted' });
        await this.storageAdapter.delete(file.storageKey).catch(() => {});
      })
      .catch(async (err) => {
        console.error(`[VirusScan] Scan failed for file ${file._id}: ${err.message}`);
        await File.findByIdAndUpdate(file._id, { scanStatus: 'ERROR' }).catch(() => {});
      });
  }

  async uploadFile(fileData, uploaderId, tenantId, requestId, metadata = {}) {
    const transaction = await this.logTransaction(
      tenantId,
      null,
      'upload',
      uploaderId,
      requestId,
      { originalName: fileData.originalname, size: fileData.size, mimeType: fileData.mimetype }
    );

    try {
      const storageKey = this.generateStorageKey(fileData.originalname, uploaderId, tenantId);
      const extension = path.extname(fileData.originalname).toLowerCase();

      const uploadResult = await this.storageAdapter.uploadBuffer(fileData.buffer, storageKey, {
        contentType: fileData.mimetype,
        metadata: metadata,
      });

      const file = new File({
        tenantId,
        originalName: fileData.originalname,
        storageKey,
        size: fileData.size,
        mimeType: fileData.mimetype,
        extension,
        uploader: uploaderId || 'anonymous',
        publicUrl: uploadResult.location,
        category: metadata.category || '',
      });

      await file.save();
      this.scanFileAsync(file, fileData.buffer);

      // Extract production-grade metadata and store in dedicated indexed FileMetadata table
      try {
        const MetadataExtractor = require('../utils/MetadataExtractor');
        const FileMetadata = require('../models/FileMetadata');
        const technicalMeta = await MetadataExtractor.extract(
          fileData.buffer,
          fileData.mimetype,
          fileData.originalname
        );

        await FileMetadata.create({
          fileId: file._id,
          tenantId,
          technical: technicalMeta,
          business: {
            title: metadata.title || '',
            description: metadata.description || '',
            category: metadata.category || '',
            tags: metadata.tags || [],
            author: metadata.author || '',
            source: metadata.source || '',
            language: metadata.language || '',
            altText: metadata.altText || '',
            isPublic: metadata.isPublic || false,
            expiresAt: metadata.expiresAt || null,
            linkedTo: metadata.linkedTo || {},
            custom: metadata.custom || {},
          },
          audit: {
            uploader: uploaderId || 'anonymous',
            ipAddress: metadata.audit?.ipAddress || '',
            userAgent: metadata.audit?.userAgent || '',
          },
        });
      } catch (metaErr) {
        console.warn(`[FileService] Metadata extraction warning for file ${file._id}: ${metaErr.message}`);
      }

      await this.updateTransaction(transaction._id, 'success', uploadResult);
      transaction.fileId = file._id;
      await transaction.save();

      return file;
    } catch (error) {
      await this.updateTransaction(transaction._id, 'failed', null, error.message);
      throw error;
    }
  }

  async getFileById(fileId, tenantId, userId = null, accessOptions = {}) {
    try {
      const { isAdmin = false, allowPublic = false } = accessOptions;
      const query = { _id: fileId, tenantId, status: 'active' };

      if (!isAdmin) {
        // Fail closed: non-admin callers are always scoped to their own
        // files, regardless of whether userId was resolved. A missing/null
        // userId must never widen the query to "match anything" - it should
        // match nothing instead. Read call sites (getFileById/download) opt
        // into the wider allowPublic match explicitly; mutation call sites
        // (rename/update/replace/delete) keep the strict owner-only match.
        // Visibility lives in FileMetadata.business.isPublic (File has no `metadata`
        // path), so the old `metadata.isPublic` match never let anyone read a public file.
        const FileMetadata = require('../models/FileMetadata');
        const isPublic = allowPublic
          && (await FileMetadata.exists({ fileId, tenantId, 'business.isPublic': true }));
        if (!isPublic) query.uploader = userId;
      }

      const file = await File.findOne(query).populate('metadataDoc');
      if (!file) throw AppError.notFound('File not found');

      return file;
    } catch (error) {
      throw error;
    }
  }

  async getFiles(tenantId, filters = {}, pagination = {}, sorting = {}) {
    try {
      const { page = 1, limit = 20 } = pagination;
      const { sortBy = 'createdAt', sortOrder = -1 } = sorting;

      const query = { tenantId, status: 'active' };

      if (filters.uploader) query.uploader = filters.uploader;
      if (filters.mimeType) query.mimeType = filters.mimeType;
      if (filters.category) query.category = filters.category;
      if (filters.dateFrom || filters.dateTo) {
        query.createdAt = {};
        if (filters.dateFrom) query.createdAt.$gte = new Date(filters.dateFrom);
        if (filters.dateTo) query.createdAt.$lte = new Date(filters.dateTo);
      }

      // Business metadata (tags, description, visibility, language, links) lives in the
      // FileMetadata collection, not on File. These filters used to query `metadata.*`
      // on File, a path that no longer exists, so they silently matched nothing.
      const FileMetadata = require('../models/FileMetadata');
      const andClauses = [];

      const metaQuery = { tenantId };
      if (filters.tags && filters.tags.length > 0) metaQuery['business.tags'] = { $in: filters.tags };
      if (filters.isPublic !== undefined) metaQuery['business.isPublic'] = filters.isPublic;
      if (filters.language) metaQuery['business.language'] = filters.language;
      if (filters.linkedEntityType) metaQuery['business.linkedTo.entityType'] = filters.linkedEntityType;
      if (filters.linkedEntityId) metaQuery['business.linkedTo.entityId'] = filters.linkedEntityId;
      if (Object.keys(metaQuery).length > 1) {
        andClauses.push({ _id: { $in: await FileMetadata.distinct('fileId', metaQuery) } });
      }

      if (filters.visibleToUserId && filters.isPublic === undefined) {
        const publicIds = await FileMetadata.distinct('fileId', {
          tenantId,
          'business.isPublic': true,
        });
        andClauses.push({
          $or: [{ uploader: filters.visibleToUserId }, { _id: { $in: publicIds } }],
        });
      }

      if (filters.search) {
        // Escape user input: it is matched literally, never as a regex pattern.
        const pattern = new RegExp(String(filters.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const describedIds = await FileMetadata.distinct('fileId', {
          tenantId,
          'business.description': pattern,
        });
        andClauses.push({ $or: [{ originalName: pattern }, { _id: { $in: describedIds } }] });
      }

      if (andClauses.length === 1) {
        Object.assign(query, andClauses[0]);
      } else if (andClauses.length > 1) {
        query.$and = andClauses;
      }

      const sort = { [sortBy]: sortOrder };
      const skip = (page - 1) * limit;

      const [files, total] = await Promise.all([
        File.find(query).populate('metadataDoc').sort(sort).skip(skip).limit(limit),
        File.countDocuments(query),
      ]);

      return {
        files,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
        },
      };
    } catch (error) {
      throw error;
    }
  }

  async getDownloadStream(fileId, tenantId, userId = null, accessOptions = {}) {
    try {
      const file = await this.getFileById(fileId, tenantId, userId, accessOptions);
      const stream = await this.storageAdapter.getDownloadStream(file.storageKey);
      return { file, stream };
    } catch (error) {
      throw error;
    }
  }

  async getSignedDownloadUrl(fileId, tenantId, userId = null, options = {}, accessOptions = {}) {
    try {
      const file = await this.getFileById(fileId, tenantId, userId, accessOptions);
      const signedUrl = await this.storageAdapter.getSignedUrl(file.storageKey, options);
      return { file, signedUrl };
    } catch (error) {
      throw error;
    }
  }

  async updateFileMetadata(fileId, userId, tenantId, updates, requestId, accessOptions = {}) {
    const transaction = await this.logTransaction(tenantId, fileId, 'update_metadata', userId, requestId, updates);

    try {
      const file = await this.getFileById(fileId, tenantId, userId, accessOptions);

      // File-level fields stay on File. Business metadata lives in FileMetadata.business:
      // it used to be written to `metadata.*` on File, a path the schema no longer has,
      // so Mongoose dropped every metadata edit without an error.
      const fileUpdate = {};
      if (updates.originalName !== undefined) fileUpdate.originalName = updates.originalName;
      if (updates.category !== undefined) fileUpdate.category = updates.category;

      const businessFields = [
        'description', 'tags', 'custom', 'title', 'altText', 'author',
        'source', 'language', 'expiresAt', 'isPublic', 'linkedTo',
      ];
      const metaUpdate = {};
      if (updates.metadata) {
        for (const field of businessFields) {
          if (updates.metadata[field] !== undefined) metaUpdate[`business.${field}`] = updates.metadata[field];
        }
      }
      if (updates.category !== undefined) metaUpdate['business.category'] = updates.category;

      if (Object.keys(fileUpdate).length > 0) {
        await File.updateOne({ _id: file._id, tenantId }, fileUpdate, { runValidators: true });
      }
      if (Object.keys(metaUpdate).length > 0) {
        const FileMetadata = require('../models/FileMetadata');
        await FileMetadata.findOneAndUpdate(
          { fileId: file._id, tenantId },
          { $set: metaUpdate, $setOnInsert: { fileId: file._id, tenantId, 'audit.uploader': file.uploader || userId || 'unknown' } },
          { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
        );
      }

      const updatedFile = await File.findOne({ _id: file._id, tenantId }).populate('metadataDoc');

      await this.updateTransaction(transaction._id, 'success');

      return updatedFile;
    } catch (error) {
      await this.updateTransaction(transaction._id, 'failed', null, error.message);
      throw error;
    }
  }

  async replaceFileContent(fileId, userId, tenantId, newFileData, requestId, accessOptions = {}) {
    const transaction = await this.logTransaction(
      tenantId,
      fileId,
      'replace',
      userId,
      requestId,
      { originalName: newFileData.originalname, size: newFileData.size, mimeType: newFileData.mimetype }
    );

    try {
      const file = await this.getFileById(fileId, tenantId, userId, accessOptions);

      const newStorageKey = this.generateStorageKey(newFileData.originalname, userId, tenantId);
      const newExtension = path.extname(newFileData.originalname).toLowerCase();

      const uploadResult = await this.storageAdapter.uploadBuffer(newFileData.buffer, newStorageKey, {
        contentType: newFileData.mimetype,
      });

      const currentVersion = {
        versionId: file.versions.length + 1,
        storageKey: file.storageKey,
        size: file.size,
        mimeType: file.mimeType,
        createdAt: file.updatedAt,
      };

      const updatedFile = await File.findOneAndUpdate(
        { _id: fileId, tenantId },
        {
          $set: {
            originalName: newFileData.originalname,
            storageKey: newStorageKey,
            size: newFileData.size,
            mimeType: newFileData.mimetype,
            extension: newExtension,
            publicUrl: uploadResult.location,
            // Content changed - the previous scan result no longer applies.
            scanStatus: 'PENDING',
          },
          $push: { versions: currentVersion },
        },
        { new: true, runValidators: true }
      );
      this.scanFileAsync(updatedFile, newFileData.buffer);

      await this.updateTransaction(transaction._id, 'success', uploadResult);

      return updatedFile;
    } catch (error) {
      await this.updateTransaction(transaction._id, 'failed', null, error.message);
      throw error;
    }
  }

  async deleteFile(fileId, userId, tenantId, requestId, permanent = false, accessOptions = {}) {
    const operation = permanent ? 'permanent_delete' : 'delete';
    const transaction = await this.logTransaction(tenantId, fileId, operation, userId, requestId);

    try {
      const file = await this.getFileById(fileId, tenantId, userId, accessOptions);

      if (permanent) {
        await this.storageAdapter.delete(file.storageKey);

        for (const version of file.versions) {
          try {
            await this.storageAdapter.delete(version.storageKey);
          } catch (err) {
            // Log but continue — version cleanup is best-effort
          }
        }

        await File.findOneAndDelete({ _id: fileId, tenantId });
        await require('../models/FileMetadata').deleteOne({ fileId, tenantId });

        await this.updateTransaction(transaction._id, 'success');

        return { message: 'File permanently deleted' };
      } else {
        const deletedFile = await File.findOneAndUpdate(
          { _id: fileId, tenantId },
          { status: 'deleted' },
          { new: true }
        );

        await this.updateTransaction(transaction._id, 'success');

        return deletedFile;
      }
    } catch (error) {
      await this.updateTransaction(transaction._id, 'failed', null, error.message);
      throw error;
    }
  }

  /**
   * Permanently deletes files whose metadata.expiresAt has passed - the field
   * has existed on the schema since the start but nothing ever enforced it,
   * so storage grew unbounded for any caller that set it. Intended to be
   * called periodically by a background job (see jobs/expiredFilesCleanup.js),
   * not from a request path - spans all tenants by design (each file still
   * carries its own tenantId for the transaction log).
   */
  async cleanupExpiredFiles(batchSize = 200) {
    // expiresAt lives on FileMetadata (business.expiresAt), not on File.
    const FileMetadata = require('../models/FileMetadata');
    const expiredMeta = await FileMetadata.find({ 'business.expiresAt': { $lte: new Date() } })
      .limit(batchSize)
      .lean();
    const expiresAtById = new Map(expiredMeta.map((m) => [String(m.fileId), m.business.expiresAt]));
    const expired = await File.find({
      _id: { $in: expiredMeta.map((m) => m.fileId) },
      status: { $ne: 'deleted' },
    });

    let deleted = 0;
    let failed = 0;

    for (const file of expired) {
      const transaction = await this.logTransaction(
        file.tenantId,
        file._id,
        'permanent_delete',
        'system:ttl-cleanup',
        `ttl-cleanup-${file._id}`,
        { reason: 'metadata.expiresAt elapsed', expiresAt: expiresAtById.get(String(file._id)) }
      );

      try {
        await this.storageAdapter.delete(file.storageKey);
        for (const version of file.versions) {
          try {
            await this.storageAdapter.delete(version.storageKey);
          } catch (err) {
            // Version cleanup is best-effort, same as deleteFile()
          }
        }
        await File.findByIdAndDelete(file._id);
        await FileMetadata.deleteOne({ fileId: file._id, tenantId: file.tenantId });
        await this.updateTransaction(transaction._id, 'success');
        deleted++;
      } catch (error) {
        await this.updateTransaction(transaction._id, 'failed', null, error.message);
        failed++;
      }
    }

    return { scanned: expired.length, deleted, failed };
  }

  async renameFile(fileId, userId, tenantId, newName, requestId, accessOptions = {}) {
    const transaction = await this.logTransaction(
      tenantId,
      fileId,
      'rename',
      userId || 'anonymous',
      requestId,
      { newName }
    );

    try {
      // Verify file exists and caller owns it - matches updateFileMetadata
      // and replaceFileContent, which already scope by userId.
      await this.getFileById(fileId, tenantId, userId, accessOptions);

      const trimmedName = newName.trim();
      if (!trimmedName) throw new Error('Name cannot be empty');

      const updatedFile = await File.findOneAndUpdate(
        { _id: fileId, tenantId },
        { originalName: trimmedName },
        { new: true, runValidators: true }
      );

      if (!updatedFile) throw new Error('File not found');

      await this.updateTransaction(transaction._id, 'success');

      return updatedFile;
    } catch (error) {
      await this.updateTransaction(transaction._id, 'failed', null, error.message);
      throw error;
    }
  }

  async getFileTransactions(fileId, tenantId, userId = null) {
    try {
      await this.getFileById(fileId, tenantId, userId);

      const transactions = await FileTransaction.find({ fileId, tenantId }).sort({ createdAt: -1 });

      return transactions;
    } catch (error) {
      throw error;
    }
  }

  // ─── Bulk operations ────────────────────────────────────────────────────────

  /**
   * Bulk soft-delete or permanent-delete a list of file IDs.
   * Returns { succeeded: [...], failed: [...] } — never throws for individual failures.
   */
  async bulkDelete(fileIds, userId, tenantId, requestId, permanent = false) {
    const succeeded = [];
    const failed = [];

    await Promise.all(
      fileIds.map(async (fileId) => {
        try {
          await this.deleteFile(fileId, userId, tenantId, requestId, permanent);
          succeeded.push(fileId);
        } catch (err) {
          failed.push({ id: fileId, reason: err.message });
        }
      })
    );

    return { succeeded, failed };
  }

  /**
   * Apply the same metadata patch to a list of file IDs.
   * Returns { succeeded: [...], failed: [...] }.
   */
  async bulkUpdateMetadata(fileIds, userId, tenantId, updates, requestId) {
    const succeeded = [];
    const failed = [];

    await Promise.all(
      fileIds.map(async (fileId) => {
        try {
          const updated = await this.updateFileMetadata(fileId, userId, tenantId, updates, requestId);
          succeeded.push({ id: fileId, file: updated });
        } catch (err) {
          failed.push({ id: fileId, reason: err.message });
        }
      })
    );

    return { succeeded, failed };
  }

  /**
   * Generate signed download URLs for a list of file IDs.
   * Returns { succeeded: [...], failed: [...] }.
   */
  async bulkGetSignedUrls(fileIds, tenantId, options = {}) {
    const succeeded = [];
    const failed = [];

    await Promise.all(
      fileIds.map(async (fileId) => {
        try {
          const { file, signedUrl } = await this.getSignedDownloadUrl(fileId, tenantId, null, options);
          succeeded.push({
            id: fileId,
            originalName: file.originalName,
            mimeType: file.mimeType,
            size: file.size,
            signedUrl,
          });
        } catch (err) {
          failed.push({ id: fileId, reason: err.message });
        }
      })
    );

    return { succeeded, failed };
  }

  // ─── Presigned upload (single PUT) ─────────────────────────────────────────

  /**
   * Generate a presigned PUT URL so the client can upload directly to storage.
   * Creates a File record with status='pending' immediately.
   * Client must call confirmPresignedUpload() after the PUT succeeds.
   */
  async getPresignedUploadUrl(filename, contentType, size, userId, tenantId, metadata = {}, expirySeconds = 3600) {
    const requestId = uuidv4();
    const storageKey = this.generateStorageKey(filename, userId || 'anonymous', tenantId);
    const extension = path.extname(filename).toLowerCase();

    const uploadUrl = await this.storageAdapter.getPresignedUploadUrl(storageKey, {
      contentType,
      contentLength: size,
      expiry: expirySeconds,
    });

    const file = new File({
      tenantId,
      originalName: filename,
      storageKey,
      size,
      mimeType: contentType,
      extension,
      uploader: userId || 'anonymous',
      publicUrl: '',
      category: metadata.category || '',
      metadata: {
        description: metadata.description || '',
        tags: metadata.tags || [],
        custom: metadata.custom || {},
        title: metadata.title || '',
        altText: metadata.altText || '',
        author: metadata.author || '',
        source: metadata.source || '',
        language: metadata.language || '',
        expiresAt: metadata.expiresAt || null,
        isPublic: metadata.isPublic || false,
        linkedTo: metadata.linkedTo || {},
      },
      status: 'pending',
      pendingUpload: {
        expiresAt: new Date(Date.now() + expirySeconds * 1000),
      },
    });

    await file.save();

    await this.logTransaction(tenantId, file._id, 'presign_upload_init', userId, requestId, {
      originalName: filename,
      size,
      mimeType: contentType,
    });

    return {
      fileId: file._id,
      storageKey,
      uploadUrl,
      expiresIn: expirySeconds,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
    };
  }

  /**
   * Confirm that a presigned PUT upload has completed.
   * Verifies the object exists in storage, then marks the file record active.
   */
  async confirmPresignedUpload(fileId, tenantId, userId) {
    const requestId = uuidv4();

    const file = await File.findOne({ _id: fileId, tenantId, status: 'pending' });
    if (!file) throw AppError.notFound('Pending upload not found');

    if (file.pendingUpload?.expiresAt && new Date() > file.pendingUpload.expiresAt) {
      throw AppError.badRequest('Presigned upload URL has expired');
    }

    // Verify the object actually landed in storage
    let storageMetadata;
    try {
      storageMetadata = await this.storageAdapter.getMetadata(file.storageKey);
    } catch {
      throw AppError.badRequest('File not found in storage. Ensure the upload completed before confirming.');
    }

    const publicUrl = this._buildPublicUrl(file.storageKey);

    const updatedFile = await File.findOneAndUpdate(
      { _id: fileId, tenantId },
      {
        status: 'active',
        publicUrl,
        size: storageMetadata.size || file.size,
        $unset: { pendingUpload: '' },
      },
      { new: true }
    );

    await this.logTransaction(tenantId, fileId, 'presign_upload_confirm', userId, requestId, {
      storageKey: file.storageKey,
      size: storageMetadata.size,
    });

    return updatedFile;
  }

  // ─── Multipart presigned upload (S3 / R2 only) ─────────────────────────────

  /**
   * Initiate a multipart upload. Creates a pending File record and starts the
   * S3 multipart session. Returns the uploadId needed for part uploads.
   */
  async initiateMultipartUpload(filename, contentType, size, userId, tenantId, metadata = {}) {
    const requestId = uuidv4();
    const storageKey = this.generateStorageKey(filename, userId || 'anonymous', tenantId);
    const extension = path.extname(filename).toLowerCase();

    const { uploadId } = await this.storageAdapter.initiateMultipartUpload(storageKey, { contentType });

    const file = new File({
      tenantId,
      originalName: filename,
      storageKey,
      size,
      mimeType: contentType,
      extension,
      uploader: userId || 'anonymous',
      publicUrl: '',
      category: metadata.category || '',
      metadata: {
        description: metadata.description || '',
        tags: metadata.tags || [],
        custom: metadata.custom || {},
        title: metadata.title || '',
        altText: metadata.altText || '',
        author: metadata.author || '',
        source: metadata.source || '',
        language: metadata.language || '',
        expiresAt: metadata.expiresAt || null,
        isPublic: metadata.isPublic || false,
        linkedTo: metadata.linkedTo || {},
      },
      status: 'pending',
      pendingUpload: {
        uploadId,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24-hour window
      },
    });

    await file.save();

    await this.logTransaction(tenantId, file._id, 'multipart_upload_init', userId, requestId, {
      originalName: filename,
      size,
      mimeType: contentType,
      uploadId,
    });

    return { fileId: file._id, storageKey, uploadId };
  }

  /**
   * Return presigned URLs for the requested part numbers of an in-progress multipart upload.
   */
  async getPresignedPartUrls(fileId, tenantId, partNumbers) {
    const file = await File.findOne({ _id: fileId, tenantId, status: 'pending' });
    if (!file) throw AppError.notFound('Pending multipart upload not found');
    if (!file.pendingUpload?.uploadId) throw AppError.badRequest('No active multipart upload for this file');

    const parts = await this.storageAdapter.getPresignedPartUrls(
      file.storageKey,
      file.pendingUpload.uploadId,
      partNumbers
    );

    return { fileId, storageKey: file.storageKey, uploadId: file.pendingUpload.uploadId, parts };
  }

  /**
   * Complete the multipart upload. Marks the file record as active.
   */
  async completeMultipartUpload(fileId, tenantId, userId, parts) {
    const requestId = uuidv4();

    const file = await File.findOne({ _id: fileId, tenantId, status: 'pending' });
    if (!file) throw AppError.notFound('Pending multipart upload not found');
    if (!file.pendingUpload?.uploadId) throw AppError.badRequest('No active multipart upload for this file');

    const result = await this.storageAdapter.completeMultipartUpload(
      file.storageKey,
      file.pendingUpload.uploadId,
      parts
    );

    const publicUrl = result.location || this._buildPublicUrl(file.storageKey);

    const updatedFile = await File.findOneAndUpdate(
      { _id: fileId, tenantId },
      { status: 'active', publicUrl, $unset: { pendingUpload: '' } },
      { new: true }
    );

    await this.logTransaction(tenantId, fileId, 'multipart_upload_complete', userId, requestId, {
      storageKey: file.storageKey,
      etag: result.etag,
    });

    return updatedFile;
  }

  /**
   * Abort an in-progress multipart upload and remove the pending file record.
   */
  async abortMultipartUpload(fileId, tenantId, userId) {
    const requestId = uuidv4();

    const file = await File.findOne({ _id: fileId, tenantId, status: 'pending' });
    if (!file) throw AppError.notFound('Pending multipart upload not found');

    if (file.pendingUpload?.uploadId) {
      try {
        await this.storageAdapter.abortMultipartUpload(file.storageKey, file.pendingUpload.uploadId);
      } catch {
        // Best-effort: remove the DB record regardless
      }
    }

    await File.findOneAndDelete({ _id: fileId, tenantId });

    await this.logTransaction(tenantId, fileId, 'multipart_upload_abort', userId, requestId, {
      storageKey: file.storageKey,
    });

    return { message: 'Multipart upload aborted' };
  }

  // ─── Internal helpers ───────────────────────────────────────────────────────

  _buildPublicUrl(storageKey) {
    const { storage: storageConfig } = require('../config');
    const adapter = storageConfig.type || 'local';
    if (adapter === 's3') {
      return `https://${storageConfig.s3.bucket}.s3.${storageConfig.s3.region}.amazonaws.com/${storageKey}`;
    }
    if (adapter === 'r2') {
      // R2 custom domains (R2_PUBLIC_DOMAIN) are bound to a single bucket:
      // objects are served at https://<domain>/<key>, no bucket segment.
      const domain = storageConfig.r2.publicDomain.startsWith('http')
        ? storageConfig.r2.publicDomain
        : `https://${storageConfig.r2.publicDomain}`;
      return `${domain}/${storageKey}`;
    }
    if (adapter === 'gcs') {
      return `gs://${storageConfig.gcs.bucket}/${storageKey}`;
    }
    if (adapter === 'azure') {
      return `https://${storageConfig.azure.connectionString.match(/AccountName=([^;]+)/)?.[1]}.blob.core.windows.net/${storageConfig.azure.container}/${storageKey}`;
    }
    return `/${storageKey}`;
  }
}

module.exports = FileService;
