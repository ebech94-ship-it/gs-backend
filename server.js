
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const admin = require('firebase-admin');

const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Firebase Admin configuration
const path = require('path');

let serviceAccount;

if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  serviceAccount = JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT
  );
} else if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
  serviceAccount = require(
    path.resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH)
  );
} else {
  throw new Error('Firebase service account configuration is missing.');
}

if (serviceAccount.private_key) {
  serviceAccount.private_key =
    serviceAccount.private_key.replace(/\\n/g, '\n');
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// Cloudinary configuration
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});


// Receive identity documents in memory.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 8 * 1024 * 1024,
    files: 3,
  },
  fileFilter: (req, file, callback) => {
    const allowed = [
      'image/jpeg',
      'image/png',
      'image/webp',
      'application/pdf',
    ];

    if (!allowed.includes(file.mimetype)) {
      return callback(
        new Error('Only JPG, PNG, WEBP and PDF files are allowed.')
      );
    }

    callback(null, true);
  },
});

// Verify Firebase login token and passenger account
async function verifyPassenger(req, res, next) {
  try {
    const authorization = req.headers.authorization || '';

    if (!authorization.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Authentication token is missing.',
      });
    }

    const token = authorization.substring(7);
    const decoded = await admin.auth().verifyIdToken(token);

    const profile = await db
      .collection('users')
      .doc(decoded.uid)
      .get();

    if (!profile.exists || profile.data().role !== 'passenger') {
      return res.status(403).json({
        success: false,
        message: 'Passenger account required.',
      });
    }

    req.user = decoded;
    next();
  } catch (error) {
    console.error('Authentication error:', error.message);

    return res.status(401).json({
      success: false,
      message: 'Authentication failed.',
    });
  }
}

// Verify GodSpeed administrator
async function verifyAdmin(req, res, next) {
  try {
    const authorization = req.headers.authorization || '';

    if (!authorization.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Authentication token is missing.',
      });
    }

    const token = authorization.substring(7);
    const decoded = await admin.auth().verifyIdToken(token);

    const profile = await db
      .collection('users')
      .doc(decoded.uid)
      .get();

    if (!profile.exists) {
      return res.status(403).json({
        success: false,
        message: 'Admin profile not found.',
      });
    }

    const data = profile.data();

    if (
      data.role !== 'godspeed_admin' ||
      data.accountStatus === 'disabled'
    ) {
      return res.status(403).json({
        success: false,
        message: 'GodSpeed Admin access required.',
      });
    }

    req.adminUser = decoded;
    next();
  } catch (error) {
    console.error('Admin authentication error:', error.message);

    return res.status(401).json({
      success: false,
      message: 'Admin authentication failed.',
    });
  }
}

// Upload an identity document as a private/authenticated Cloudinary asset.
function uploadToCloudinary(file, userId, side) {
  return new Promise((resolve, reject) => {
    const resourceType =
      file.mimetype === 'application/pdf' ? 'raw' : 'image';

    const extension = file.mimetype === 'application/pdf'
      ? '.pdf'
      : '';

    const stream = cloudinary.uploader.upload_stream(
      {
        folder: `godspeed-mobility/identity-verifications/${userId}`,
        public_id: `${side}_${Date.now()}${extension}`,
        resource_type: resourceType,
        type: 'authenticated',
      },
      (error, result) => {
        if (error) return reject(error);

        resolve({
          publicId: result.public_id,
          assetId: result.asset_id,
          resourceType: result.resource_type,
          format: result.format,
          mimeType: file.mimetype,
        });
      }
    );

    stream.end(file.buffer);
  });
}


// Health checks
app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'GodSpeed Mobility Backend is running.',
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    service: 'GSM Backend',
    status: 'healthy',
  });
});

// Identity document upload
app.post(
  '/api/identity/upload',
  verifyPassenger,
  upload.fields([
    { name: 'frontImage', maxCount: 1 },
    { name: 'backImage', maxCount: 1 },
    { name: 'documentImage', maxCount: 1 },
  ]),
  async (req, res) => {
    const uploadedAssets = [];

    try {
      const { documentType } = req.body;
      const files = req.files || {};

      const requiresFrontBack = [
        'National ID',
        'Driving Licence',
      ].includes(documentType);

      if (!documentType) {
        return res.status(400).json({
          success: false,
          message: 'Document type is required.',
        });
      }

      if (requiresFrontBack) {
        if (!files.frontImage?.[0] || !files.backImage?.[0]) {
          return res.status(400).json({
            success: false,
            message: 'Front and back images are required.',
          });
        }
      } else if (!files.documentImage?.[0]) {
        return res.status(400).json({
          success: false,
          message: 'Document image is required.',
        });
      }

      const result = {};

      if (files.frontImage?.[0]) {
        result.frontImage = await uploadToCloudinary(
          files.frontImage[0],
          req.user.uid,
          'front'
        );
       uploadedAssets.push({
  publicId: result.frontImage.publicId,
  resourceType: result.frontImage.resourceType,
});
      }

      if (files.backImage?.[0]) {
        result.backImage = await uploadToCloudinary(
          files.backImage[0],
          req.user.uid,
          'back'
        );
    uploadedAssets.push({
  publicId: result.frontImage.publicId,
  resourceType: result.frontImage.resourceType,
});
      }

      if (files.documentImage?.[0]) {
        result.documentImage = await uploadToCloudinary(
          files.documentImage[0],
          req.user.uid,
          'document'
        );
      uploadedAssets.push({
  publicId: result.frontImage.publicId,
  resourceType: result.frontImage.resourceType,
});
      }

      return res.json({
        success: true,
        message: 'Identity images uploaded successfully.',
        images: result,
      });
    } catch (error) {
      console.error('Identity upload error:', error);

      // Remove any assets uploaded before a failure.
      
await Promise.all(
  uploadedAssets.map((asset) =>
    cloudinary.uploader.destroy(asset.publicId, {
      resource_type: asset.resourceType,
      type: 'authenticated',
    }).catch(() => null)
  )
);


      return res.status(500).json({
        success: false,
        message: 'Could not upload identity images.',
      });
    }
  }
);


// Get secure identity document URLs for an administrator

app.get(
  '/api/admin/identity/:uid/images',
  verifyAdmin,
  async (req, res) => {
    try {
      const { uid } = req.params;

      const snapshot = await db
        .collection('identityVerifications')
        .doc(uid)
        .get();

      if (!snapshot.exists) {
        return res.status(404).json({
          success: false,
          message: 'Verification record not found.',
        });
      }

      const images = snapshot.data().images || {};
      const secureImages = {};

      for (const [key, image] of Object.entries(images)) {
        if (!image?.publicId) continue;

        const resourceType = image.resourceType || 'image';

        const asset = await cloudinary.api.resource(
          image.publicId,
          {
            resource_type: resourceType,
            type: 'authenticated',
          }
        );

        const url = cloudinary.utils.private_download_url(
          image.publicId,
          asset.format,
          {
            resource_type: resourceType,
            type: 'authenticated',
            expires_at: Math.floor(Date.now() / 1000) + 300,
          }
        );

        secureImages[key] = {
          url,
          resourceType,
          format: asset.format,
          mimeType: image.mimeType || (
            resourceType === 'raw'
              ? 'application/pdf'
              : `image/${asset.format}`
          ),
        };
      }

      return res.json({
        success: true,
        images: secureImages,
      });

    } catch (error) {
      console.error('Admin document access error:', error);

      return res.status(500).json({
        success: false,
        message: 'Could not access identity documents.',
      });
    }
  }
);


// Approve or reject a passenger's identity verification
app.post(
  '/api/admin/identity/:uid/review',
  verifyAdmin,
  async (req, res) => {
    try {
      const { uid } = req.params;
      const { decision, reason } = req.body;

      if (!['verified', 'rejected'].includes(decision)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid review decision.',
        });
      }

      if (
        decision === 'rejected' &&
        (!reason || !reason.trim())
      ) {
        return res.status(400).json({
          success: false,
          message: 'A rejection reason is required.',
        });
      }

      const verificationRef = db
        .collection('identityVerifications')
        .doc(uid);

      const userRef = db
        .collection('users')
        .doc(uid);

      await db.runTransaction(async (transaction) => {
        const verification = await transaction.get(verificationRef);
        const user = await transaction.get(userRef);

        if (!verification.exists || !user.exists) {
          throw new Error('Passenger or verification record not found.');
        }

        if (user.data().role !== 'passenger') {
          throw new Error('This account is not a passenger.');
        }

        if (verification.data().status !== 'pending') {
          throw new Error('This verification is no longer pending.');
        }

        const update = {
          status: decision,
          reviewedBy: req.adminUser.uid,
          reviewedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        };

        if (decision === 'rejected') {
          update.rejectionReason = reason.trim();
        } else {
          update.rejectionReason =
            admin.firestore.FieldValue.delete();
        }

        transaction.update(verificationRef, update);

        transaction.update(userRef, {
  verificationStatus: decision,
  identityVerified: decision === 'verified',
  verificationUpdatedAt:
    admin.firestore.FieldValue.serverTimestamp(),
});
      });

      return res.json({
        success: true,
        message:
          decision === 'verified'
            ? 'Passenger successfully verified.'
            : 'Passenger verification rejected.',
      });
    } catch (error) {
      console.error('Identity review error:', error);

      return res.status(400).json({
        success: false,
        message: error.message || 'Could not review verification.',
      });
    }
  }
);

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`GSM Backend running on port ${PORT}`);
});