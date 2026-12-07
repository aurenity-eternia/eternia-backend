const multer = require("multer");
const path = require("path");

const ALLOWED_MIME_TYPES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/ogg",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/webm",
  "audio/flac",
]);

const ALLOWED_EXTENSIONS = new Set([
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
  ".aac",
  ".webm",
  ".flac",
]);

const storage = multer.memoryStorage();

function audioFileFilter(_req, file, cb) {
  const ext = path.extname(file.originalname || "").toLowerCase();
  const isValidMime = ALLOWED_MIME_TYPES.has(file.mimetype);
  const isValidExt = ALLOWED_EXTENSIONS.has(ext);

  if (isValidMime || isValidExt) {
    cb(null, true);
  } else {
    cb(
      new Error("Invalid file type. Only audio files (.mp3, .wav, .ogg, .m4a, .aac) are allowed."),
      false
    );
  }
}

const upload = multer({
  storage,
  fileFilter: audioFileFilter,
  limits: {
    fileSize: 50 * 1024 * 1024, // 30 MB max
  },
});

// Express middleware wrapper so Multer errors return clean 400 JSON instead of crashing
function uploadAudioSingle(fieldName = "audio") {
  return (req, res, next) => {
    upload.single(fieldName)(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({ message: "Audio file exceeds 30 MB limit." });
        }
        return res.status(400).json({ message: err.message });
      }
      if (err) {
        return res.status(400).json({ message: err.message });
      }
      next();
    });
  };
}

module.exports = { upload, uploadAudioSingle };