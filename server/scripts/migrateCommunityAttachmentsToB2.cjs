const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const fs = require("fs");
const crypto = require("crypto");
const mongoose = require("mongoose");

const Community = require("../models/Community.cjs");
const {
  testStorageConnection,
  uploadBuffer,
  getObjectBuffer,
  objectExists,
} = require("../utils/fileStorage.cjs");
const { testMySQLConnection } = require("../config/mysql.cjs");
const { syncCommunityToMySQL } = require("../utils/communitySync.cjs");

const communityPostsDirectory = path.resolve(
  __dirname,
  "../uploads/community-posts"
);

const getHash = (buffer) =>
  crypto.createHash("sha256").update(buffer).digest("hex");

async function migrateCommunityAttachments() {
  let mysqlConnected = false;

  try {
    console.log("\n=================================");
    console.log("MINDORA COMMUNITY ATTACHMENT MIGRATION");
    console.log("=================================\n");

    await mongoose.connect(process.env.MONGO_URI);
    console.log("MongoDB connected.");

    await testStorageConnection();

    if (process.env.MYSQL_HOST) {
      try {
        await testMySQLConnection();
        mysqlConnected = true;
      } catch (mysqlError) {
        console.warn(
          "MySQL unavailable during migration (MongoDB will still update):",
          mysqlError.message
        );
      }
    }

    const communities = await Community.find({
      "posts.attachment": { $ne: null },
    });

    let totalAttachments = 0;
    let successful = 0;
    let skipped = 0;
    let missing = 0;
    let failed = 0;

    for (const community of communities) {
      let communityDirty = false;

      for (const post of community.posts || []) {
        if (!post.attachment?.filename) {
          continue;
        }

        totalAttachments++;

        try {
          const rawFilename = post.attachment.filename;
          const bareName = path.basename(rawFilename);
          const storageKey = `community-posts/${bareName}`;

          if (rawFilename === storageKey) {
            console.log(`SKIPPED: ${bareName} (already migrated)`);
            skipped++;
            continue;
          }

          const alreadyInB2 = await objectExists(storageKey);

          if (alreadyInB2) {
            post.attachment.filename = storageKey;
            communityDirty = true;

            console.log(
              `LINKED: ${bareName} (already existed in B2; MongoDB updated)`
            );
            skipped++;
            continue;
          }

          const localPath = path.join(communityPostsDirectory, bareName);

          if (!fs.existsSync(localPath)) {
            console.warn(
              `MISSING LOCAL FILE: ${bareName} (community ${community._id}, post ${post._id}) — record preserved`
            );
            missing++;
            continue;
          }

          const originalBuffer = await fs.promises.readFile(localPath);
          const originalHash = getHash(originalBuffer);

          await uploadBuffer(
            storageKey,
            originalBuffer,
            post.attachment.mimeType || "application/octet-stream"
          );

          const downloadedBuffer = await getObjectBuffer(storageKey);
          const downloadedHash = getHash(downloadedBuffer);

          if (originalHash !== downloadedHash) {
            throw new Error(
              "B2 verification failed: file contents differ."
            );
          }

          post.attachment.filename = storageKey;
          communityDirty = true;

          console.log(`SUCCESS: ${bareName}`);
          successful++;
        } catch (error) {
          console.error(
            `FAILED: ${post.attachment?.filename || post._id}`,
            error.message
          );
          failed++;
        }
      }

      if (communityDirty) {
        await community.save();

        if (mysqlConnected) {
          await syncCommunityToMySQL(community);
        }
      }
    }

    console.log("\n=================================");
    console.log("COMMUNITY ATTACHMENT MIGRATION SUMMARY");
    console.log("=================================");
    console.log("Total attachments:", totalAttachments);
    console.log("Successful:", successful);
    console.log("Skipped:", skipped);
    console.log("Missing local files:", missing);
    console.log("Failed:", failed);
    console.log("=================================\n");
  } catch (error) {
    console.error("\nMigration error:", error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log("MongoDB disconnected.");
  }
}

migrateCommunityAttachments();
