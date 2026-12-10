const express = require('express');
const multer = require('multer');
const {
  uploadFiles,
  getFiles,
  getFileById,
  downloadFile,
  serveLocalSignedDownload,
  renameFile,
  updateFileMetadata,
  replaceFileContent,
  deleteFile,
  getFileTransactions,
  bulkDelete,
  bulkUpdateMetadata,
  bulkGetSignedUrls,
  requestPresignedUpload,
  confirmPresignedUpload,
  initiateMultipartUpload,
  getMultipartPartUrls,
  completeMultipartUpload,
  abortMultipartUpload,
} = require('../controllers/fileController');
const validateFile = require('../controllers/validateFile');
const {
  validateUpload,
  validateUpdate,
  validateQuery,
  validateRename,
  validateBulkDelete,
  validateBulkMetadata,
  validateBulkSignedUrls,
  validatePresignedUpload,
  validateInitiateMultipart,
  validateGetPartUrls,
  validateCompleteMultipart,
} = require('../controllers/validation');
const { uploadRateLimiter } = require('../middleware/rateLimit');
const { allowPublic, requireAuth, requireAdmin } = require('../middleware/rbac');
const { storage } = require('../config');

const router = express.Router();

const multerStorage = multer.memoryStorage();
const upload = multer({
  storage: multerStorage,
  limits: { fileSize: storage.maxFileSize },
  fileFilter: (req, file, cb) => {
    const parts = file.originalname.split('.');
    const ext = parts.length > 1 ? '.' + parts[parts.length - 1].toLowerCase() : '';

    if (!storage.allowedMimeTypes.includes(file.mimetype)) {
      cb(new Error(`File type ${file.mimetype} not allowed`), false);
    } else if (ext && !storage.allowedFileExtensions.includes(ext)) {
      cb(new Error(`File extension ${ext} not allowed`), false);
    } else {
      cb(null, true);
    }
  },
});

// ═══════════════════════════════════════════════════════════════════════════
// SIGNED URL DOWNLOAD (no gateway/tenant auth - the signature + expiry in the
// query string is the access grant; see LocalAdapter.getSignedUrl). Exempted
// from verifyGatewaySignature in app.js for the same reason a cloud-adapter
// presigned URL never reaches this app's middleware at all.
// ═══════════════════════════════════════════════════════════════════════════

router.get('/local-download', serveLocalSignedDownload);

// ═══════════════════════════════════════════════════════════════════════════
// PUBLIC ENDPOINTS (no user/admin role required -- allowPublic still lets
// anonymous callers through, unchanged). The request must still originate
// from the gateway: app.js's verifyGatewaySignature check applies to all of
// /api/files again, so an anonymous caller is only "public" relative to the
// gateway's own auth, not to this service directly.
// ═══════════════════════════════════════════════════════════════════════════

// Upload files - Public
router.post(
  '/upload',
  uploadRateLimiter,
  upload.array('files', 10),
  validateFile,
  validateUpload,
  allowPublic,
  uploadFiles
);

// List files - Authenticated (admins see tenant files; users scoped to own + public)
router.get(
  '/',
  validateQuery,
  requireAuth,
  getFiles
);

// Get file metadata - Public for public files, owner/admin for private
router.get(
  '/:id',
  allowPublic,
  getFileById
);

// Download file - Public for public files, owner/admin for private
router.get(
  '/:id/download',
  allowPublic,
  downloadFile
);

// Metadata/content mutation endpoints - Authenticated (ownership checked in service)

// Update file metadata - Authenticated
router.patch(
  '/:id',
  validateUpdate,
  requireAuth,
  updateFileMetadata
);

// Rename file - Authenticated
router.patch(
  '/:id/rename',
  validateRename,
  requireAuth,
  renameFile
);

// Replace file content - Authenticated
router.put(
  '/:id/replace',
  uploadRateLimiter,
  upload.single('file'),
  validateFile,
  requireAuth,
  replaceFileContent
);

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN ENDPOINTS (Requires admin role)
// Requests must include gateway-signed user headers
// ═══════════════════════════════════════════════════════════════════════════

// Soft delete - any authenticated user may delete their OWN file; admins may
// delete any file. Ownership + tenant scoping is enforced by
// FileService.getFileById()'s query (uploader/tenantId match, isAdmin
// bypasses) — requireAuth here only rejects anonymous callers outright
// instead of letting them fall through to a 404.
router.delete(
  '/:id',
  requireAuth,
  deleteFile
);

// Permanent delete - ADMIN ONLY. Irreversible (removes the DB record AND
// the underlying cloud/disk object, no recovery), so this stays admin-gated
// regardless of ownership, unlike soft delete above.
router.delete(
  '/:id/permanent',
  requireAdmin,
  deleteFile
);

// Get file transaction history - ADMIN ONLY
router.get(
  '/:id/transactions',
  requireAdmin,
  getFileTransactions
);

// Bulk soft-delete - ADMIN ONLY
router.post(
  '/bulk/delete',
  validateBulkDelete,
  requireAdmin,
  bulkDelete
);

// Bulk permanent-delete - ADMIN ONLY
router.post(
  '/bulk/permanent-delete',
  validateBulkDelete,
  requireAdmin,
  bulkDelete
);

// Bulk metadata update - ADMIN ONLY
router.patch(
  '/bulk/metadata',
  validateBulkMetadata,
  requireAdmin,
  bulkUpdateMetadata
);

// Bulk signed URL generation - ADMIN ONLY
router.post(
  '/bulk/signed-urls',
  validateBulkSignedUrls,
  requireAdmin,
  bulkGetSignedUrls
);

// ═══════════════════════════════════════════════════════════════════════════
// PRESIGNED UPLOAD — client uploads directly to cloud storage
// Supported adapters: S3, R2 (multipart + single), GCS, Azure (single only)
// ═══════════════════════════════════════════════════════════════════════════

// Step 1: Request a presigned PUT URL (single upload, any size the adapter supports)
router.post(
  '/upload/presign',
  uploadRateLimiter,
  validatePresignedUpload,
  allowPublic,
  requestPresignedUpload
);

// Step 2: Confirm the upload completed (client calls after successful PUT)
router.post(
  '/upload/presign/:id/confirm',
  allowPublic,
  confirmPresignedUpload
);

// ─── Multipart upload (S3 / R2 — recommended for files > 100 MB) ──────────

// Step 1: Initiate multipart upload — returns fileId + uploadId
router.post(
  '/upload/multipart/initiate',
  uploadRateLimiter,
  validateInitiateMultipart,
  allowPublic,
  initiateMultipartUpload
);

// Step 2: Get presigned URLs for each part (5 MB minimum per part except last)
router.post(
  '/upload/multipart/:id/parts',
  validateGetPartUrls,
  allowPublic,
  getMultipartPartUrls
);

// Step 3: Complete — assemble all parts on the storage side
router.post(
  '/upload/multipart/:id/complete',
  validateCompleteMultipart,
  allowPublic,
  completeMultipartUpload
);

// Abort — cleans up the multipart session and removes the pending record
router.delete(
  '/upload/multipart/:id/abort',
  allowPublic,
  abortMultipartUpload
);

module.exports = router;
