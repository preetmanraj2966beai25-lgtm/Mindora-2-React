const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
} = require("@aws-sdk/client-s3");

// =====================================
// BACKBLAZE CONFIGURATION
// =====================================

const bucketName = process.env.B2_BUCKET_NAME;

if (
  !process.env.B2_KEY_ID ||
  !process.env.B2_APPLICATION_KEY ||
  !bucketName ||
  !process.env.B2_ENDPOINT ||
  !process.env.B2_REGION
) {
  throw new Error(
    "Backblaze B2 environment variables are missing."
  );
}

const s3Client = new S3Client({
  endpoint: process.env.B2_ENDPOINT,
  region: process.env.B2_REGION,

  credentials: {
    accessKeyId: process.env.B2_KEY_ID,
    secretAccessKey: process.env.B2_APPLICATION_KEY,
  },

  forcePathStyle: true,
});

// =====================================
// TEST BUCKET CONNECTION
// =====================================

const testStorageConnection = async () => {
  await s3Client.send(
    new HeadBucketCommand({
      Bucket: bucketName,
    })
  );

  console.log("Backblaze B2 connected successfully!");
  console.log("Bucket:", bucketName);
};

// =====================================
// STORAGE HELPERS
// =====================================

const isStorageNotFoundError = (error) =>
  Boolean(
    error &&
      (error.name === "NoSuchKey" ||
        error.name === "NotFound" ||
        error.Code === "NoSuchKey" ||
        error.$metadata?.httpStatusCode === 404)
  );

const objectExists = async (key) => {
  if (!key) return false;

  try {
    await s3Client.send(
      new HeadObjectCommand({
        Bucket: bucketName,
        Key: key,
      })
    );

    return true;
  } catch (error) {
    if (isStorageNotFoundError(error)) {
      return false;
    }

    throw error;
  }
};

// =====================================
// UPLOAD FILE
// =====================================

const uploadBuffer = async (
  key,
  buffer,
  contentType
) => {
  if (!key) {
    throw new Error("Storage object key is required.");
  }

  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Key: key,
      Body: buffer,
      ContentType: contentType || "application/octet-stream",
    })
  );

  return key;
};

// =====================================
// DOWNLOAD FILE
// =====================================

const getObjectBuffer = async (key) => {
  if (!key) {
    throw new Error("Storage object key is required.");
  }

  const response = await s3Client.send(
    new GetObjectCommand({
      Bucket: bucketName,
      Key: key,
    })
  );

  const bytes = await response.Body.transformToByteArray();

  return Buffer.from(bytes);
};

// =====================================
// DELETE FILE
// =====================================

const deleteObject = async (key) => {
  if (!key) return;

  await s3Client.send(
    new DeleteObjectCommand({
      Bucket: bucketName,
      Key: key,
    })
  );
};

module.exports = {
  s3Client,
  bucketName,
  testStorageConnection,
  uploadBuffer,
  getObjectBuffer,
  deleteObject,
  objectExists,
  isStorageNotFoundError,
};