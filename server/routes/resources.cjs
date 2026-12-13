const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const libre = require("libreoffice-convert");

const Resource = require("../models/Resource.cjs");
const User = require("../models/User.cjs");
const authMiddleware = require("../middleware/authMiddleware.cjs");

const {
  uploadBuffer,
  getObjectBuffer,
  deleteObject,
  isStorageNotFoundError,
} = require("../utils/fileStorage.cjs");

const {
  syncResourceToMySQL,
  deleteResourceFromMySQL,
} = require("../utils/resourceSync.cjs");

const { syncUserToMySQL } = require("../utils/userSync.cjs");
const { executeWithSyncQueue } = require("../utils/syncQueue.cjs");

const router = express.Router();

router.use(authMiddleware);

// =====================================
// FILE TYPES AND STORAGE
// =====================================

const MAX_FILE_SIZE = 10 * 1024 * 1024;

const RESOURCE_PREFIX = "resources";
const PREVIEW_PREFIX = "resource-previews";

const officeExtensions = [".doc", ".docx", ".ppt", ".pptx"];
const imageExtensions = [".jpg", ".jpeg", ".png", ".webp"];

const allowedTypes = {
  "application/pdf": [".pdf"],
  "application/msword": [".doc"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
  "application/vnd.ms-powerpoint": [".ppt"],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": [".pptx"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/webp": [".webp"],
};

const convertToPdf = promisify(libre.convert);

// =====================================
// MULTER CONFIGURATION
// =====================================

const upload = multer({
  storage: multer.memoryStorage(),

  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1,
  },

  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();

    const validExtensions = allowedTypes[file.mimetype];

    if (!validExtensions || !validExtensions.includes(extension)) {
      return cb(
        new Error(
          "Unsupported file type. Please upload PDF, DOC, DOCX, PPT, PPTX or an image."
        )
      );
    }

    cb(null, true);
  },
});

// =====================================
// STORAGE HELPERS
// =====================================

const getResourceKey = (fileName) =>
  `${RESOURCE_PREFIX}/${fileName}`;

const getPreviewKey = (resourceId) =>
  `${PREVIEW_PREFIX}/${resourceId}.pdf`;

const isValidPdf = (buffer) =>
  Buffer.isBuffer(buffer) &&
  buffer.length >= 5 &&
  buffer.subarray(0, 5).toString() === "%PDF-";

const safeDownloadName = (name) =>
  String(name || "download")
    .replace(/[\r\n"]/g, "_")
    .replace(/[\\/]/g, "_");

const setFileHeaders = (
  res,
  contentType,
  fileName,
  disposition = "inline"
) => {
  const safeName = safeDownloadName(fileName);

  res.setHeader(
    "Content-Type",
    contentType || "application/octet-stream"
  );

  res.setHeader(
    "Content-Disposition",
    `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
  );

  res.setHeader("X-Content-Type-Options", "nosniff");
};

// =====================================
// XP LEVEL SYSTEM
// =====================================

const getLevel = (xp) => {
  if (xp >= 2000) return 6;
  if (xp >= 1000) return 5;
  if (xp >= 600) return 4;
  if (xp >= 300) return 3;
  if (xp >= 100) return 2;

  return 1;
};

// =====================================
// AWARD XP
// =====================================

const awardXP = async (userId, entries, resourceId) => {
  const totalPoints = entries.reduce(
    (total, entry) => total + entry.points,
    0
  );

  await User.findByIdAndUpdate(userId, {
    $inc: {
      totalXP: totalPoints,
    },

    $push: {
      xpHistory: {
        $each: entries.map((entry) => ({
          action: entry.action,
          points: entry.points,
          description: entry.description,
          referenceId: String(resourceId),
          date: new Date(),
        })),
      },
    },
  });

  const user = await User.findById(userId);

  if (user) {
    user.level = getLevel(user.totalXP);

    await user.save();

    await executeWithSyncQueue({
      label: `syncUserToMySQL (awardXP ${user._id})`,

      fn: () => syncUserToMySQL(user),

      queueJob: {
        type: "user:upsert",
        entityId: user._id.toString(),
      },
    });
  }
};

// =====================================
// REVERSE RESOURCE XP
// =====================================

const reverseResourceXP = async (userId, resourceId) => {
  const user = await User.findById(userId);

  if (!user) return 0;

  const resourceReference = String(resourceId);

  const relatedEntries = user.xpHistory.filter(
    (entry) => entry.referenceId === resourceReference
  );

  const pointsToRemove = relatedEntries.reduce(
    (total, entry) => total + entry.points,
    0
  );

  if (pointsToRemove === 0) return 0;

  user.totalXP = Math.max(
    0,
    user.totalXP - pointsToRemove
  );

  user.xpHistory = user.xpHistory.filter(
    (entry) => entry.referenceId !== resourceReference
  );

  user.level = getLevel(user.totalXP);

  await user.save();

  await executeWithSyncQueue({
    label: `syncUserToMySQL (reverseXP ${user._id})`,

    fn: () => syncUserToMySQL(user),

    queueJob: {
      type: "user:upsert",
      entityId: user._id.toString(),
    },
  });

  return pointsToRemove;
};

// =====================================
// SAFE RESOURCE RESPONSE
// =====================================

const safeResource = (resource) => {
  const data = resource.toObject
    ? resource.toObject()
    : { ...resource };

  delete data.filePath;
  delete data.recentlyViewedBy;

  return data;
};

// =====================================
// MYSQL RESOURCE SYNCHRONIZATION
// =====================================

const syncResourceSafely = async (resource, operation) => {
  const { synced } = await executeWithSyncQueue({
    label: `syncResourceToMySQL (${operation} ${resource._id})`,

    fn: () => syncResourceToMySQL(resource),

    queueJob: {
      type: "resource:upsert",

      entityId: resource._id.toString(),

      payload: {
        userId: resource.uploader?._id
          ? resource.uploader._id.toString()
          : resource.uploader?.toString(),
      },
    },
  });

  return synced;
};

// =====================================
// OFFICE DOCUMENT PREVIEW
// =====================================

const getOfficePreviewBuffer = async (resource) => {
  const previewKey = getPreviewKey(resource._id);

  // Check whether a converted preview already exists in B2.
  try {
    const savedPreview = await getObjectBuffer(previewKey);

    if (isValidPdf(savedPreview)) {
      return savedPreview;
    }

    console.warn(
      `Stored preview is invalid; regenerating ${previewKey}`
    );

    await deleteObject(previewKey).catch(() => {});
  } catch (error) {
    if (isStorageNotFoundError(error)) {
      console.log(
        `No saved preview found for resource ${resource._id}; generating it.`
      );
    } else {
      console.warn(
        `Unable to read saved preview for resource ${resource._id}:`,
        error.message
      );
    }
  }

  // Retrieve original Office document from B2.
  const originalBuffer = await getObjectBuffer(resource.filePath);

  // Convert Office document into PDF.
  const pdfBuffer = await convertToPdf(
    originalBuffer,
    ".pdf",
    undefined
  );

  if (!isValidPdf(pdfBuffer)) {
    throw new Error("The converted file is not a valid PDF.");
  }

  // Save converted preview permanently in B2.
  await uploadBuffer(
    previewKey,
    pdfBuffer,
    "application/pdf"
  );

  return pdfBuffer;
};

// =====================================
// GET ALL RESOURCES
// GET RECENTLY VIEWED RESOURCES
// =====================================

router.get("/", async (req, res) => {
  try {
    if (req.query.recentlyViewed === "true") {
      const userId = String(req.userId);

      const resources = await Resource.find({
        "recentlyViewedBy.user": req.userId,
      })
        .populate("uploader", "username profilePicture")
        .lean();

      const recentlyViewedResources = resources
        .map((resource) => {
          const userVisit = (
            resource.recentlyViewedBy || []
          ).find(
            (visit) => String(visit.user) === userId
          );

          if (!userVisit) return null;

          delete resource.filePath;
          delete resource.recentlyViewedBy;

          return {
            ...resource,
            lastViewedAt: userVisit.viewedAt,
          };
        })
        .filter(Boolean)
        .sort(
          (a, b) =>
            new Date(b.lastViewedAt) -
            new Date(a.lastViewedAt)
        );

      return res.json(recentlyViewedResources);
    }

    const resources = await Resource.find()
      .populate("uploader", "username profilePicture")
      .sort({ createdAt: -1 })
      .lean();

    const safeResources = resources.map((resource) => {
      delete resource.filePath;
      delete resource.recentlyViewedBy;

      return resource;
    });

    return res.json(safeResources);
  } catch (error) {
    console.error(
      "Fetch resources error:",
      error.message
    );

    return res.status(500).json({
      message: "Unable to fetch resources.",
    });
  }
});

// =====================================
// UPLOAD RESOURCE
// =====================================

router.post("/", (req, res) => {
  upload.single("file")(req, res, async (error) => {
    if (error) {
      if (
        error instanceof multer.MulterError &&
        error.code === "LIMIT_FILE_SIZE"
      ) {
        return res.status(400).json({
          message: "File size cannot exceed 10 MB.",
        });
      }

      return res.status(400).json({
        message: error.message,
      });
    }

    if (!req.file) {
      return res.status(400).json({
        message: "Please select a file to upload.",
      });
    }

    let uploadedStorageKey = null;
    let resourceCreated = false;

    try {
      const {
        title,
        description,
        subject,
        category,
      } = req.body;

      const allowedCategories = [
        "Notes",
        "Assignments",
        "Presentations",
        "Question Papers",
        "Books",
        "Other",
      ];

      if (
        typeof title !== "string" ||
        !title.trim() ||
        title.trim().length > 100 ||
        typeof subject !== "string" ||
        !subject.trim() ||
        (description !== undefined &&
          typeof description !== "string") ||
        typeof category !== "string" ||
        !allowedCategories.includes(category)
      ) {
        return res.status(400).json({
          message: "Please provide valid resource details.",
        });
      }

      if (
        description &&
        description.trim().length > 500
      ) {
        return res.status(400).json({
          message: "Description cannot exceed 500 characters.",
        });
      }

      const extension = path
        .extname(req.file.originalname)
        .toLowerCase();

      const storedFileName =
        `${crypto.randomUUID()}${extension}`;

      uploadedStorageKey = getResourceKey(storedFileName);

      // Upload original file to Backblaze B2.
      await uploadBuffer(
        uploadedStorageKey,
        req.file.buffer,
        req.file.mimetype
      );

      // Create MongoDB resource record.
      const resource = await Resource.create({
        title: title.trim(),

        description: description?.trim() || "",

        subject: subject.trim(),

        category,

        fileName: storedFileName,

        originalFileName: path.basename(
          req.file.originalname
        ),

        fileType: req.file.mimetype,

        fileSize: req.file.size,

        // Store B2 object key in the existing filePath field.
        filePath: uploadedStorageKey,

        uploader: req.userId,
      });

      resourceCreated = true;

      // Synchronize resource with MySQL.
      const syncSuccess = await syncResourceSafely(
        resource,
        "upload"
      );

      const syncStatus = syncSuccess
        ? "synced"
        : "pending";

      // Calculate XP rewards.
      const rewards = [
        {
          action: "RESOURCE_UPLOAD",
          points: 20,
          description: `Uploaded ${resource.title}`,
        },
      ];

      if (resource.description.length >= 100) {
        rewards.push({
          action: "DETAILED_DESCRIPTION",
          points: 5,
          description: `Added a detailed description to ${resource.title}`,
        });
      }

      await awardXP(
        req.userId,
        rewards,
        resource._id
      );

      return res.status(201).json({
        message: "Resource uploaded successfully!",

        resource: safeResource(resource),

        xpEarned: rewards.reduce(
          (total, reward) => total + reward.points,
          0
        ),

        syncStatus,
      });
    } catch (error) {
      // Clean up B2 object if MongoDB record was not created.
      if (!resourceCreated && uploadedStorageKey) {
        await deleteObject(uploadedStorageKey).catch(
          (cleanupError) => {
            console.error(
              "B2 upload cleanup failed:",
              cleanupError.message
            );
          }
        );
      }

      console.error(
        "Upload resource error:",
        error.message
      );

      return res.status(500).json({
        message: "Unable to upload resource.",
      });
    }
  });
});

// =====================================
// PREVIEW RESOURCE
// =====================================

router.get("/:id/preview", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        message: "Invalid resource ID.",
      });
    }

    const resource = await Resource.findById(
      req.params.id
    );

    if (!resource) {
      return res.status(404).json({
        message: "Resource not found.",
      });
    }

    if (!resource.filePath) {
      return res.status(404).json({
        message: "Resource file is missing from storage.",
      });
    }

    const extension = path
      .extname(resource.originalFileName)
      .toLowerCase();

    const isPdf = extension === ".pdf";

    const isImage = imageExtensions.includes(extension);

    const isOfficeDocument =
      officeExtensions.includes(extension);

    if (!isPdf && !isImage && !isOfficeDocument) {
      return res.status(415).json({
        message: "Preview is not supported for this file type.",
      });
    }

    let previewBuffer;
    let previewContentType;
    let previewFileName;

    if (isOfficeDocument) {
      // Convert Office document to PDF and store preview in B2.
      previewBuffer = await getOfficePreviewBuffer(resource);

      previewContentType = "application/pdf";

      previewFileName =
        `${path.parse(resource.originalFileName).name}.pdf`;
    } else {
      // Retrieve PDF or image directly from B2.
      previewBuffer = await getObjectBuffer(
        resource.filePath
      );

      previewContentType = isPdf
        ? "application/pdf"
        : resource.fileType;

      previewFileName = path.basename(
        resource.originalFileName
      );
    }

    // Update recently viewed information.
    const viewedAt = new Date();

    if (!Array.isArray(resource.recentlyViewedBy)) {
      resource.recentlyViewedBy = [];
    }

    const existingVisit = resource.recentlyViewedBy.find(
      (visit) =>
        String(visit.user) === String(req.userId)
    );

    if (existingVisit) {
      existingVisit.viewedAt = viewedAt;
    } else {
      resource.recentlyViewedBy.push({
        user: req.userId,
        viewedAt,
      });
    }

    await resource.save();

    await syncResourceSafely(resource, "preview");

    setFileHeaders(
      res,
      previewContentType,
      previewFileName,
      "inline"
    );

    res.setHeader(
      "Cache-Control",
      "private, max-age=3600"
    );

    return res.status(200).send(previewBuffer);
  } catch (error) {
    if (isStorageNotFoundError(error)) {
      return res.status(404).json({
        message: "Resource file is missing from storage.",
      });
    }

    console.error(
      "Preview resource error:",
      error.message
    );

    return res.status(500).json({
      message:
        "Unable to preview resource. Please try again or download the original file.",
    });
  }
});

// =====================================
// DOWNLOAD RESOURCE
// =====================================

router.get("/:id/download", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        message: "Invalid resource ID.",
      });
    }

    const resource = await Resource.findById(
      req.params.id
    );

    if (!resource) {
      return res.status(404).json({
        message: "Resource not found.",
      });
    }

    if (!resource.filePath) {
      return res.status(404).json({
        message: "Resource file is missing from storage.",
      });
    }

    // Retrieve original file from B2.
    const originalBuffer = await getObjectBuffer(
      resource.filePath
    );

    const isUploader =
      String(resource.uploader) === String(req.userId);

    let updatedResource = null;

    // Count only unique downloads by other users.
    if (!isUploader) {
      updatedResource = await Resource.findOneAndUpdate(
        {
          _id: resource._id,
          downloadedBy: { $ne: req.userId },
        },
        {
          $addToSet: {
            downloadedBy: req.userId,
          },

          $inc: {
            downloads: 1,
          },
        },
        {
          new: true,
        }
      );
    }

    let resourceToSync = updatedResource;

    // Reward uploader when resource reaches five unique downloads.
    if (
      updatedResource &&
      updatedResource.downloads >= 5 &&
      !updatedResource.rewardedForFirstFiveDownloads
    ) {
      const rewardClaimed =
        await Resource.findOneAndUpdate(
          {
            _id: resource._id,

            rewardedForFirstFiveDownloads: false,

            downloads: { $gte: 5 },
          },
          {
            $set: {
              rewardedForFirstFiveDownloads: true,
            },
          },
          {
            new: true,
          }
        );

      if (rewardClaimed) {
        resourceToSync = rewardClaimed;

        await awardXP(
          resource.uploader,
          [
            {
              action: "RESOURCE_DOWNLOAD_MILESTONE",
              points: 10,
              description: `Your resource "${resource.title}" reached five unique downloads.`,
            },
          ],
          resource._id
        );
      }
    }

    if (resourceToSync) {
      await syncResourceSafely(
        resourceToSync,
        "download"
      );
    }

    setFileHeaders(
      res,
      resource.fileType,
      resource.originalFileName,
      "attachment"
    );

    res.setHeader(
      "Content-Length",
      String(originalBuffer.length)
    );

    res.setHeader(
      "Cache-Control",
      "private, no-store"
    );

    return res.status(200).send(originalBuffer);
  } catch (error) {
    if (isStorageNotFoundError(error)) {
      return res.status(404).json({
        message: "Resource file is missing from storage.",
      });
    }

    console.error(
      "Download resource error:",
      error.message
    );

    return res.status(500).json({
      message: "Unable to download resource.",
    });
  }
});

// =====================================
// UPDATE RESOURCE METADATA
// =====================================

router.patch("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid resource ID.",
      });
    }

    const allowedCategories = [
      "Notes",
      "Assignments",
      "Presentations",
      "Question Papers",
      "Books",
      "Other",
    ];

    const updates = {};

    if (req.body.title !== undefined) {
      if (
        typeof req.body.title !== "string" ||
        !req.body.title.trim() ||
        req.body.title.trim().length > 100
      ) {
        return res.status(400).json({
          message: "Title must contain 1 to 100 characters.",
        });
      }

      updates.title = req.body.title.trim();
    }

    if (req.body.description !== undefined) {
      if (
        typeof req.body.description !== "string" ||
        req.body.description.trim().length > 500
      ) {
        return res.status(400).json({
          message: "Description cannot exceed 500 characters.",
        });
      }

      updates.description = req.body.description.trim();
    }

    if (req.body.subject !== undefined) {
      if (
        typeof req.body.subject !== "string" ||
        !req.body.subject.trim()
      ) {
        return res.status(400).json({
          message: "Subject cannot be empty.",
        });
      }

      updates.subject = req.body.subject.trim();
    }

    if (req.body.category !== undefined) {
      if (
        typeof req.body.category !== "string" ||
        !allowedCategories.includes(req.body.category)
      ) {
        return res.status(400).json({
          message: "Invalid resource category.",
        });
      }

      updates.category = req.body.category;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        message: "No valid resource updates provided.",
      });
    }

    const resource = await Resource.findOneAndUpdate(
      {
        _id: id,
        uploader: req.userId,
      },
      updates,
      {
        returnDocument: "after",
        runValidators: true,
      }
    );

    if (!resource) {
      return res.status(404).json({
        message: "Resource not found or you don't own it.",
      });
    }

    const syncSuccess = await syncResourceSafely(
      resource,
      "update"
    );

    return res.json({
      message: "Resource updated successfully.",

      resource: safeResource(resource),

      syncStatus: syncSuccess
        ? "synced"
        : "pending",
    });
  } catch (error) {
    console.error(
      "Update resource error:",
      error.message
    );

    return res.status(500).json({
      message: "Unable to update resource.",
    });
  }
});

// =====================================
// DELETE RESOURCE
// =====================================

router.delete("/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        message: "Invalid resource ID.",
      });
    }

    const resource = await Resource.findOne({
      _id: req.params.id,
      uploader: req.userId,
    });

    if (!resource) {
      return res.status(404).json({
        message: "Resource not found or you don't own it.",
      });
    }

    // Delete MongoDB resource record.
    await resource.deleteOne();

    // Delete corresponding MySQL record or queue the operation.
    const { synced } = await executeWithSyncQueue({
      label: `deleteResourceFromMySQL (${resource._id})`,

      fn: () =>
        deleteResourceFromMySQL(
          resource._id,
          req.userId
        ),

      queueJob: {
        type: "resource:delete",

        entityId: resource._id.toString(),

        payload: {
          userId: req.userId.toString(),
        },
      },
    });

    // Delete original resource from Backblaze B2 if no other record references it.
    if (resource.filePath) {
      try {
        const stillReferenced = await Resource.exists({
          _id: { $ne: resource._id },
          filePath: resource.filePath,
        });

        if (!stillReferenced) {
          await deleteObject(resource.filePath);
        }
      } catch (storageError) {
        console.error(
          "Original B2 resource deletion failed:",
          storageError.message
        );
      }
    }

    // Delete converted Office preview from Backblaze B2.
    try {
      await deleteObject(
        getPreviewKey(resource._id)
      );
    } catch (storageError) {
      console.error(
        "B2 preview deletion failed:",
        storageError.message
      );
    }

    // Reverse XP associated with this resource.
    const xpRemoved = await reverseResourceXP(
      req.userId,
      resource._id
    );

    return res.json({
      message: "Resource deleted successfully.",

      xpRemoved,

      syncStatus: synced
        ? "synced"
        : "pending",
    });
  } catch (error) {
    console.error(
      "Delete resource error:",
      error.message
    );

    return res.status(500).json({
      message: "Unable to delete resource.",
    });
  }
});

// =====================================
// EXPORT ROUTER
// =====================================

module.exports = router;