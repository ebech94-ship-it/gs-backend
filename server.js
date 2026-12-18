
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

// Receive images in memory; do not save ID documents to disk.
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
    ];

    if (!allowed.includes(file.mimetype)) {
      return callback(
        new Error('Only JPG, PNG and WEBP images are allowed.')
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

// Upload one image as a private/authenticated Cloudinary asset
function uploadToCloudinary(file, userId, side) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: `godspeed-mobility/identity-verifications/${userId}`,
        public_id: `${side}_${Date.now()}`,
        resource_type: 'image',
        type: 'authenticated',
      },
      (error, result) => {
        if (error) return reject(error);

        resolve({
          publicId: result.public_id,
          assetId: result.asset_id,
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
        uploadedAssets.push(result.frontImage.publicId);
      }

      if (files.backImage?.[0]) {
        result.backImage = await uploadToCloudinary(
          files.backImage[0],
          req.user.uid,
          'back'
        );
        uploadedAssets.push(result.backImage.publicId);
      }

      if (files.documentImage?.[0]) {
        result.documentImage = await uploadToCloudinary(
          files.documentImage[0],
          req.user.uid,
          'document'
        );
        uploadedAssets.push(result.documentImage.publicId);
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
        uploadedAssets.map((publicId) =>
          cloudinary.uploader.destroy(publicId, {
            resource_type: 'image',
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

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`GSM Backend running on port ${PORT}`);
});