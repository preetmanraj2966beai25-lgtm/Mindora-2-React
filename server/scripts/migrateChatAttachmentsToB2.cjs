const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const fs = require("fs");
const crypto = require("crypto");
const mongoose = require("mongoose");

const Chat = require("../models/Chat.cjs");
const {
  testStorageConnection,
  uploadBuffer,
  getObjectBuffer,
  objectExists,
} = require("../utils/fileStorage.cjs");
const { testMySQLConnection } = require("../config/mysql.cjs");
const { syncMessageToMySQL } = require("../utils/chatMessageSync.cjs");

const chatFilesDirectory = path.resolve(
  __dirname,
  "../uploads/chat-files"
);

const getHash = (buffer) =>
  crypto.createHash("sha256").update(buffer).digest("hex");

async function migrateChatAttachments() {
  let mysqlConnected = false;

  try {
    console.log("\n=================================");
    console.log("MINDORA CHAT ATTACHMENT MIGRATION");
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

    const chats = await Chat.find({
      "messages.attachment.storedName": { $exists: true, $ne: "" },
    });

    let totalAttachments = 0;
    let successful = 0;
    let skipped = 0;
    let missing = 0;
    let failed = 0;

    for (const chat of chats) {
      let chatDirty = false;
      const messagesToSync = [];

      for (const message of chat.messages || []) {
        if (
          message.isDeletedForEveryone ||
          !message.attachment?.storedName
        ) {
          continue;
        }

        totalAttachments++;

        try {
          const storedName = path.basename(
            message.attachment.storedName
          );
          const storageKey = `chat-files/${storedName}`;

          if (message.attachment.filePath === storageKey) {
            console.log(`SKIPPED: ${storedName} (already migrated)`);
            skipped++;
            continue;
          }

          const alreadyInB2 = await objectExists(storageKey);

          if (alreadyInB2) {
            message.attachment.filePath = storageKey;
            chatDirty = true;
            messagesToSync.push(message);

            console.log(
              `LINKED: ${storedName} (already existed in B2; MongoDB updated)`
            );
            skipped++;
            continue;
          }

          let localPath = message.attachment.filePath;

          if (!localPath || !fs.existsSync(localPath)) {
            localPath = path.join(chatFilesDirectory, storedName);
          }

          if (!fs.existsSync(localPath)) {
            console.warn(
              `MISSING LOCAL FILE: ${storedName} (chat ${chat._id}, message ${message._id}) — record preserved`
            );
            missing++;
            continue;
          }

          const originalBuffer = await fs.promises.readFile(localPath);
          const originalHash = getHash(originalBuffer);

          await uploadBuffer(
            storageKey,
            originalBuffer,
            message.attachment.mimeType || "application/octet-stream"
          );

          const downloadedBuffer = await getObjectBuffer(storageKey);
          const downloadedHash = getHash(downloadedBuffer);

          if (originalHash !== downloadedHash) {
            throw new Error(
              "B2 verification failed: file contents differ."
            );
          }

          message.attachment.filePath = storageKey;
          chatDirty = true;
          messagesToSync.push(message);

          console.log(`SUCCESS: ${storedName}`);
          successful++;
        } catch (error) {
          console.error(
            `FAILED: ${message.attachment?.storedName || message._id}`,
            error.message
          );
          failed++;
        }
      }

      if (chatDirty) {
        await chat.save();

        if (mysqlConnected) {
          for (const msg of messagesToSync) {
            await syncMessageToMySQL(chat, msg);
          }
        }
      }
    }

    console.log("\n=================================");
    console.log("CHAT ATTACHMENT MIGRATION SUMMARY");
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

migrateChatAttachments();
